// Copyright 2026 Browsish Authors. BSD-3-Clause.
#ifndef MEDIA_FILTERS_BROWSISH_PASSTHROUGH_VIDEO_DECODER_H_
#define MEDIA_FILTERS_BROWSISH_PASSTHROUGH_VIDEO_DECODER_H_

#include <cstdint>
#include <vector>

#include "base/functional/callback.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/sequence_checker.h"
#include "media/base/browsish_video_passthrough.h"
#include "media/base/media_export.h"
#include "media/base/video_decoder.h"
#include "media/base/video_decoder_config.h"

namespace media {

class VideoFrame;

// Zero-CPU-decode passthrough VideoDecoder for Browsish remote browsing.
// Forwards compressed demuxed H.264/VP8/VP9/AV1 packets (from MSE or direct
// <video>) directly to the client's WebCodecs VideoDecoder while emitting tiny
// 2x2 stub VideoFrames in presentation (PTS) order so Chromium's VideoRenderer
// keeps normal playback clock, seeking, buffering, and A/V sync.
class MEDIA_EXPORT BrowsishPassthroughVideoDecoder final : public VideoDecoder {
 public:
  BrowsishPassthroughVideoDecoder();
  BrowsishPassthroughVideoDecoder(const BrowsishPassthroughVideoDecoder&) =
      delete;
  BrowsishPassthroughVideoDecoder& operator=(
      const BrowsishPassthroughVideoDecoder&) = delete;
  ~BrowsishPassthroughVideoDecoder() override;

  // VideoDecoder implementation.
  VideoDecoderType GetDecoderType() const override;
  void Initialize(const VideoDecoderConfig& config,
                  bool low_delay,
                  CdmContext* cdm_context,
                  InitCB init_cb,
                  const OutputCB& output_cb,
                  const WaitingCB& waiting_cb) override;
  void Decode(scoped_refptr<DecoderBuffer> buffer, DecodeCB decode_cb) override;
  void Reset(base::OnceClosure closure) override;
  bool NeedsBitstreamConversion() const override;
  int GetMaxDecodeRequests() const override;

 private:
  void FlushReorderQueue();
  void EmitLowestPtsFrame();
  scoped_refptr<VideoFrame> MakeStubFrame(base::TimeDelta timestamp);

  SEQUENCE_CHECKER(sequence_checker_);

  VideoDecoderConfig config_;
  bool low_delay_ = false;
  bool initialized_ = false;
  bool needs_keyframe_ = true;
  uint32_t config_seq_ = 0;
  size_t max_reorder_depth_ = 0;

  OutputCB output_cb_;
  scoped_refptr<BrowsishPassthroughStream> stream_;
  scoped_refptr<VideoFrame> base_stub_frame_;
  std::vector<scoped_refptr<VideoFrame>> reorder_queue_;

  base::WeakPtrFactory<BrowsishPassthroughVideoDecoder> weak_factory_{this};
};

}  // namespace media

#endif  // MEDIA_FILTERS_BROWSISH_PASSTHROUGH_VIDEO_DECODER_H_
