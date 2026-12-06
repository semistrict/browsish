// Copyright 2026 Browsish Authors. BSD-3-Clause.
#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "media/filters/browsish_passthrough_video_decoder.h"

#include <algorithm>
#include <cstdio>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/task/sequenced_task_runner.h"
#include "media/base/decoder_buffer.h"
#include "media/base/video_codecs.h"
#include "media/base/video_frame.h"

namespace media {

namespace {

// Matches crates/bvs-proto TextureCodec enum.
constexpr uint8_t kTexH264 = 4;
constexpr uint8_t kTexVp8 = 5;
constexpr uint8_t kTexVp9 = 6;
constexpr uint8_t kTexAv1 = 7;

std::string FormatWebCodecsString(const VideoDecoderConfig& config,
                                  uint8_t* out_tex_codec,
                                  uint8_t* out_codec_bit,
                                  size_t* out_reorder_depth) {
  switch (config.codec()) {
    case VideoCodec::kH264: {
      *out_tex_codec = kTexH264;
      *out_codec_bit = kBrowsishCodecBitH264;
      *out_reorder_depth = 3;
      // Extract exact avc1.PPCCLL from avcC box when present.
      const auto& extra = config.extra_data();
      if (extra.size() >= 4 && extra[0] == 1) {
        char buf[32];
        std::snprintf(buf, sizeof(buf), "avc1.%02x%02x%02x", extra[1],
                      extra[2], extra[3]);
        return std::string(buf);
      }
      switch (config.profile()) {
        case H264PROFILE_BASELINE:
          return "avc1.42e01f";
        case H264PROFILE_MAIN:
          return "avc1.4d4028";
        case H264PROFILE_HIGH10PROFILE:
          return "avc1.6e002a";
        case H264PROFILE_HIGH:
        default:
          return "avc1.64002a";
      }
    }
    case VideoCodec::kVP8: {
      *out_tex_codec = kTexVp8;
      *out_codec_bit = kBrowsishCodecBitVp8;
      *out_reorder_depth = 0;
      return "vp8";
    }
    case VideoCodec::kVP9: {
      *out_tex_codec = kTexVp9;
      *out_codec_bit = kBrowsishCodecBitVp9;
      *out_reorder_depth = 0;
      int profile = 0;
      int bit_depth = 8;
      switch (config.profile()) {
        case VP9PROFILE_PROFILE1:
          profile = 1;
          break;
        case VP9PROFILE_PROFILE2:
          profile = 2;
          bit_depth = 10;
          break;
        case VP9PROFILE_PROFILE3:
          profile = 3;
          bit_depth = 10;
          break;
        case VP9PROFILE_PROFILE0:
        default:
          profile = 0;
          break;
      }
      const int level = config.level() > 0 && config.level() <= 62
                            ? static_cast<int>(config.level())
                            : 41;
      char buf[32];
      std::snprintf(buf, sizeof(buf), "vp09.%02d.%02d.%02d", profile, level,
                    bit_depth);
      return std::string(buf);
    }
    case VideoCodec::kAV1: {
      *out_tex_codec = kTexAv1;
      *out_codec_bit = kBrowsishCodecBitAv1;
      *out_reorder_depth = 0;
      int profile = 0;
      int bit_depth = 8;
      switch (config.profile()) {
        case AV1PROFILE_PROFILE_HIGH:
          profile = 1;
          bit_depth = 10;
          break;
        case AV1PROFILE_PROFILE_PRO:
          profile = 2;
          bit_depth = 10;
          break;
        case AV1PROFILE_PROFILE_MAIN:
        default:
          profile = 0;
          break;
      }
      // WebCodecs AV1 level index: 08 = 4.0 (1080p60), 13 = 5.1 (4K60).
      const bool is_4k = config.coded_size().width() > 2048 ||
                         config.coded_size().height() > 1152;
      const int level_idx = is_4k ? 13 : 8;
      char buf[32];
      std::snprintf(buf, sizeof(buf), "av01.%d.%02dM.%02d", profile, level_idx,
                    bit_depth);
      return std::string(buf);
    }
    default:
      *out_tex_codec = 0;
      *out_codec_bit = 0;
      *out_reorder_depth = 0;
      return {};
  }
}

}  // namespace

BrowsishPassthroughVideoDecoder::BrowsishPassthroughVideoDecoder() {
  DETACH_FROM_SEQUENCE(sequence_checker_);
}

BrowsishPassthroughVideoDecoder::~BrowsishPassthroughVideoDecoder() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
}

VideoDecoderType BrowsishPassthroughVideoDecoder::GetDecoderType() const {
  return VideoDecoderType::kUnknown;
}

bool BrowsishPassthroughVideoDecoder::NeedsBitstreamConversion() const {
  // Convert AVCC (MP4/MSE) H.264 into Annex-B with inline SPS/PPS so browser
  // WebCodecs VideoDecoder accepts it universally without extra avcC plumbing.
  return config_.codec() == VideoCodec::kH264;
}

int BrowsishPassthroughVideoDecoder::GetMaxDecodeRequests() const {
  // Keep decode-ahead tight (2–3 frames) so the client's hardware VideoDecoder
  // frame pool never saturates waiting on PresentExternalTexture.
  return 2;
}

void BrowsishPassthroughVideoDecoder::Initialize(
    const VideoDecoderConfig& config,
    bool low_delay,
    CdmContext* cdm_context,
    InitCB init_cb,
    const OutputCB& output_cb,
    const WaitingCB& /*waiting_cb*/) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  auto reject = [&init_cb]() {
    std::move(init_cb).Run(DecoderStatus::Codes::kUnsupportedConfig);
  };

  if (!IsBrowsishPassthroughVideoEnabled()) {
    reject();
    return;
  }
  if (!config.IsValidConfig() || config.is_encrypted() ||
      cdm_context != nullptr ||
      config.alpha_mode() == VideoDecoderConfig::AlphaMode::kHasAlpha) {
    reject();
    return;
  }
  // Reject 10-bit / HDR high-profile streams if not standard 8-bit Main/Profile0
  // so Chromium falls back cleanly when a client lacks 10-bit decode.
  if (config.profile() == H264PROFILE_HIGH10PROFILE ||
      config.profile() == VP9PROFILE_PROFILE2 ||
      config.profile() == VP9PROFILE_PROFILE3 ||
      config.profile() == AV1PROFILE_PROFILE_HIGH ||
      config.profile() == AV1PROFILE_PROFILE_PRO) {
    reject();
    return;
  }

  uint8_t tex_codec = 0;
  uint8_t codec_bit = 0;
  size_t reorder_depth = 0;
  std::string codec_string = FormatWebCodecsString(
      config, &tex_codec, &codec_bit, &reorder_depth);
  if (codec_string.empty() || tex_codec == 0) {
    reject();
    return;
  }
  if ((GetBrowsishClientSupportedCodecs() & codec_bit) == 0) {
    reject();
    return;
  }

  reorder_queue_.clear();
  config_ = config;
  low_delay_ = low_delay;
  max_reorder_depth_ = low_delay ? 0 : reorder_depth;
  output_cb_ = output_cb;
  initialized_ = true;
  needs_keyframe_ = true;
  ++config_seq_;

  if (!stream_) {
    stream_ = base::MakeRefCounted<BrowsishPassthroughStream>();
  }
  if (!base_stub_frame_) {
    base_stub_frame_ = VideoFrame::CreateBlackFrame(gfx::Size(2, 2));
  }

  const gfx::Size coded = config.coded_size();
  const gfx::Rect vis = config.visible_rect();
  const uint32_t vis_w =
      vis.width() > 0 ? static_cast<uint32_t>(vis.width())
                      : static_cast<uint32_t>(std::max(1, coded.width()));
  const uint32_t vis_h =
      vis.height() > 0 ? static_cast<uint32_t>(vis.height())
                       : static_cast<uint32_t>(std::max(1, coded.height()));

  // H.264 uses Annex-B via NeedsBitstreamConversion(); VP8/VP9/AV1 need no
  // out-of-band description for WebCodecs VideoDecoder.
  stream_->UpdateConfig(config_seq_, tex_codec,
                        static_cast<uint32_t>(std::max(1, coded.width())),
                        static_cast<uint32_t>(std::max(1, coded.height())),
                        vis_w, vis_h, std::move(codec_string), {});

  std::move(init_cb).Run(DecoderStatus::Codes::kOk);
}

scoped_refptr<VideoFrame> BrowsishPassthroughVideoDecoder::MakeStubFrame(
    base::TimeDelta timestamp) {
  gfx::Size natural = config_.natural_size();
  if (natural.IsEmpty()) {
    natural = config_.visible_rect().size();
  }
  if (natural.IsEmpty()) {
    natural = gfx::Size(2, 2);
  }
  auto frame = VideoFrame::WrapVideoFrame(
      base_stub_frame_, PIXEL_FORMAT_I420, gfx::Rect(0, 0, 2, 2), natural);
  if (!frame) {
    frame = VideoFrame::CreateBlackFrame(gfx::Size(2, 2));
  }
  frame->set_timestamp(timestamp);
  frame->set_browsish_passthrough_stream(stream_, config_seq_);
  return frame;
}

void BrowsishPassthroughVideoDecoder::EmitLowestPtsFrame() {
  if (reorder_queue_.empty()) {
    return;
  }
  auto min_it = std::min_element(
      reorder_queue_.begin(), reorder_queue_.end(),
      [](const scoped_refptr<VideoFrame>& a,
         const scoped_refptr<VideoFrame>& b) {
        return a->timestamp() < b->timestamp();
      });
  scoped_refptr<VideoFrame> out = std::move(*min_it);
  reorder_queue_.erase(min_it);
  if (output_cb_ && out) {
    output_cb_.Run(std::move(out));
  }
}

void BrowsishPassthroughVideoDecoder::FlushReorderQueue() {
  std::sort(reorder_queue_.begin(), reorder_queue_.end(),
            [](const scoped_refptr<VideoFrame>& a,
               const scoped_refptr<VideoFrame>& b) {
              return a->timestamp() < b->timestamp();
            });
  auto queued = std::move(reorder_queue_);
  reorder_queue_.clear();
  for (auto& frame : queued) {
    if (output_cb_ && frame) {
      output_cb_.Run(std::move(frame));
    }
  }
}

void BrowsishPassthroughVideoDecoder::Decode(
    scoped_refptr<DecoderBuffer> buffer,
    DecodeCB decode_cb) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);

  auto post_status = [cb = std::move(decode_cb)](DecoderStatus status) mutable {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(std::move(cb), std::move(status)));
  };

  if (!initialized_ || !stream_) {
    post_status(DecoderStatus::Codes::kFailed);
    return;
  }

  if (buffer->end_of_stream()) {
    FlushReorderQueue();
    needs_keyframe_ = true;
    post_status(DecoderStatus::Codes::kOk);
    return;
  }

  if (needs_keyframe_ && !buffer->is_key_frame()) {
    // Wait for first keyframe after init/reset without erroring.
    post_status(DecoderStatus::Codes::kOk);
    return;
  }
  if (buffer->is_key_frame()) {
    // A new keyframe starts a new closed GOP: flush any prior reordered frames.
    if (!reorder_queue_.empty()) {
      FlushReorderQueue();
    }
    needs_keyframe_ = false;
  }

  const uint64_t pts_us = static_cast<uint64_t>(
      std::max<int64_t>(0, buffer->timestamp().InMicroseconds()));
  const base::span<const uint8_t> bytes(*buffer);
  stream_->OnEncodedPacket(pts_us, buffer->is_key_frame(), bytes.data(),
                           bytes.size());

  auto stub = MakeStubFrame(buffer->timestamp());
  if (max_reorder_depth_ == 0) {
    if (output_cb_) {
      output_cb_.Run(std::move(stub));
    }
  } else {
    reorder_queue_.push_back(std::move(stub));
    if (reorder_queue_.size() > max_reorder_depth_) {
      EmitLowestPtsFrame();
    }
  }

  post_status(DecoderStatus::Codes::kOk);
}

void BrowsishPassthroughVideoDecoder::Reset(base::OnceClosure closure) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  reorder_queue_.clear();
  needs_keyframe_ = true;
  if (stream_) {
    stream_->ResetPending();
  }
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, std::move(closure));
}

}  // namespace media
