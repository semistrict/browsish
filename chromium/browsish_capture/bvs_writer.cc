#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "cc/browsish/bvs_writer.h"

#include <atomic>
#include <cerrno>
#include <cstdlib>
#include <memory>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

namespace browsish {

namespace {

std::atomic<EnvelopeCallback> g_envelope_cb{nullptr};

std::mutex& TreeMapMutex() {
  static auto* mu = new std::mutex();
  return *mu;
}

std::unordered_map<int, BvsClient*>& TreeMap() {
  static auto* map = new std::unordered_map<int, BvsClient*>();
  return *map;
}

}  // namespace

void SetEnvelopeCallback(EnvelopeCallback cb) {
  g_envelope_cb.store(cb, std::memory_order_release);
}

void ResetTreeState(int layer_tree_id) {
  BvsClient* client = nullptr;
  {
    std::lock_guard<std::mutex> lock(TreeMapMutex());
    auto it = TreeMap().find(layer_tree_id);
    if (it != TreeMap().end()) {
      client = it->second;
    }
  }
  if (client) {
    client->ResetCache();
  }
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

BvsClient& BvsClient::Get() {
  return ForTree(0);
}

BvsClient& BvsClient::ForTree(int layer_tree_id) {
  std::lock_guard<std::mutex> lock(TreeMapMutex());
  auto& map = TreeMap();
  auto it = map.find(layer_tree_id);
  if (it != map.end()) {
    return *it->second;
  }
  auto* client = new BvsClient(layer_tree_id);
  map.emplace(layer_tree_id, client);
  return *client;
}

BvsClient::BvsClient(int layer_tree_id) : layer_tree_id_(layer_tree_id) {
  const char* env = std::getenv("BROWSISH_SOCKET");
  if (env && env[0] != '\0') {
    socket_path_ = env;
    socket_enabled_ = true;
  }
}

BvsClient::~BvsClient() {
  if (fd_ >= 0) {
    ::close(fd_);
    fd_ = -1;
  }
}

bool BvsClient::IsEnabled() const {
  return g_envelope_cb.load(std::memory_order_acquire) != nullptr ||
         socket_enabled_;
}

void BvsClient::ResetCache() {
  std::lock_guard<std::mutex> lock(mu_);
  sent_fonts_.clear();
  sent_images_.clear();
  image_aliases_.clear();
  sent_dl_hashes_.clear();
  sent_tex_hashes_.clear();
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
  sent_images_.clear();
  image_aliases_.clear();
  sent_dl_hashes_.clear();
  sent_tex_hashes_.clear();
  return true;
}

void BvsClient::SendEnvelopeLocked(uint8_t msg_type,
                                   const std::vector<uint8_t>& payload) {
  if (!EnsureConnectedLocked()) return;

  if (EnvelopeCallback cb = g_envelope_cb.load(std::memory_order_acquire)) {
    ByteWriter frame(10 + payload.size());
    frame.U16(kBvsMagic);
    frame.U8(kBvsVersion);
    frame.U8(msg_type);
    frame.U8(0);  // flags (browsish-server handles zstd compression)
    frame.U8(0);  // reserved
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
  hdr.U8(0);  // reserved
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

  ByteWriter w(32 + len);
  w.U64(image_id);
  w.U8(encoding);
  w.U32(width);
  w.U32(height);
  w.U32(static_cast<uint32_t>(len));
  w.Bytes(data, len);
  SendEnvelopeLocked(kMsgDefineImage, w.data());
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
                                          size_t len) {
  std::lock_guard<std::mutex> lock(mu_);
  if (!EnsureConnectedLocked()) return;

  uint64_t hash = HashBytes64(data, len);
  hash ^= (static_cast<uint64_t>(width) << 32) | static_cast<uint64_t>(height);
  auto it = sent_tex_hashes_.find(surface_id);
  if (it != sent_tex_hashes_.end() && it->second == hash) {
    return;
  }
  sent_tex_hashes_[surface_id] = hash;

  ByteWriter w(32 + len);
  w.U64(surface_id);
  w.U8(codec);
  w.U32(width);
  w.U32(height);
  w.U64(timestamp_us);
  w.U8(is_keyframe ? 1 : 0);
  w.U32(static_cast<uint32_t>(len));
  w.Bytes(data, len);
  SendEnvelopeLocked(kMsgUpdateExternalTexture, w.data());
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
    const std::vector<LayerQuadData>& layers) {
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

  SendEnvelopeLocked(kMsgRendererScene, w.data());
}

}  // namespace browsish
