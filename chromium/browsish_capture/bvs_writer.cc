#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "cc/browsish/bvs_writer.h"

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdlib>
#include <memory>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include "base/unguessable_token.h"
#include "media/audio/audio_output_device_thread_callback.h"
#include "media/base/browsish_video_passthrough.h"
#include "third_party/libvpx/source/libvpx/vpx/vp8cx.h"
#include "third_party/libvpx/source/libvpx/vpx/vpx_encoder.h"
#include "third_party/opus/src/include/opus.h"

namespace browsish {

namespace {

std::atomic<EnvelopeCallback> g_envelope_cb{nullptr};
std::atomic<uint32_t> g_target_video_kbps{0};
std::atomic<uint64_t> g_keyframe_req_gen{0};
std::atomic<uint64_t> g_keyframe_req_surface{0};

struct SurfaceOwnerEntry {
  int tree_id = 0;
  uint64_t seq = 0;
};

struct CaptureRoutes {
  std::mutex mutex;
  std::unordered_map<int, std::shared_ptr<BvsClient>> trees;
  std::unordered_map<uint64_t, SurfaceOwnerEntry> surface_owners;
  uint64_t next_surface_seq = 1;
  std::unordered_map<base::UnguessableToken, int, base::UnguessableTokenHash>
      frame_owners;
};

CaptureRoutes& Routes() {
  static auto* routes = new CaptureRoutes();
  return *routes;
}

bool UsesEnvelopeCallback() {
  return g_envelope_cb.load(std::memory_order_acquire) != nullptr;
}

bool UseRawRgbaVideo() {
  static const bool raw = []() {
    const char* env = std::getenv("BROWSISH_VIDEO_CODEC");
    return env && std::strcmp(env, "rgba") == 0;
  }();
  return raw;
}

struct VpxEncoderState {
  uint32_t width = 0;
  uint32_t height = 0;
  bool initialized = false;
  bool force_next_keyframe = true;
  uint64_t frame_count = 0;
  uint64_t temporal_idx = 0;
  int64_t last_pts_us = -1;
  unsigned int active_kbps = 0;
  uint64_t seen_kf_req_gen = 0;
  vpx_codec_enc_cfg_t cfg{};
  vpx_codec_ctx_t ctx{};

  ~VpxEncoderState() { Destroy(); }

  void Destroy() {
    if (initialized) {
      vpx_codec_destroy(&ctx);
      initialized = false;
    }
    width = 0;
    height = 0;
    frame_count = 0;
    temporal_idx = 0;
    last_pts_us = -1;
    active_kbps = 0;
    force_next_keyframe = true;
  }

  unsigned int ComputeTargetKbps(uint32_t w, uint32_t h) const {
    const uint64_t pixels = static_cast<uint64_t>(w) * static_cast<uint64_t>(h);
    const unsigned int default_kbps = static_cast<unsigned int>(
        std::clamp<uint64_t>(pixels / 250ULL, 400ULL, 4000ULL));
    const uint32_t hint = g_target_video_kbps.load(std::memory_order_acquire);
    if (hint == 0) {
      return default_kbps;
    }
    // Budget ~75% of reported last-mile bandwidth for video, bounded reasonably.
    const unsigned int budget = static_cast<unsigned int>(
        std::clamp<uint64_t>((static_cast<uint64_t>(hint) * 75ULL) / 100ULL,
                             200ULL, 6000ULL));
    return std::min(default_kbps, budget);
  }

  void ApplyTemporalLayerBitrates(unsigned int kbps) {
    cfg.rc_target_bitrate = kbps;
    cfg.ts_number_layers = 3;
    cfg.ts_periodicity = 4;
    cfg.ts_layer_id[0] = 0;
    cfg.ts_layer_id[1] = 2;
    cfg.ts_layer_id[2] = 1;
    cfg.ts_layer_id[3] = 2;
    cfg.ts_rate_decimator[0] = 4;
    cfg.ts_rate_decimator[1] = 2;
    cfg.ts_rate_decimator[2] = 1;
    // Cumulative bitrate targets for L0 (40%), L0+L1 (70%), L0+L1+L2 (100%).
    cfg.ts_target_bitrate[0] = std::max(80u, (kbps * 40u) / 100u);
    cfg.ts_target_bitrate[1] = std::max(cfg.ts_target_bitrate[0] + 40u,
                                        (kbps * 70u) / 100u);
    cfg.ts_target_bitrate[2] = std::max(cfg.ts_target_bitrate[1] + 40u, kbps);
  }

  bool EnsureInitialized(uint32_t w, uint32_t h, uint64_t surface_id) {
    const uint64_t kf_gen = g_keyframe_req_gen.load(std::memory_order_acquire);
    if (kf_gen != seen_kf_req_gen) {
      seen_kf_req_gen = kf_gen;
      const uint64_t req_sid =
          g_keyframe_req_surface.load(std::memory_order_acquire);
      if (req_sid == 0 || req_sid == surface_id) {
        force_next_keyframe = true;
      }
    }

    const unsigned int target_kbps = ComputeTargetKbps(w, h);
    if (initialized && width == w && height == h) {
      if (active_kbps > 0 &&
          (target_kbps * 100u < active_kbps * 85u ||
           target_kbps * 100u > active_kbps * 115u)) {
        ApplyTemporalLayerBitrates(target_kbps);
        if (vpx_codec_enc_config_set(&ctx, &cfg) == VPX_CODEC_OK) {
          active_kbps = target_kbps;
        }
      }
      return true;
    }
    Destroy();
    vpx_codec_iface_t* iface = vpx_codec_vp8_cx();
    if (!iface) return false;
    cfg = {};
    if (vpx_codec_enc_config_default(iface, &cfg, 0) != VPX_CODEC_OK) {
      return false;
    }
    cfg.g_w = w;
    cfg.g_h = h;
    cfg.g_timebase.num = 1;
    cfg.g_timebase.den = 1000000;
    cfg.g_threads = 2;
    cfg.g_lag_in_frames = 0;
    cfg.g_error_resilient = VPX_ERROR_RESILIENT_DEFAULT;
    cfg.rc_end_usage = VPX_CBR;
    ApplyTemporalLayerBitrates(target_kbps);
    cfg.rc_min_quantizer = 4;
    cfg.rc_max_quantizer = 56;
    cfg.kf_mode = VPX_KF_AUTO;
    cfg.kf_min_dist = 0;
    cfg.kf_max_dist = 60;

    if (vpx_codec_enc_init(&ctx, iface, &cfg, 0) != VPX_CODEC_OK) {
      return false;
    }
    // Realtime fast encode (speed 6 balances low CPU with crisp video).
    vpx_codec_control(&ctx, VP8E_SET_CPUUSED, 6);
    vpx_codec_control(&ctx, VP8E_SET_STATIC_THRESHOLD, 1);
    vpx_codec_control(&ctx, VP8E_SET_NOISE_SENSITIVITY, 0);

    width = w;
    height = h;
    active_kbps = target_kbps;
    initialized = true;
    force_next_keyframe = true;
    frame_count = 0;
    temporal_idx = 0;
    last_pts_us = -1;
    return true;
  }
};

struct OpusEncoderDeleter {
  void operator()(OpusEncoder* enc) const {
    if (enc) opus_encoder_destroy(enc);
  }
};

struct OpusStreamState {
  int sample_rate = 0;
  int input_sample_rate = 0;
  int channels = 0;
  int frame_size = 0;  // 20ms in samples per channel
  int bitrate_bps = 0;
  uint64_t pending_ts_us = 0;
  uint64_t last_input_ts_us = 0;
  double resample_phase = 0.0;
  bool has_prev_sample = false;
  float prev_sample[2] = {0.0f, 0.0f};
  std::vector<float> pending_interleaved;
  std::unique_ptr<OpusEncoder, OpusEncoderDeleter> encoder;

  static bool IsOpusSampleRate(int sr) {
    return sr == 8000 || sr == 12000 || sr == 16000 || sr == 24000 ||
           sr == 48000;
  }

  static int TargetOpusRate(int sr) {
    return IsOpusSampleRate(sr) ? sr : 48000;
  }

  bool EnsureInitialized(int in_sr, int ch) {
    const int target_sr = TargetOpusRate(in_sr);
    if (in_sr <= 0 || (ch != 1 && ch != 2)) {
      return false;
    }
    if (encoder && sample_rate == target_sr && input_sample_rate == in_sr &&
        channels == ch) {
      return true;
    }
    int err = OPUS_OK;
    OpusEncoder* raw =
        opus_encoder_create(target_sr, ch, OPUS_APPLICATION_AUDIO, &err);
    if (err != OPUS_OK || !raw) {
      return false;
    }
    const int initial_bps = ch == 2 ? 96000 : 64000;
    opus_encoder_ctl(raw, OPUS_SET_BITRATE(initial_bps));
    opus_encoder_ctl(raw, OPUS_SET_COMPLEXITY(5));
    opus_encoder_ctl(raw, OPUS_SET_SIGNAL(OPUS_SIGNAL_MUSIC));
    encoder.reset(raw);
    sample_rate = target_sr;
    input_sample_rate = in_sr;
    channels = ch;
    frame_size = target_sr / 50;  // 20ms frame (960 @ 48kHz)
    bitrate_bps = initial_bps;
    pending_interleaved.clear();
    pending_ts_us = 0;
    last_input_ts_us = 0;
    resample_phase = 0.0;
    has_prev_sample = false;
    prev_sample[0] = 0.0f;
    prev_sample[1] = 0.0f;
    return true;
  }

  void AppendSamples(const std::vector<float>& interleaved, int frames) {
    if (input_sample_rate == sample_rate) {
      pending_interleaved.insert(pending_interleaved.end(), interleaved.begin(),
                                 interleaved.end());
      return;
    }
    // Linear interpolation resampler (e.g. 44.1 kHz -> 48 kHz) preserving phase
    // continuously across audio callback boundaries.
    const double step =
        static_cast<double>(input_sample_rate) / static_cast<double>(sample_rate);
    if (!has_prev_sample) {
      for (int c = 0; c < channels; ++c) {
        prev_sample[c] = interleaved[static_cast<size_t>(c)];
      }
      has_prev_sample = true;
    }
    auto sample_at = [&](int idx, int c) -> float {
      if (idx <= 0) return prev_sample[c];
      const int clamped = std::min(idx - 1, frames - 1);
      return interleaved[static_cast<size_t>(clamped) *
                             static_cast<size_t>(channels) +
                         static_cast<size_t>(c)];
    };
    while (resample_phase < static_cast<double>(frames)) {
      const int idx = static_cast<int>(resample_phase);
      const float frac =
          static_cast<float>(resample_phase - static_cast<double>(idx));
      for (int c = 0; c < channels; ++c) {
        const float s0 = sample_at(idx, c);
        const float s1 = sample_at(idx + 1, c);
        pending_interleaved.push_back(s0 + (s1 - s0) * frac);
      }
      resample_phase += step;
    }
    resample_phase -= static_cast<double>(frames);
    for (int c = 0; c < channels; ++c) {
      prev_sample[c] = interleaved[static_cast<size_t>(frames - 1) *
                                       static_cast<size_t>(channels) +
                                   static_cast<size_t>(c)];
    }
  }
};

int LookupFrameOwner(const base::UnguessableToken& frame_token) {
  if (frame_token.is_empty()) return 0;
  auto& routes = Routes();
  std::lock_guard<std::mutex> lock(routes.mutex);
  auto it = routes.frame_owners.find(frame_token);
  return it != routes.frame_owners.end() ? it->second : 0;
}

void OnBrowsishAudioCapture(const base::UnguessableToken& frame_token,
                            uint32_t stream_id,
                            int sample_rate,
                            int channels,
                            int frames,
                            const float* const* channel_data,
                            uint64_t timestamp_us) {
  if (!UsesEnvelopeCallback()) {
    BvsClient::Get().SendAudioPlanarF32(stream_id, sample_rate, channels, frames,
                                       channel_data, timestamp_us);
    return;
  }
  // An owner may be absent while the frame is being created or torn down.
  const int tree_id = LookupFrameOwner(frame_token);
  if (auto client = BvsClient::ForTree(tree_id)) {
    client->SendAudioPlanarF32(stream_id, sample_rate, channels, frames,
                               channel_data, timestamp_us);
  }
}

void EnsureAudioHookRegistered() {
  static std::once_flag flag;
  std::call_once(flag, []() {
    media::SetBrowsishAudioCaptureCallback(&OnBrowsishAudioCapture);
    media::SetBrowsishPassthroughVideoCallbacks(
        &SendConfigureExternalVideoForSurface,
        &SendExternalVideoPacketForSurface);
    const char* pt_env = std::getenv("BROWSISH_PASSTHROUGH_VIDEO");
    const bool pt_enabled = !(pt_env && std::strcmp(pt_env, "0") == 0);
    media::SetBrowsishPassthroughVideoEnabled(pt_enabled);
  });
}

// The body of a SceneFrame (and of a RendererScene, after its embed token and header fields):
// scroll nodes, layers, and the optional trailing tables.
void WriteSceneBody(ByteWriter& w,
                    const std::vector<ScrollNodeData>& scroll_nodes,
                    const std::vector<LayerQuadData>& layers,
                    const std::optional<TextCaretData>& text_caret = std::nullopt) {
  w.U16(static_cast<uint16_t>(scroll_nodes.size()));
  for (const auto& s : scroll_nodes) {
    w.U32(s.scroll_id);
    w.U32(s.parent_scroll_id);
    w.WriteRect(s.viewport_rect);
    w.F32(s.content_w);
    w.F32(s.content_h);
    w.F32(s.scroll_x);
    w.F32(s.scroll_y);
  }

  w.U16(static_cast<uint16_t>(layers.size()));
  for (const auto& l : layers) {
    w.U32(l.layer_id);
    w.U32(l.scroll_id);
    w.U32(l.clip_scroll_id);
    w.U8(l.kind);
    w.F32(l.opacity);
    for (int i = 0; i < 6; ++i) {
      w.F32(l.transform[i]);
    }
    w.WriteOptRect(l.has_clip, l.clip_rect);
    if (l.kind == 0) {
      w.U64(l.display_list_id);
    } else if (l.kind == 1) {
      w.WriteRect(l.solid_rect);
      w.U32(l.solid_color);
    } else {
      w.U64(l.surface_id);
      w.WriteRect(l.dst_rect);
    }
    w.U8(l.blend_mode);
    w.F32(l.filter_blur_sigma);
    w.F32(l.backdrop_blur_sigma);
  }
  // Optional trailing tables, each read only by decoders that know it: sticky constraints, how
  // each scroll node takes wheel input, then the text caret. A decoder stops at the tables it
  // does not know, so the ones before the last one there is are all written (empty, if need be).
  uint16_t sticky_count = 0;
  for (const auto& l : layers) {
    if (l.has_sticky) ++sticky_count;
  }
  const bool has_scroll_inputs = !scroll_nodes.empty();
  if (sticky_count > 0 || has_scroll_inputs || text_caret) {
    w.U16(sticky_count);
    for (size_t i = 0; i < layers.size(); ++i) {
      const auto& l = layers[i];
      if (!l.has_sticky) continue;
      w.U16(static_cast<uint16_t>(i));
      w.U32(l.sticky_scroll_id);
      w.F32(l.sticky_start_x);
      w.F32(l.sticky_end_x);
      w.F32(l.sticky_start_y);
      w.F32(l.sticky_end_y);
    }
  }
  if (has_scroll_inputs || text_caret) {
    w.U16(static_cast<uint16_t>(scroll_nodes.size()));
    for (const auto& s : scroll_nodes) {
      w.U8(s.input_bits);
    }
  }
  if (text_caret) {
    w.U32(text_caret->field_id);
    w.U32(text_caret->length);
    w.U32(text_caret->room);
    w.F32(text_caret->left);
    w.F32(text_caret->x);
    w.F32(text_caret->baseline);
    w.F32(text_caret->top);
    w.F32(text_caret->bottom);
    w.WriteRect(text_caret->clip);
    w.U32(text_caret->color);
    w.U32(text_caret->caret_color);
    w.F32(text_caret->letter_spacing);
    w.U64(text_caret->alphabet_id);
    w.U64(text_caret->last_press);
  }
}

}  // namespace

struct BvsClient::MediaState {
  std::mutex video_mutex;
  std::mutex audio_mutex;
  std::unordered_map<uint64_t, std::unique_ptr<VpxEncoderState>> video_encoders;
  std::unordered_map<uint32_t, std::unique_ptr<OpusStreamState>> audio_encoders;
};

void SetEnvelopeCallback(EnvelopeCallback cb) {
  g_envelope_cb.store(cb, std::memory_order_release);
  if (cb != nullptr) {
    EnsureAudioHookRegistered();
  }
}

void RegisterFrameOwner(const base::UnguessableToken& frame_token,
                         int layer_tree_id) {
  if (frame_token.is_empty()) return;
  auto& routes = Routes();
  std::lock_guard<std::mutex> lock(routes.mutex);
  if (routes.trees.contains(layer_tree_id)) {
    routes.frame_owners.insert_or_assign(frame_token, layer_tree_id);
  }
}

void UnregisterFrameOwner(const base::UnguessableToken& frame_token) {
  if (frame_token.is_empty()) return;
  auto& routes = Routes();
  std::lock_guard<std::mutex> lock(routes.mutex);
  routes.frame_owners.erase(frame_token);
}

void RegisterSurfaceOwner(uint64_t surface_id, int layer_tree_id) {
  if (!UsesEnvelopeCallback()) return;
  auto& routes = Routes();
  std::lock_guard<std::mutex> lock(routes.mutex);
  if (routes.trees.contains(layer_tree_id)) {
    constexpr size_t kMaxSurfaceOwnersPerTree = 256;
    if (!routes.surface_owners.contains(surface_id)) {
      size_t count = 0;
      uint64_t oldest_key = 0;
      uint64_t oldest_seq = UINT64_MAX;
      for (const auto& [sid, entry] : routes.surface_owners) {
        if (entry.tree_id == layer_tree_id) {
          ++count;
          if (entry.seq < oldest_seq) {
            oldest_seq = entry.seq;
            oldest_key = sid;
          }
        }
      }
      if (count >= kMaxSurfaceOwnersPerTree && oldest_seq != UINT64_MAX) {
        routes.surface_owners.erase(oldest_key);
      }
    }
    routes.surface_owners.insert_or_assign(
        surface_id,
        SurfaceOwnerEntry{layer_tree_id, routes.next_surface_seq++});
  }
}

void UnregisterTreeSurfaces(int layer_tree_id) {
  auto& routes = Routes();
  std::lock_guard<std::mutex> lock(routes.mutex);
  std::erase_if(routes.surface_owners, [layer_tree_id](const auto& owner) {
    return owner.second.tree_id == layer_tree_id;
  });
}

int LookupSurfaceOwner(uint64_t surface_id) {
  auto& routes = Routes();
  std::lock_guard<std::mutex> lock(routes.mutex);
  auto it = routes.surface_owners.find(surface_id);
  return it != routes.surface_owners.end() ? it->second.tree_id : 0;
}

void SendExternalVideoI420ForSurface(uint64_t surface_id,
                                    uint32_t width,
                                    uint32_t height,
                                    uint64_t timestamp_us,
                                    const uint8_t* y_plane,
                                    size_t y_stride,
                                    const uint8_t* u_plane,
                                    size_t u_stride,
                                    const uint8_t* v_plane,
                                    size_t v_stride) {
  if (!UsesEnvelopeCallback()) {
    BvsClient::Get().SendExternalVideoI420(
        surface_id, width, height, timestamp_us, y_plane, y_stride, u_plane,
        u_stride, v_plane, v_stride);
    return;
  }
  if (auto client = BvsClient::ForTree(LookupSurfaceOwner(surface_id))) {
    client->SendExternalVideoI420(surface_id, width, height, timestamp_us,
                                  y_plane, y_stride, u_plane, u_stride, v_plane,
                                  v_stride);
  }
}

void SendConfigureExternalVideoForSurface(uint64_t surface_id,
                                          uint32_t config_seq,
                                          uint8_t codec,
                                          uint32_t coded_width,
                                          uint32_t coded_height,
                                          uint32_t visible_width,
                                          uint32_t visible_height,
                                          const char* codec_string,
                                          size_t codec_string_len,
                                          const uint8_t* description,
                                          size_t description_len) {
  std::string_view cs(codec_string ? codec_string : "",
                      codec_string ? codec_string_len : 0);
  if (!UsesEnvelopeCallback()) {
    BvsClient::Get().SendConfigureExternalVideo(
        surface_id, config_seq, codec, coded_width, coded_height, visible_width,
        visible_height, cs, description, description_len);
    return;
  }
  if (auto client = BvsClient::ForTree(LookupSurfaceOwner(surface_id))) {
    client->SendConfigureExternalVideo(
        surface_id, config_seq, codec, coded_width, coded_height, visible_width,
        visible_height, cs, description, description_len);
  }
}

void SendExternalVideoPacketForSurface(uint64_t surface_id,
                                       uint8_t codec,
                                       uint32_t width,
                                       uint32_t height,
                                       uint64_t timestamp_us,
                                       bool is_keyframe,
                                       const uint8_t* data,
                                       size_t len) {
  const uint8_t media_flags =
      kMediaFlagPassthrough | (is_keyframe ? kMediaFlagKeyframe : 0);
  if (!UsesEnvelopeCallback()) {
    BvsClient::Get().SendUpdateExternalTexture(
        surface_id, codec, width, height, timestamp_us, is_keyframe, data, len,
        media_flags);
    return;
  }
  if (auto client = BvsClient::ForTree(LookupSurfaceOwner(surface_id))) {
    client->SendUpdateExternalTexture(surface_id, codec, width, height,
                                      timestamp_us, is_keyframe, data, len,
                                      media_flags);
  }
}

void SendPresentExternalTextureForSurface(uint64_t surface_id,
                                          uint32_t config_seq,
                                          uint64_t timestamp_us) {
  if (!UsesEnvelopeCallback()) {
    BvsClient::Get().SendPresentExternalTexture(surface_id, config_seq,
                                                timestamp_us);
    return;
  }
  if (auto client = BvsClient::ForTree(LookupSurfaceOwner(surface_id))) {
    client->SendPresentExternalTexture(surface_id, config_seq, timestamp_us);
  }
}

void SetTargetVideoBitrateKbps(uint32_t kbps) {
  g_target_video_kbps.store(kbps, std::memory_order_release);
}

void SetClientSupportedVideoCodecs(uint8_t codec_mask) {
  if (codec_mask != 0) {
    media::SetBrowsishClientSupportedCodecs(codec_mask);
  }
}

void RequestVideoKeyframe(uint64_t surface_id) {
  g_keyframe_req_surface.store(surface_id, std::memory_order_release);
  g_keyframe_req_gen.fetch_add(1, std::memory_order_acq_rel);
}

bool ShouldSkipSoftwareRaster() {
  static const bool skip = []() {
    const char* env = std::getenv("BROWSISH_SKIP_RASTER");
    return env && std::strcmp(env, "1") == 0;
  }();
  return skip;
}

ByteWriter::ByteWriter(size_t reserve_bytes) {
  buf_.reserve(reserve_bytes);
}

ByteWriter::~ByteWriter() = default;

uint64_t HashBytes64(const uint8_t* data, size_t len) {
  uint64_t h = 14695981039346656037ULL;
  for (size_t i = 0; i < len; ++i) {
    h ^= static_cast<uint64_t>(data[i]);
    h *= 1099511628211ULL;
  }
  return h;
}

uint64_t ProcessNamespace28() {
  static const uint64_t kNs = []() {
    const base::UnguessableToken tok = base::UnguessableToken::Create();
    uint64_t h = tok.GetHighForSerialization() ^
                 (tok.GetLowForSerialization() * 0x9E3779B97F4A7C15ULL) ^
                 static_cast<uint64_t>(::getpid());
    h ^= h >> 30;
    h *= 0xBF58476D1CE4E5B9ULL;
    h ^= h >> 27;
    h *= 0x94D049BB133111EBULL;
    h ^= h >> 31;
    uint64_t ns = h & 0x0FFFFFFFULL;
    return ns != 0 ? ns : 1ULL;
  }();
  return kNs;
}

BvsClient& BvsClient::Get() {
  static auto* client = new BvsClient(0);
  return *client;
}

std::shared_ptr<BvsClient> BvsClient::ForTree(int layer_tree_id) {
  auto& routes = Routes();
  std::lock_guard<std::mutex> lock(routes.mutex);
  auto it = routes.trees.find(layer_tree_id);
  if (it != routes.trees.end()) {
    return it->second;
  }
  if (UsesEnvelopeCallback() || !Get().IsEnabled()) {
    return nullptr;
  }
  auto client = std::shared_ptr<BvsClient>(new BvsClient(layer_tree_id));
  routes.trees.emplace(layer_tree_id, client);
  return client;
}

void BvsClient::RegisterTree(int layer_tree_id) {
  if (layer_tree_id <= 0) return;
  auto& routes = Routes();
  std::lock_guard<std::mutex> lock(routes.mutex);
  if (!routes.trees.contains(layer_tree_id)) {
    routes.trees.emplace(layer_tree_id,
                         std::shared_ptr<BvsClient>(new BvsClient(layer_tree_id)));
  }
}

void BvsClient::UnregisterTree(int layer_tree_id) {
  auto& routes = Routes();
  // Release encoder state after the registry lock is dropped.
  decltype(routes.trees)::node_type removed;
  {
    std::lock_guard<std::mutex> lock(routes.mutex);
    removed = routes.trees.extract(layer_tree_id);
    std::erase_if(routes.frame_owners, [layer_tree_id](const auto& owner) {
      return owner.second == layer_tree_id;
    });
  }
  UnregisterTreeSurfaces(layer_tree_id);
}

BvsClient::BvsClient(int layer_tree_id)
    : layer_tree_id_(layer_tree_id), media_(std::make_unique<MediaState>()) {
  const char* env = std::getenv("BROWSISH_SOCKET");
  if (env && env[0] != '\0') {
    socket_path_ = env;
    socket_enabled_ = true;
    EnsureAudioHookRegistered();
  }
}

BvsClient::~BvsClient() {
  if (fd_ >= 0) {
    ::close(fd_);
    fd_ = -1;
  }
}

bool BvsClient::IsEnabled() const {
  return UsesEnvelopeCallback() || socket_enabled_;
}

bool BvsClient::EnsureConnectedLocked() {
  if (g_envelope_cb.load(std::memory_order_acquire) != nullptr) {
    return true;
  }
  if (!socket_enabled_) return false;
  if (fd_ >= 0) return true;

  int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return false;

#ifdef SO_NOSIGPIPE
  int one = 1;
  ::setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif

  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
  if (socket_path_.size() >= sizeof(addr.sun_path)) {
    ::close(fd);
    return false;
  }
  std::memcpy(addr.sun_path, socket_path_.data(), socket_path_.size() + 1);

  if (::connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
    ::close(fd);
    return false;
  }

  fd_ = fd;
  // Fresh connection means the peer has no cache entries from this process yet.
  sent_fonts_.clear();
  sent_alphabets_.clear();
  sent_images_.clear();
  image_aliases_.clear();
  sent_dl_hashes_.clear();
  sent_tex_hashes_.clear();
  has_last_scene_hash_ = false;
  return true;
}

void BvsClient::SendEnvelopeLocked(uint8_t msg_type,
                                   const std::vector<uint8_t>& payload,
                                   uint8_t meta_byte) {
  if (!EnsureConnectedLocked()) return;

  if (EnvelopeCallback cb = g_envelope_cb.load(std::memory_order_acquire)) {
    ByteWriter frame(10 + payload.size());
    frame.U16(kBvsMagic);
    frame.U8(kBvsVersion);
    frame.U8(msg_type);
    frame.U8(0);  // flags (browsish-server handles zstd compression)
    frame.U8(meta_byte);
    frame.U32(static_cast<uint32_t>(payload.size()));
    frame.Bytes(payload.data(), payload.size());
    cb(layer_tree_id_, frame.data().data(), frame.data().size());
    return;
  }

  ByteWriter hdr(10);
  hdr.U16(kBvsMagic);
  hdr.U8(kBvsVersion);
  hdr.U8(msg_type);
  hdr.U8(0);  // flags (browsish-server handles zstd compression)
  hdr.U8(meta_byte);
  hdr.U32(static_cast<uint32_t>(payload.size()));

  auto write_all = [this](const uint8_t* ptr, size_t len) -> bool {
    size_t sent = 0;
    while (sent < len) {
      int flags = 0;
#ifdef MSG_NOSIGNAL
      flags = MSG_NOSIGNAL;
#endif
      ssize_t n = ::send(fd_, ptr + sent, len - sent, flags);
      if (n < 0) {
        if (errno == EINTR) continue;
        ::close(fd_);
        fd_ = -1;
        return false;
      }
      if (n == 0) {
        ::close(fd_);
        fd_ = -1;
        return false;
      }
      sent += static_cast<size_t>(n);
    }
    return true;
  };

  if (!write_all(hdr.data().data(), hdr.data().size())) return;
  write_all(payload.data(), payload.size());
}

bool BvsClient::HasFont(uint64_t font_id) {
  std::lock_guard<std::mutex> lock(mu_);
  return sent_fonts_.count(font_id) > 0;
}

void BvsClient::SendDefineFont(uint64_t font_id,
                               uint32_t ttc_index,
                               std::string_view family_hint,
                               const std::vector<FontAxisData>& axes,
                               const uint8_t* data,
                               size_t len) {
  std::lock_guard<std::mutex> lock(mu_);
  if (!EnsureConnectedLocked()) return;
  if (!sent_fonts_.insert(font_id).second) return;

  ByteWriter w(64 + len);
  w.U64(font_id);
  w.U32(ttc_index);
  w.Str(family_hint);
  w.U16(static_cast<uint16_t>(axes.size()));
  for (const auto& a : axes) {
    w.U32(a.tag);
    w.F32(a.value);
  }
  w.U32(static_cast<uint32_t>(len));
  w.Bytes(data, len);
  SendEnvelopeLocked(kMsgDefineFont, w.data());
}

bool BvsClient::HasAlphabet(uint64_t alphabet_id) {
  std::lock_guard<std::mutex> lock(mu_);
  return sent_alphabets_.contains(alphabet_id);
}

void BvsClient::SendDefineAlphabet(
    uint64_t alphabet_id,
    uint64_t font_id,
    float size,
    const std::vector<AlphabetGlyphData>& glyphs) {
  std::lock_guard<std::mutex> lock(mu_);
  if (!EnsureConnectedLocked()) return;
  if (!sent_alphabets_.insert(alphabet_id).second) return;

  ByteWriter w(22 + glyphs.size() * 8);
  w.U64(alphabet_id);
  w.U64(font_id);
  w.F32(size);
  w.U16(static_cast<uint16_t>(glyphs.size()));
  for (const auto& g : glyphs) {
    w.U16(g.character);
    w.U16(g.glyph);
    w.F32(g.advance);
  }
  SendEnvelopeLocked(kMsgDefineAlphabet, w.data());
}

void BvsClient::CommitTextCaret(CommittedCaret caret) {
  // Frames wait to be drawn for as long as a new one takes to be ready, so few are ahead of the
  // one drawn. A page nobody draws (a hidden tab) must not collect them.
  constexpr size_t kMostFramesAhead = 8;
  std::lock_guard<std::mutex> lock(mu_);
  committed_carets_.push_back(std::move(caret));
  if (committed_carets_.size() > kMostFramesAhead) committed_carets_.pop_front();
}

const CommittedCaret* BvsClient::CaretOfFrameLocked(int source_frame_number) {
  while (!committed_carets_.empty() &&
         committed_carets_.front().source_frame_number < source_frame_number) {
    committed_carets_.pop_front();
  }
  if (committed_carets_.empty() ||
      committed_carets_.front().source_frame_number != source_frame_number) {
    return nullptr;
  }
  return &committed_carets_.front();
}

std::optional<TextCaretData> BvsClient::TakeTextCaret(int source_frame_number) {
  std::lock_guard<std::mutex> lock(mu_);
  const CommittedCaret* committed = CaretOfFrameLocked(source_frame_number);
  if (!committed) return std::nullopt;
  told_press_ = committed->last_press;
  return committed->caret;
}

bool BvsClient::HasUntoldPress(int source_frame_number) {
  std::lock_guard<std::mutex> lock(mu_);
  const CommittedCaret* committed = CaretOfFrameLocked(source_frame_number);
  return committed && committed->last_press != told_press_;
}

bool BvsClient::HasImage(uint64_t image_id) {
  std::lock_guard<std::mutex> lock(mu_);
  return sent_images_.count(image_id) > 0;
}

uint64_t BvsClient::LookupImageAlias(uint32_t sk_unique_id) {
  std::lock_guard<std::mutex> lock(mu_);
  auto it = image_aliases_.find(sk_unique_id);
  return it != image_aliases_.end() ? it->second : 0;
}

void BvsClient::RecordImageAlias(uint32_t sk_unique_id, uint64_t image_id) {
  std::lock_guard<std::mutex> lock(mu_);
  image_aliases_[sk_unique_id] = image_id;
}

void BvsClient::SendDefineImage(uint64_t image_id,
                                uint8_t encoding,
                                uint32_t width,
                                uint32_t height,
                                const uint8_t* data,
                                size_t len) {
  std::lock_guard<std::mutex> lock(mu_);
  if (!EnsureConnectedLocked()) return;
  if (!sent_images_.insert(image_id).second) return;
  ++resource_gen_;

  ByteWriter w(32 + len);
  w.U64(image_id);
  w.U8(encoding);
  w.U32(width);
  w.U32(height);
  w.U32(static_cast<uint32_t>(len));
  w.Bytes(data, len);
  SendEnvelopeLocked(kMsgDefineImage, w.data());
}

bool BvsClient::HasDisplayList(uint64_t display_list_id) {
  std::lock_guard<std::mutex> lock(mu_);
  return sent_dl_hashes_.count(display_list_id) > 0;
}

void BvsClient::SendDefineDisplayList(uint64_t display_list_id,
                                      const Rect& bounds,
                                      uint32_t op_count,
                                      const std::vector<uint8_t>& ops_bytes) {
  std::lock_guard<std::mutex> lock(mu_);
  if (!EnsureConnectedLocked()) return;

  uint64_t hash = HashBytes64(ops_bytes.data(), ops_bytes.size());
  auto it = sent_dl_hashes_.find(display_list_id);
  if (it != sent_dl_hashes_.end() && it->second == hash) {
    return;
  }
  sent_dl_hashes_[display_list_id] = hash;
  ++resource_gen_;

  ByteWriter w(32 + ops_bytes.size());
  w.U64(display_list_id);
  w.WriteRect(bounds);
  w.U32(op_count);
  w.U32(static_cast<uint32_t>(ops_bytes.size()));
  w.Bytes(ops_bytes.data(), ops_bytes.size());
  SendEnvelopeLocked(kMsgDefineDisplayList, w.data());
}

void BvsClient::SendUpdateExternalTexture(uint64_t surface_id,
                                          uint8_t codec,
                                          uint32_t width,
                                          uint32_t height,
                                          uint64_t timestamp_us,
                                          bool is_keyframe,
                                          const uint8_t* data,
                                          size_t len,
                                          uint8_t media_flags) {
  std::lock_guard<std::mutex> lock(mu_);
  if (!EnsureConnectedLocked()) return;

  // Deduplicate intra-only frames (RGBA/JPEG/WebP/PNG), but never drop
  // inter-frame video bitstream packets (H.264/VP8/VP9/AV1).
  if (codec < 4) {
    uint64_t hash = HashBytes64(data, len);
    hash ^=
        (static_cast<uint64_t>(width) << 32) | static_cast<uint64_t>(height);
    auto it = sent_tex_hashes_.find(surface_id);
    if (it != sent_tex_hashes_.end() && it->second == hash) {
      return;
    }
    sent_tex_hashes_[surface_id] = hash;
  }
  ++resource_gen_;

  ByteWriter w(32 + len);
  w.U64(surface_id);
  w.U8(codec);
  w.U32(width);
  w.U32(height);
  w.U64(timestamp_us);
  w.U8(is_keyframe ? 1 : 0);
  w.U32(static_cast<uint32_t>(len));
  w.Bytes(data, len);
  const uint8_t meta =
      media_flags | (is_keyframe ? kMediaFlagKeyframe : uint8_t{0});
  SendEnvelopeLocked(kMsgUpdateExternalTexture, w.data(), meta);
}

void BvsClient::SendConfigureExternalVideo(uint64_t surface_id,
                                           uint32_t config_seq,
                                           uint8_t codec,
                                           uint32_t coded_width,
                                           uint32_t coded_height,
                                           uint32_t visible_width,
                                           uint32_t visible_height,
                                           std::string_view codec_string,
                                           const uint8_t* description,
                                           size_t description_len) {
  std::lock_guard<std::mutex> lock(mu_);
  if (!EnsureConnectedLocked()) return;

  ByteWriter w(48 + codec_string.size() + description_len);
  w.U64(surface_id);
  w.U32(config_seq);
  w.U8(codec);
  w.U32(coded_width);
  w.U32(coded_height);
  w.U32(visible_width);
  w.U32(visible_height);
  w.Str(codec_string);
  w.U32(static_cast<uint32_t>(description_len));
  if (description && description_len > 0) {
    w.Bytes(description, description_len);
  }
  SendEnvelopeLocked(kMsgConfigureExternalVideo, w.data());
}

void BvsClient::SendPresentExternalTexture(uint64_t surface_id,
                                           uint32_t config_seq,
                                           uint64_t timestamp_us) {
  std::lock_guard<std::mutex> lock(mu_);
  if (!EnsureConnectedLocked()) return;

  ByteWriter w(20);
  w.U64(surface_id);
  w.U32(config_seq);
  w.U64(timestamp_us);
  SendEnvelopeLocked(kMsgPresentExternalTexture, w.data());
}

void BvsClient::SendExternalVideoI420(uint64_t surface_id,
                                      uint32_t width,
                                      uint32_t height,
                                      uint64_t timestamp_us,
                                      const uint8_t* y_plane,
                                      size_t y_stride,
                                      const uint8_t* u_plane,
                                      size_t u_stride,
                                      const uint8_t* v_plane,
                                      size_t v_stride) {
  if (!IsEnabled() || width == 0 || height == 0 || !y_plane || !u_plane ||
      !v_plane) {
    return;
  }

  // Primary path: zero-copy I420 -> realtime VP8 (libvpx) bitstream.
  if (!UseRawRgbaVideo() && width >= 16 && height >= 16) {
    struct EncodedPacket {
      std::vector<uint8_t> data;
      bool is_keyframe = false;
      uint8_t temporal_layer = 0;
    };
    std::vector<EncodedPacket> packets;
    bool encoded_ok = false;

    {
      std::lock_guard<std::mutex> mlock(media_->video_mutex);
      auto& encs = media_->video_encoders;
      if (encs.size() >= 8 && encs.find(surface_id) == encs.end()) {
        // Bound live libvpx encoder contexts (each holds worker threads) when pages
        // repeatedly create and destroy <video> elements.
        encs.erase(encs.begin());
      }
      auto& enc_ptr = encs[surface_id];
      if (!enc_ptr) {
        enc_ptr = std::make_unique<VpxEncoderState>();
      }
      if (enc_ptr->EnsureInitialized(width, height, surface_id)) {
        vpx_image_t img{};
        if (vpx_img_wrap(&img, VPX_IMG_FMT_I420, width, height, 1,
                         const_cast<uint8_t*>(y_plane)) != nullptr) {
          img.planes[VPX_PLANE_Y] = const_cast<uint8_t*>(y_plane);
          img.planes[VPX_PLANE_U] = const_cast<uint8_t*>(u_plane);
          img.planes[VPX_PLANE_V] = const_cast<uint8_t*>(v_plane);
          img.stride[VPX_PLANE_Y] = static_cast<int>(y_stride);
          img.stride[VPX_PLANE_U] = static_cast<int>(u_stride);
          img.stride[VPX_PLANE_V] = static_cast<int>(v_stride);

          int64_t pts = static_cast<int64_t>(timestamp_us);
          unsigned long duration = 33333;
          if (enc_ptr->frame_count > 0) {
            if (pts <= enc_ptr->last_pts_us) {
              pts = enc_ptr->last_pts_us + 33333;
            }
            int64_t delta = pts - enc_ptr->last_pts_us;
            if (delta > 0 && delta <= 200000) {
              duration = static_cast<unsigned long>(delta);
            }
          }

          // 3-layer VP8 temporal scalability pattern: [0, 2, 1, 2].
          // Layer 2 never updates any reference buffer; Layer 1 updates only ARF;
          // Layer 0 updates LAST and references only LAST, so higher layers can
          // be dropped cleanly at the Edge Worker without corrupting decode.
          vpx_enc_frame_flags_t flags = 0;
          uint8_t tlayer = 0;
          if (enc_ptr->force_next_keyframe || enc_ptr->frame_count == 0) {
            flags = VPX_EFLAG_FORCE_KF;
            tlayer = 0;
            enc_ptr->temporal_idx = 0;
          } else {
            switch (enc_ptr->temporal_idx % 4) {
              case 0:
                tlayer = 0;
                flags = VP8_EFLAG_NO_REF_GF | VP8_EFLAG_NO_REF_ARF |
                        VP8_EFLAG_NO_UPD_GF | VP8_EFLAG_NO_UPD_ARF;
                break;
              case 1:
                tlayer = 2;
                flags = VP8_EFLAG_NO_REF_GF | VP8_EFLAG_NO_REF_ARF |
                        VP8_EFLAG_NO_UPD_LAST | VP8_EFLAG_NO_UPD_GF |
                        VP8_EFLAG_NO_UPD_ARF;
                break;
              case 2:
                tlayer = 1;
                flags = VP8_EFLAG_NO_REF_GF | VP8_EFLAG_NO_REF_ARF |
                        VP8_EFLAG_NO_UPD_LAST | VP8_EFLAG_NO_UPD_GF;
                break;
              default:
                tlayer = 2;
                flags = VP8_EFLAG_NO_REF_GF | VP8_EFLAG_NO_UPD_LAST |
                        VP8_EFLAG_NO_UPD_GF | VP8_EFLAG_NO_UPD_ARF;
                break;
            }
          }

          if (vpx_codec_encode(&enc_ptr->ctx, &img, pts, duration, flags,
                               VPX_DL_REALTIME) == VPX_CODEC_OK) {
            enc_ptr->last_pts_us = pts;
            enc_ptr->frame_count += 1;
            enc_ptr->temporal_idx += 1;
            enc_ptr->force_next_keyframe = false;
            encoded_ok = true;

            vpx_codec_iter_t iter = nullptr;
            const vpx_codec_cx_pkt_t* pkt = nullptr;
            while ((pkt = vpx_codec_get_cx_data(&enc_ptr->ctx, &iter)) !=
                   nullptr) {
              if (pkt->kind == VPX_CODEC_CX_FRAME_PKT &&
                  pkt->data.frame.buf && pkt->data.frame.sz > 0) {
                const auto* bytes =
                    static_cast<const uint8_t*>(pkt->data.frame.buf);
                EncodedPacket ep;
                ep.data.assign(bytes, bytes + pkt->data.frame.sz);
                ep.is_keyframe =
                    (pkt->data.frame.flags & VPX_FRAME_IS_KEY) != 0;
                ep.temporal_layer = ep.is_keyframe ? 0 : tlayer;
                if (ep.is_keyframe) {
                  enc_ptr->temporal_idx = 1;
                }
                packets.push_back(std::move(ep));
              }
            }
          }
        }
      }
    }

    if (encoded_ok) {
      for (const auto& ep : packets) {
        const uint8_t media_flags =
            (ep.temporal_layer & kMediaFlagTemporalMask) |
            (ep.is_keyframe ? kMediaFlagKeyframe : uint8_t{0}) |
            (ep.temporal_layer > 0 ? kMediaFlagDiscardable : uint8_t{0});
        SendUpdateExternalTexture(surface_id, kTexVp8, width, height,
                                  timestamp_us, ep.is_keyframe, ep.data.data(),
                                  ep.data.size(), media_flags);
      }
      return;
    }
  }

  // Fallback: raw RGBA8888 (used when BROWSISH_VIDEO_CODEC=rgba or tiny dims).
  auto clamp_u8 = [](int v) -> uint8_t {
    return static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v));
  };
  std::vector<uint8_t> rgba(static_cast<size_t>(width) *
                            static_cast<size_t>(height) * 4);
  for (uint32_t row = 0; row < height; ++row) {
    const uint8_t* y_row = y_plane + static_cast<size_t>(row) * y_stride;
    const uint8_t* u_row = u_plane + static_cast<size_t>(row >> 1) * u_stride;
    const uint8_t* v_row = v_plane + static_cast<size_t>(row >> 1) * v_stride;
    uint8_t* dst = rgba.data() + static_cast<size_t>(row) * width * 4;
    for (uint32_t col = 0; col < width; ++col) {
      const int c = static_cast<int>(y_row[col]) - 16;
      const int d = static_cast<int>(u_row[col >> 1]) - 128;
      const int e = static_cast<int>(v_row[col >> 1]) - 128;
      dst[col * 4 + 0] = clamp_u8((298 * c + 409 * e + 128) >> 8);
      dst[col * 4 + 1] = clamp_u8((298 * c - 100 * d - 208 * e + 128) >> 8);
      dst[col * 4 + 2] = clamp_u8((298 * c + 516 * d + 128) >> 8);
      dst[col * 4 + 3] = 255;
    }
  }
  SendUpdateExternalTexture(surface_id, kTexRgba8888, width, height,
                            timestamp_us, true, rgba.data(), rgba.size());
}

void BvsClient::SendAudioChunk(uint32_t stream_id,
                               uint8_t codec,
                               uint32_t sample_rate,
                               uint8_t channels,
                               uint64_t timestamp_us,
                               const uint8_t* data,
                               size_t len) {
  if (!data || len == 0) return;
  std::lock_guard<std::mutex> lock(mu_);
  if (!EnsureConnectedLocked()) return;

  ByteWriter w(24 + len);
  w.U32(stream_id);
  w.U8(codec);
  w.U32(sample_rate);
  w.U8(channels);
  w.U64(timestamp_us);
  w.U32(static_cast<uint32_t>(len));
  w.Bytes(data, len);
  SendEnvelopeLocked(kMsgAudioChunk, w.data());
}

void BvsClient::SendAudioPlanarF32(uint32_t stream_id,
                                   int sample_rate,
                                   int channels,
                                   int frames,
                                   const float* const* channel_data,
                                   uint64_t timestamp_us) {
  if (!IsEnabled() || sample_rate <= 0 || channels <= 0 || frames <= 0 ||
      !channel_data) {
    return;
  }

  const int out_ch = channels >= 2 ? 2 : 1;
  std::vector<float> interleaved(static_cast<size_t>(frames) *
                                 static_cast<size_t>(out_ch));
  for (int i = 0; i < frames; ++i) {
    if (out_ch == 1) {
      interleaved[static_cast<size_t>(i)] =
          std::clamp(channel_data[0][i], -1.0f, 1.0f);
    } else {
      interleaved[static_cast<size_t>(i) * 2 + 0] =
          std::clamp(channel_data[0][i], -1.0f, 1.0f);
      interleaved[static_cast<size_t>(i) * 2 + 1] =
          std::clamp(channel_data[1][i], -1.0f, 1.0f);
    }
  }

  {
    struct EncodedAudioPacket {
      uint64_t ts_us = 0;
      std::vector<uint8_t> data;
    };
    std::vector<EncodedAudioPacket> packets;
    bool opus_ready = false;
    int encoded_sample_rate = sample_rate;

    {
      std::lock_guard<std::mutex> mlock(media_->audio_mutex);
      constexpr size_t kMaxOpusEncodersPerTree = 16;
      if (!media_->audio_encoders.contains(stream_id) &&
          media_->audio_encoders.size() >= kMaxOpusEncodersPerTree) {
        auto oldest = media_->audio_encoders.begin();
        for (auto it = media_->audio_encoders.begin();
             it != media_->audio_encoders.end(); ++it) {
          if (it->second && oldest->second &&
              it->second->last_input_ts_us < oldest->second->last_input_ts_us) {
            oldest = it;
          }
        }
        media_->audio_encoders.erase(oldest);
      }
      auto& st_ptr = media_->audio_encoders[stream_id];
      if (!st_ptr) {
        st_ptr = std::make_unique<OpusStreamState>();
      }
      if (st_ptr->EnsureInitialized(sample_rate, out_ch)) {
        const uint32_t link_kbps =
            g_target_video_kbps.load(std::memory_order_relaxed);
        const int desired_bps = (link_kbps > 0 && link_kbps < 1500)
                                    ? (out_ch == 2 ? 48000 : 32000)
                                    : (out_ch == 2 ? 96000 : 64000);
        if (st_ptr->bitrate_bps != desired_bps) {
          opus_encoder_ctl(st_ptr->encoder.get(), OPUS_SET_BITRATE(desired_bps));
          st_ptr->bitrate_bps = desired_bps;
        }
        opus_ready = true;
        encoded_sample_rate = st_ptr->sample_rate;
        // Reset stale residual samples if playback paused/jumped > 200ms.
        if (st_ptr->last_input_ts_us != 0 &&
            (timestamp_us < st_ptr->last_input_ts_us ||
             timestamp_us - st_ptr->last_input_ts_us > 200000ULL)) {
          st_ptr->pending_interleaved.clear();
          st_ptr->pending_ts_us = timestamp_us;
          st_ptr->resample_phase = 0.0;
          st_ptr->has_prev_sample = false;
        }
        // Anchor a run once. Its Opus packets advance by sample count, even
        // when complete packets leave no residual samples between callbacks.
        if (st_ptr->last_input_ts_us == 0) {
          st_ptr->pending_ts_us = timestamp_us;
        }
        st_ptr->last_input_ts_us = timestamp_us;
        st_ptr->AppendSamples(interleaved, frames);

        const size_t needed = static_cast<size_t>(st_ptr->frame_size) *
                              static_cast<size_t>(out_ch);
        uint8_t opus_buf[1500];
        size_t offset = 0;
        while (st_ptr->pending_interleaved.size() - offset >= needed) {
          opus_int32 n = opus_encode_float(
              st_ptr->encoder.get(),
              st_ptr->pending_interleaved.data() + offset, st_ptr->frame_size,
              opus_buf, sizeof(opus_buf));
          if (n > 0) {
            EncodedAudioPacket pkt;
            pkt.ts_us = st_ptr->pending_ts_us;
            pkt.data.assign(opus_buf, opus_buf + n);
            packets.push_back(std::move(pkt));
          }
          offset += needed;
          st_ptr->pending_ts_us += 20000ULL;
        }
        if (offset > 0) {
          st_ptr->pending_interleaved.erase(
              st_ptr->pending_interleaved.begin(),
              st_ptr->pending_interleaved.begin() +
                  static_cast<ptrdiff_t>(offset));
        }
      }
    }

    if (opus_ready) {
      for (const auto& pkt : packets) {
        SendAudioChunk(stream_id, kAudioOpus,
                       static_cast<uint32_t>(encoded_sample_rate),
                       static_cast<uint8_t>(out_ch), pkt.ts_us, pkt.data.data(),
                       pkt.data.size());
      }
      return;
    }
  }

  // Fallback for non-Opus sample rates (e.g., 44100 Hz): interleaved Float32 PCM.
  SendAudioChunk(stream_id, kAudioPcmF32, static_cast<uint32_t>(sample_rate),
                 static_cast<uint8_t>(out_ch), timestamp_us,
                 reinterpret_cast<const uint8_t*>(interleaved.data()),
                 interleaved.size() * sizeof(float));
}

void BvsClient::SendSceneFrame(uint64_t frame_seq,
                               uint64_t ack_input_seq,
                               float viewport_w,
                               float viewport_h,
                               float dpr,
                               uint32_t clear_color,
                               const std::vector<ScrollNodeData>& scroll_nodes,
                               const std::vector<LayerQuadData>& layers) {
  std::lock_guard<std::mutex> lock(mu_);
  if (!EnsureConnectedLocked()) return;

  ByteWriter w(64 + scroll_nodes.size() * 40 + layers.size() * 64);
  w.U64(frame_seq);
  w.U64(ack_input_seq);
  w.F32(viewport_w);
  w.F32(viewport_h);
  w.F32(dpr);
  w.U32(clear_color);

  WriteSceneBody(w, scroll_nodes, layers);

  SendEnvelopeLocked(kMsgSceneFrame, w.data());
}

void BvsClient::SendRendererScene(
    uint64_t embed_token_id,
    uint64_t frame_seq,
    uint64_t ack_input_seq,
    float viewport_w,
    float viewport_h,
    float dpr,
    uint32_t clear_color,
    const std::vector<ScrollNodeData>& scroll_nodes,
    const std::vector<LayerQuadData>& layers,
    const std::optional<TextCaretData>& text_caret) {
  std::lock_guard<std::mutex> lock(mu_);
  if (!EnsureConnectedLocked()) return;

  ByteWriter w(72 + scroll_nodes.size() * 40 + layers.size() * 64);
  w.U64(embed_token_id);
  w.U64(frame_seq);
  w.U64(ack_input_seq);
  w.F32(viewport_w);
  w.F32(viewport_h);
  w.F32(dpr);
  w.U32(clear_color);

  WriteSceneBody(w, scroll_nodes, layers, text_caret);

  // Deduplicate identical RendererScene frames (skipping frame_seq at bytes 8..16)
  // when no visible resource changed, eliminating 60Hz idle churn from culled
  // off-screen animations.
  const auto& bytes = w.data();
  uint64_t scene_hash = HashBytes64(bytes.data(), 8);
  if (bytes.size() > 16) {
    scene_hash ^= HashBytes64(bytes.data() + 16, bytes.size() - 16) *
                  0x9E3779B97F4A7C15ULL;
  }
  if (has_last_scene_hash_ && last_scene_hash_ == scene_hash &&
      last_scene_resource_gen_ == resource_gen_) {
    return;
  }
  has_last_scene_hash_ = true;
  last_scene_hash_ = scene_hash;
  last_scene_resource_gen_ = resource_gen_;

  SendEnvelopeLocked(kMsgRendererScene, bytes);
}

}  // namespace browsish
