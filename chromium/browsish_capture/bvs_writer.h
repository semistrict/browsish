#ifdef __clang__
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif
#pragma once

#include <cmath>
#include <cstdint>
#include <cstring>
#include <deque>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

#include "cc/cc_export.h"

namespace base {
class UnguessableToken;
}

namespace browsish {

inline constexpr uint16_t kBvsMagic = 0x4256;
inline constexpr uint8_t kBvsVersion = 1;

// Server -> Client message types (matches crates/bvs-proto)
inline constexpr uint8_t kMsgDefineFont = 0x02;
inline constexpr uint8_t kMsgDefineImage = 0x03;
inline constexpr uint8_t kMsgDefineDisplayList = 0x04;
inline constexpr uint8_t kMsgSceneFrame = 0x06;
inline constexpr uint8_t kMsgUpdateExternalTexture = 0x0B;
inline constexpr uint8_t kMsgAudioChunk = 0x0C;
inline constexpr uint8_t kMsgRendererScene = 0x0D;
inline constexpr uint8_t kMsgConfigureExternalVideo = 0x14;
inline constexpr uint8_t kMsgPresentExternalTexture = 0x15;
inline constexpr uint8_t kMsgDefineAlphabet = 0x19;

// ExternalTexture codecs (matches bvs_proto::TextureCodec)
inline constexpr uint8_t kTexRgba8888 = 0;
inline constexpr uint8_t kTexH264 = 4;
inline constexpr uint8_t kTexVp8 = 5;
inline constexpr uint8_t kTexVp9 = 6;
inline constexpr uint8_t kTexAv1 = 7;

// Envelope byte 5 (`media_flags`) for kMsgUpdateExternalTexture
inline constexpr uint8_t kMediaFlagTemporalMask = 0x03;
inline constexpr uint8_t kMediaFlagKeyframe = 1 << 2;
inline constexpr uint8_t kMediaFlagPassthrough = 1 << 3;
inline constexpr uint8_t kMediaFlagDiscardable = 1 << 4;

// AudioChunk codecs (matches bvs_proto::AudioCodec)
inline constexpr uint8_t kAudioPcmF32 = 0;
inline constexpr uint8_t kAudioOpus = 1;

// PaintOp opcodes (matches crates/bvs-proto)
inline constexpr uint8_t kOpSave = 0x01;
inline constexpr uint8_t kOpRestore = 0x02;
inline constexpr uint8_t kOpSaveLayer = 0x03;
inline constexpr uint8_t kOpTranslate = 0x04;
inline constexpr uint8_t kOpScale = 0x05;
inline constexpr uint8_t kOpConcatMatrix = 0x06;
inline constexpr uint8_t kOpClipRect = 0x07;
inline constexpr uint8_t kOpClipRRect = 0x08;
inline constexpr uint8_t kOpClipPath = 0x09;
inline constexpr uint8_t kOpDrawRect = 0x10;
inline constexpr uint8_t kOpDrawRRect = 0x11;
inline constexpr uint8_t kOpDrawCircle = 0x12;
inline constexpr uint8_t kOpDrawLine = 0x13;
inline constexpr uint8_t kOpDrawPath = 0x14;
inline constexpr uint8_t kOpDrawImageRect = 0x15;
inline constexpr uint8_t kOpDrawGlyphs = 0x16;
inline constexpr uint8_t kOpDrawText = 0x17;
inline constexpr uint8_t kOpDrawDRRect = 0x18;
inline constexpr uint8_t kOpDrawOval = 0x19;

// Paint flags
inline constexpr uint8_t kPaintStroke = 1 << 0;
inline constexpr uint8_t kPaintAntialias = 1 << 1;
inline constexpr uint8_t kPaintShader = 1 << 2;
inline constexpr uint8_t kPaintBlur = 1 << 3;
inline constexpr uint8_t kPaintDash = 1 << 4;

// Shader kinds
inline constexpr uint8_t kShaderLinear = 0;
inline constexpr uint8_t kShaderRadial = 1;
inline constexpr uint8_t kShaderConical = 2;
inline constexpr uint8_t kShaderSweep = 3;
inline constexpr uint8_t kShaderImage = 4;
inline constexpr uint8_t kShaderPicture = 5;

// Image encodings
inline constexpr uint8_t kImgPng = 0;
inline constexpr uint8_t kImgJpeg = 1;
inline constexpr uint8_t kImgWebp = 2;
inline constexpr uint8_t kImgAvif = 3;
inline constexpr uint8_t kImgRgba8888 = 4;

struct Rect {
  float left = 0.0f;
  float top = 0.0f;
  float right = 0.0f;
  float bottom = 0.0f;
};

struct ScrollNodeData {
  uint32_t scroll_id = 0;
  uint32_t parent_scroll_id = 0;
  Rect viewport_rect;
  float content_w = 0.0f;
  float content_h = 0.0f;
  float scroll_x = 0.0f;
  float scroll_y = 0.0f;
  // How the scroller takes wheel input (bvs_proto::ScrollInput): bit 0 user-scrollable x,
  // bit 1 y, bit 2 inner viewport, bit 3 outer viewport, bits 4-5 overscroll-behavior x,
  // bits 6-7 y (0 auto, 1 contain, 2 none).
  uint8_t input_bits = 0;
};

struct LayerQuadData {
  uint32_t layer_id = 0;
  uint32_t scroll_id = 0;
  uint32_t clip_scroll_id = 0;
  uint8_t kind = 0;  // 0=DisplayList, 1=SolidColor, 2=ExternalTexture
  float opacity = 1.0f;
  float transform[6] = {1.0f, 0.0f, 0.0f, 0.0f, 1.0f, 0.0f};
  bool has_clip = false;
  Rect clip_rect;
  uint64_t display_list_id = 0;
  Rect solid_rect;
  uint32_t solid_color = 0;
  uint64_t surface_id = 0;
  Rect dst_rect;
  uint8_t blend_mode = 0;
  float filter_blur_sigma = 0.0f;
  float backdrop_blur_sigma = 0.0f;
  bool has_sticky = false;
  uint32_t sticky_scroll_id = 0;
  float sticky_start_x = 0.0f;
  float sticky_end_x = 0.0f;
  float sticky_start_y = 0.0f;
  float sticky_end_y = 0.0f;
};

struct FontAxisData {
  uint32_t tag = 0;
  float value = 0.0f;
};

// The caret at the end of the plain text field that has the focus (bvs_proto::TextCaret). Lengths
// are CSS px of the viewport.
struct TextCaretData {
  uint32_t field_id = 0;
  uint32_t length = 0;
  // How many more UTF-16 units the field takes.
  uint32_t room = std::numeric_limits<uint32_t>::max();
  float left = 0.0f;
  float x = 0.0f;
  float baseline = 0.0f;
  float top = 0.0f;
  float bottom = 0.0f;
  Rect clip;
  uint32_t color = 0;
  uint32_t caret_color = 0;
  float letter_spacing = 0.0f;
  uint64_t alphabet_id = 0;
  // When the last key press or click the page had handled was made, in us since the Unix epoch.
  uint64_t last_press = 0;
};

// What a frame of the main thread says of the caret.
struct CommittedCaret {
  int source_frame_number = 0;
  // When the last key press or click that the page has handled was made, 0 if there is none.
  uint64_t last_press = 0;
  // None when there is no caret that a viewer could type ahead of.
  std::optional<TextCaretData> caret;
};

// How one character looks in a font at a size (bvs_proto::AlphabetGlyph).
struct AlphabetGlyphData {
  uint16_t character = 0;
  uint16_t glyph = 0;
  float advance = 0.0f;
};

class ByteWriter {
 public:
  explicit ByteWriter(size_t reserve_bytes = 256);
  ~ByteWriter();

  void U8(uint8_t v) { buf_.push_back(v); }

  void U16(uint16_t v) {
    uint8_t b[2] = {static_cast<uint8_t>(v & 0xFF),
                    static_cast<uint8_t>((v >> 8) & 0xFF)};
    buf_.insert(buf_.end(), b, b + 2);
  }

  void U32(uint32_t v) {
    uint8_t b[4] = {static_cast<uint8_t>(v & 0xFF),
                    static_cast<uint8_t>((v >> 8) & 0xFF),
                    static_cast<uint8_t>((v >> 16) & 0xFF),
                    static_cast<uint8_t>((v >> 24) & 0xFF)};
    buf_.insert(buf_.end(), b, b + 4);
  }

  void U64(uint64_t v) {
    uint8_t b[8];
    for (int i = 0; i < 8; ++i) {
      b[i] = static_cast<uint8_t>((v >> (i * 8)) & 0xFF);
    }
    buf_.insert(buf_.end(), b, b + 8);
  }

  void F32(float v) {
    uint32_t bits = 0;
    std::memcpy(&bits, &v, sizeof(bits));
    U32(bits);
  }

  void Bytes(const uint8_t* data, size_t len) {
    if (len > 0) {
      buf_.insert(buf_.end(), data, data + len);
    }
  }

  void Str(std::string_view s) {
    uint16_t len = static_cast<uint16_t>(s.size() > 65535 ? 65535 : s.size());
    U16(len);
    Bytes(reinterpret_cast<const uint8_t*>(s.data()), len);
  }

  void WriteRect(const Rect& r) {
    F32(r.left);
    F32(r.top);
    F32(r.right);
    F32(r.bottom);
  }

  void WriteOptRect(bool present, const Rect& r) {
    if (present) {
      WriteRect(r);
    } else {
      F32(std::nanf(""));
      F32(0.0f);
      F32(0.0f);
      F32(0.0f);
    }
  }

  const std::vector<uint8_t>& data() const { return buf_; }
  void Clear() { buf_.clear(); }

 private:
  std::vector<uint8_t> buf_;
};

// Fast 64-bit FNV-1a hash for content-addressed resource IDs and local dedup keys.
CC_EXPORT uint64_t HashBytes64(const uint8_t* data, size_t len);

// Per-process random non-zero 28-bit namespace for process-local Skia/cc IDs.
// Avoids `::getpid()` collisions inside sandboxed Linux PID namespaces (where
// every renderer process observes PID 1).
CC_EXPORT uint64_t ProcessNamespace28();

// Optional in-process/Mojo envelope sink registered by HeadlessContentRendererClient.
// When set, BvsClient streams complete BVS v1 envelopes through this callback
// (sandbox-safe, no filesystem socket required) keyed by `layer_tree_id`.
using EnvelopeCallback = void (*)(int layer_tree_id,
                                  const uint8_t* envelope_data,
                                  size_t envelope_len);
CC_EXPORT void SetEnvelopeCallback(EnvelopeCallback cb);

CC_EXPORT void RegisterFrameOwner(const base::UnguessableToken& frame_token,
                                  int layer_tree_id);
CC_EXPORT void UnregisterFrameOwner(const base::UnguessableToken& frame_token);

// FrameSinkId::sink_id is allocated per renderer. Preserve all 32 bits.
inline uint64_t ExternalSurfaceId(uint32_t client_id, uint32_t sink_id) {
  return 0xD000000000000000ULL |
         (static_cast<uint64_t>(client_id & 0x0FFFFFFFu) << 32) | sink_id;
}

CC_EXPORT void RegisterSurfaceOwner(uint64_t surface_id, int layer_tree_id);
CC_EXPORT void UnregisterTreeSurfaces(int layer_tree_id);
CC_EXPORT int LookupSurfaceOwner(uint64_t surface_id);

CC_EXPORT void SendExternalVideoI420ForSurface(uint64_t surface_id,
                                              uint32_t width,
                                              uint32_t height,
                                              uint64_t timestamp_us,
                                              const uint8_t* y_plane,
                                              size_t y_stride,
                                              const uint8_t* u_plane,
                                              size_t u_stride,
                                              const uint8_t* v_plane,
                                              size_t v_stride);

CC_EXPORT void SendConfigureExternalVideoForSurface(uint64_t surface_id,
                                                    uint32_t config_seq,
                                                    uint8_t codec,
                                                    uint32_t coded_width,
                                                    uint32_t coded_height,
                                                    uint32_t visible_width,
                                                    uint32_t visible_height,
                                                    const char* codec_string,
                                                    size_t codec_string_len,
                                                    const uint8_t* description,
                                                    size_t description_len);

CC_EXPORT void SendExternalVideoPacketForSurface(uint64_t surface_id,
                                                 uint8_t codec,
                                                 uint32_t width,
                                                 uint32_t height,
                                                 uint64_t timestamp_us,
                                                 bool is_keyframe,
                                                 const uint8_t* data,
                                                 size_t len);

CC_EXPORT void SendPresentExternalTextureForSurface(uint64_t surface_id,
                                                    uint32_t config_seq,
                                                    uint64_t timestamp_us);

CC_EXPORT void SetTargetVideoBitrateKbps(uint32_t kbps);
CC_EXPORT void SetClientSupportedVideoCodecs(uint8_t codec_mask);
CC_EXPORT void RequestVideoKeyframe(uint64_t surface_id);

// Returns true when BROWSISH_SKIP_RASTER=1 is set, allowing Chromium's compositor
// to bypass software tile rasterization & CPU image decodes.
CC_EXPORT bool ShouldSkipSoftwareRaster();

// Per-LayerTree BVS transport used by Chromium renderer/compositor hooks.
// Uses the registered Mojo EnvelopeCallback when in-process mode is active,
// otherwise falls back to BROWSISH_SOCKET Unix-domain socket (or no-op if unset).
class CC_EXPORT BvsClient {
 public:
  static BvsClient& Get();
  // The returned handle can outlive unregistration if capture is in flight.
  // In-process capture requires a registered tree with a matching Mojo sink.
  static std::shared_ptr<BvsClient> ForTree(int layer_tree_id);
  static void RegisterTree(int layer_tree_id);
  static void UnregisterTree(int layer_tree_id);

  ~BvsClient();
  bool IsEnabled() const;

  bool HasFont(uint64_t font_id);
  void SendDefineFont(uint64_t font_id,
                      uint32_t ttc_index,
                      std::string_view family_hint,
                      const std::vector<FontAxisData>& axes,
                      const uint8_t* data,
                      size_t len);

  bool HasAlphabet(uint64_t alphabet_id);
  void SendDefineAlphabet(uint64_t alphabet_id,
                          uint64_t font_id,
                          float size,
                          const std::vector<AlphabetGlyphData>& glyphs);

  // The caret of each frame the main thread commits, for the compositor to send with the scene
  // that shows the frame.
  void CommitTextCaret(CommittedCaret caret);
  std::optional<TextCaretData> TakeTextCaret(int source_frame_number);
  // Whether the page has handled a press by that frame that no scene has told of.
  bool HasUntoldPress(int source_frame_number);

  bool HasImage(uint64_t image_id);
  uint64_t LookupImageAlias(uint32_t sk_unique_id);
  void RecordImageAlias(uint32_t sk_unique_id, uint64_t image_id);
  void SendDefineImage(uint64_t image_id,
                       uint8_t encoding,
                       uint32_t width,
                       uint32_t height,
                       const uint8_t* data,
                       size_t len);

  bool HasDisplayList(uint64_t display_list_id);
  void SendDefineDisplayList(uint64_t display_list_id,
                             const Rect& bounds,
                             uint32_t op_count,
                             const std::vector<uint8_t>& ops_bytes);

  void SendUpdateExternalTexture(uint64_t surface_id,
                                 uint8_t codec,
                                 uint32_t width,
                                 uint32_t height,
                                 uint64_t timestamp_us,
                                 bool is_keyframe,
                                 const uint8_t* data,
                                 size_t len,
                                 uint8_t media_flags = 0);

  void SendConfigureExternalVideo(uint64_t surface_id,
                                  uint32_t config_seq,
                                  uint8_t codec,
                                  uint32_t coded_width,
                                  uint32_t coded_height,
                                  uint32_t visible_width,
                                  uint32_t visible_height,
                                  std::string_view codec_string,
                                  const uint8_t* description,
                                  size_t description_len);

  void SendPresentExternalTexture(uint64_t surface_id,
                                  uint32_t config_seq,
                                  uint64_t timestamp_us);

  void SendExternalVideoI420(uint64_t surface_id,
                             uint32_t width,
                             uint32_t height,
                             uint64_t timestamp_us,
                             const uint8_t* y_plane,
                             size_t y_stride,
                             const uint8_t* u_plane,
                             size_t u_stride,
                             const uint8_t* v_plane,
                             size_t v_stride);

  void SendAudioChunk(uint32_t stream_id,
                      uint8_t codec,
                      uint32_t sample_rate,
                      uint8_t channels,
                      uint64_t timestamp_us,
                      const uint8_t* data,
                      size_t len);

  void SendAudioPlanarF32(uint32_t stream_id,
                          int sample_rate,
                          int channels,
                          int frames,
                          const float* const* channel_data,
                          uint64_t timestamp_us);

  void SendSceneFrame(uint64_t frame_seq,
                      uint64_t ack_input_seq,
                      float viewport_w,
                      float viewport_h,
                      float dpr,
                      uint32_t clear_color,
                      const std::vector<ScrollNodeData>& scroll_nodes,
                      const std::vector<LayerQuadData>& layers);

  void SendRendererScene(uint64_t embed_token_id,
                         uint64_t frame_seq,
                         uint64_t ack_input_seq,
                         float viewport_w,
                         float viewport_h,
                         float dpr,
                         uint32_t clear_color,
                         const std::vector<ScrollNodeData>& scroll_nodes,
                         const std::vector<LayerQuadData>& layers,
                         const std::optional<TextCaretData>& text_caret);

 private:
  explicit BvsClient(int layer_tree_id);

  struct MediaState;

  bool EnsureConnectedLocked();
  void SendEnvelopeLocked(uint8_t msg_type,
                          const std::vector<uint8_t>& payload,
                          uint8_t meta_byte = 0);

  int layer_tree_id_ = 0;
  bool socket_enabled_ = false;
  std::string socket_path_;
  std::mutex mu_;
  int fd_ = -1;
  std::unordered_set<uint64_t> sent_fonts_;
  std::unordered_set<uint64_t> sent_alphabets_;
  // The caret of a frame that is still to be drawn or on screen, or null.
  const CommittedCaret* CaretOfFrameLocked(int source_frame_number);
  // Oldest first.
  std::deque<CommittedCaret> committed_carets_;
  // The last press a scene has told of.
  uint64_t told_press_ = 0;
  std::unordered_set<uint64_t> sent_images_;
  std::unordered_map<uint32_t, uint64_t> image_aliases_;
  std::unordered_map<uint64_t, uint64_t> sent_dl_hashes_;
  std::unordered_map<uint64_t, uint64_t> sent_tex_hashes_;
  uint64_t resource_gen_ = 0;
  uint64_t last_scene_hash_ = 0;
  uint64_t last_scene_resource_gen_ = 0;
  bool has_last_scene_hash_ = false;
  std::unique_ptr<MediaState> media_;
};

}  // namespace browsish
#ifdef __clang__
#pragma clang diagnostic pop
#endif
