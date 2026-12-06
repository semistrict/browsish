// Copyright 2026 Browsish Authors. BSD-3-Clause.
#ifndef MEDIA_BASE_BROWSISH_VIDEO_PASSTHROUGH_H_
#define MEDIA_BASE_BROWSISH_VIDEO_PASSTHROUGH_H_

#include <cstddef>
#include <cstdint>
#include <atomic>
#include <string>
#include <vector>

#include "base/memory/ref_counted.h"
#include "base/synchronization/lock.h"
#include "media/base/media_export.h"

namespace media {

inline constexpr uint8_t kBrowsishCodecBitH264 = 1 << 0;
inline constexpr uint8_t kBrowsishCodecBitVp8 = 1 << 1;
inline constexpr uint8_t kBrowsishCodecBitVp9 = 1 << 2;
inline constexpr uint8_t kBrowsishCodecBitAv1 = 1 << 3;
inline constexpr uint8_t kBrowsishCodecBitsAll =
    kBrowsishCodecBitH264 | kBrowsishCodecBitVp8 | kBrowsishCodecBitVp9 |
    kBrowsishCodecBitAv1;

using BrowsishPassthroughConfigCallback =
    void (*)(uint64_t surface_id,
             uint32_t config_seq,
             uint8_t texture_codec,
             uint32_t coded_width,
             uint32_t coded_height,
             uint32_t visible_width,
             uint32_t visible_height,
             const char* codec_string,
             size_t codec_string_len,
             const uint8_t* description,
             size_t description_len);

using BrowsishPassthroughPacketCallback =
    void (*)(uint64_t surface_id,
             uint8_t texture_codec,
             uint32_t width,
             uint32_t height,
             uint64_t timestamp_us,
             bool is_keyframe,
             const uint8_t* data,
             size_t len);

MEDIA_EXPORT void SetBrowsishPassthroughVideoEnabled(bool enabled);
MEDIA_EXPORT bool IsBrowsishPassthroughVideoEnabled();

MEDIA_EXPORT void SetBrowsishClientSupportedCodecs(uint8_t codec_mask);
MEDIA_EXPORT uint8_t GetBrowsishClientSupportedCodecs();

MEDIA_EXPORT void SetBrowsishPassthroughVideoCallbacks(
    BrowsishPassthroughConfigCallback config_cb,
    BrowsishPassthroughPacketCallback packet_cb);

// Thread-safe bridge between BrowsishPassthroughVideoDecoder (media sequence)
// and VideoFrameSubmitter (compositor thread). Holds the latest decoder config
// and buffers initial compressed packets until VideoFrameSubmitter binds the
// real ExternalSurfaceId on the first presented stub frame.
class MEDIA_EXPORT BrowsishPassthroughStream
    : public base::RefCountedThreadSafe<BrowsishPassthroughStream> {
 public:
  BrowsishPassthroughStream();

  void UpdateConfig(uint32_t config_seq,
                    uint8_t texture_codec,
                    uint32_t coded_width,
                    uint32_t coded_height,
                    uint32_t visible_width,
                    uint32_t visible_height,
                    std::string codec_string,
                    std::vector<uint8_t> description);

  void OnEncodedPacket(uint64_t timestamp_us,
                       bool is_keyframe,
                       const uint8_t* data,
                       size_t len);

  // Called by VideoFrameSubmitter when a stub VideoFrame from this stream is
  // presented. Binds the Viz surface_id and flushes any queued initial config
  // and compressed packets in decode order.
  void BindSurfaceId(uint64_t surface_id);

  // Clears buffered packets on decoder Reset() (seek).
  void ResetPending();

 private:
  friend class base::RefCountedThreadSafe<BrowsishPassthroughStream>;
  ~BrowsishPassthroughStream();

  struct ConfigSnapshot {
    uint32_t config_seq = 0;
    uint8_t texture_codec = 0;
    uint32_t coded_width = 0;
    uint32_t coded_height = 0;
    uint32_t visible_width = 0;
    uint32_t visible_height = 0;
    std::string codec_string;
    std::vector<uint8_t> description;
    bool valid = false;
  };

  struct PendingPacket {
    uint8_t texture_codec = 0;
    uint32_t width = 0;
    uint32_t height = 0;
    uint64_t timestamp_us = 0;
    bool is_keyframe = false;
    std::vector<uint8_t> data;
  };

  static void EmitConfig(uint64_t surface_id, const ConfigSnapshot& cfg);
  static void EmitPacket(uint64_t surface_id, const PendingPacket& pkt);

  std::atomic<uint64_t> bound_surface_id_{0};
  base::Lock lock_;
  uint64_t surface_id_ = 0;
  ConfigSnapshot config_;
  std::vector<PendingPacket> pending_packets_;
};

}  // namespace media

#endif  // MEDIA_BASE_BROWSISH_VIDEO_PASSTHROUGH_H_
