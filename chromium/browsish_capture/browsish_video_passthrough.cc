// Copyright 2026 Browsish Authors. BSD-3-Clause.
#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "media/base/browsish_video_passthrough.h"

#include <atomic>
#include <utility>

namespace media {

namespace {
std::atomic<bool> g_passthrough_enabled{false};
std::atomic<uint8_t> g_client_supported_codecs{kBrowsishCodecBitsAll};
std::atomic<BrowsishPassthroughConfigCallback> g_config_cb{nullptr};
std::atomic<BrowsishPassthroughPacketCallback> g_packet_cb{nullptr};

constexpr size_t kMaxPendingPackets = 96;
}  // namespace

void SetBrowsishPassthroughVideoEnabled(bool enabled) {
  g_passthrough_enabled.store(enabled, std::memory_order_release);
}

bool IsBrowsishPassthroughVideoEnabled() {
  return g_passthrough_enabled.load(std::memory_order_acquire) &&
         g_config_cb.load(std::memory_order_acquire) != nullptr &&
         g_packet_cb.load(std::memory_order_acquire) != nullptr;
}

void SetBrowsishClientSupportedCodecs(uint8_t codec_mask) {
  g_client_supported_codecs.store(codec_mask, std::memory_order_release);
}

uint8_t GetBrowsishClientSupportedCodecs() {
  return g_client_supported_codecs.load(std::memory_order_acquire);
}

void SetBrowsishPassthroughVideoCallbacks(
    BrowsishPassthroughConfigCallback config_cb,
    BrowsishPassthroughPacketCallback packet_cb) {
  g_config_cb.store(config_cb, std::memory_order_release);
  g_packet_cb.store(packet_cb, std::memory_order_release);
}

BrowsishPassthroughStream::BrowsishPassthroughStream() = default;
BrowsishPassthroughStream::~BrowsishPassthroughStream() = default;

void BrowsishPassthroughStream::EmitConfig(uint64_t surface_id,
                                           const ConfigSnapshot& cfg) {
  if (!cfg.valid || surface_id == 0) {
    return;
  }
  auto cb = g_config_cb.load(std::memory_order_acquire);
  if (!cb) {
    return;
  }
  cb(surface_id, cfg.config_seq, cfg.texture_codec, cfg.coded_width,
     cfg.coded_height, cfg.visible_width, cfg.visible_height,
     cfg.codec_string.data(), cfg.codec_string.size(),
     cfg.description.empty() ? nullptr : cfg.description.data(),
     cfg.description.size());
}

void BrowsishPassthroughStream::EmitPacket(uint64_t surface_id,
                                           const PendingPacket& pkt) {
  if (surface_id == 0 || pkt.data.empty()) {
    return;
  }
  auto cb = g_packet_cb.load(std::memory_order_acquire);
  if (!cb) {
    return;
  }
  cb(surface_id, pkt.texture_codec, pkt.width, pkt.height, pkt.timestamp_us,
     pkt.is_keyframe, pkt.data.data(), pkt.data.size());
}

void BrowsishPassthroughStream::UpdateConfig(uint32_t config_seq,
                                             uint8_t texture_codec,
                                             uint32_t coded_width,
                                             uint32_t coded_height,
                                             uint32_t visible_width,
                                             uint32_t visible_height,
                                             std::string codec_string,
                                             std::vector<uint8_t> description) {
  uint64_t sid = 0;
  ConfigSnapshot snapshot;
  {
    base::AutoLock auto_lock(lock_);
    config_.config_seq = config_seq;
    config_.texture_codec = texture_codec;
    config_.coded_width = coded_width;
    config_.coded_height = coded_height;
    config_.visible_width = visible_width;
    config_.visible_height = visible_height;
    config_.codec_string = std::move(codec_string);
    config_.description = std::move(description);
    config_.valid = true;
    pending_packets_.clear();
    sid = surface_id_;
    if (sid != 0) {
      snapshot = config_;
    }
  }
  if (sid != 0) {
    EmitConfig(sid, snapshot);
  }
}

void BrowsishPassthroughStream::OnEncodedPacket(uint64_t timestamp_us,
                                                bool is_keyframe,
                                                const uint8_t* data,
                                                size_t len) {
  if (!data || len == 0) {
    return;
  }
  uint64_t sid = 0;
  uint8_t codec = 0;
  uint32_t w = 0;
  uint32_t h = 0;
  {
    base::AutoLock auto_lock(lock_);
    if (!config_.valid) {
      return;
    }
    sid = surface_id_;
    codec = config_.texture_codec;
    w = config_.visible_width > 0 ? config_.visible_width : config_.coded_width;
    h = config_.visible_height > 0 ? config_.visible_height : config_.coded_height;
    if (sid == 0) {
      if (is_keyframe && pending_packets_.size() >= kMaxPendingPackets / 2) {
        pending_packets_.clear();
      }
      if (pending_packets_.size() < kMaxPendingPackets) {
        PendingPacket pkt;
        pkt.texture_codec = codec;
        pkt.width = w;
        pkt.height = h;
        pkt.timestamp_us = timestamp_us;
        pkt.is_keyframe = is_keyframe;
        pkt.data.assign(data, data + len);
        pending_packets_.push_back(std::move(pkt));
      }
      return;
    }
  }

  auto cb = g_packet_cb.load(std::memory_order_acquire);
  if (cb) {
    cb(sid, codec, w, h, timestamp_us, is_keyframe, data, len);
  }
}

void BrowsishPassthroughStream::BindSurfaceId(uint64_t surface_id) {
  if (surface_id == 0) {
    return;
  }
  if (bound_surface_id_.load(std::memory_order_acquire) == surface_id) {
    return;
  }

  ConfigSnapshot cfg;
  std::vector<PendingPacket> to_flush;
  {
    base::AutoLock auto_lock(lock_);
    if (surface_id_ == surface_id) {
      return;
    }
    surface_id_ = surface_id;
    bound_surface_id_.store(surface_id, std::memory_order_release);
    if (config_.valid) {
      cfg = config_;
    }
    to_flush.swap(pending_packets_);
  }

  EmitConfig(surface_id, cfg);
  for (const auto& pkt : to_flush) {
    EmitPacket(surface_id, pkt);
  }
}

void BrowsishPassthroughStream::ResetPending() {
  base::AutoLock auto_lock(lock_);
  pending_packets_.clear();
}

}  // namespace media
