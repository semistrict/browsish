//! Apple VideoToolbox hardware video decoder + zero-copy `CVMetalTextureCache` → Skia Metal binder.
//!
//! Shared by macOS (`browsish-desktop`) and iOS (`browsish-ios`) via `browsish-native-core`.
//! Handles `ConfigureExternalVideo`, `UpdateExternalTexture` (H.264 Annex-B, VP9, AV1), and
//! `PresentExternalTexture` with PTS-ordered frame buffering matching `client/src/renderer/engine.ts`.

use std::collections::HashMap;
use std::ffi::c_void;

use bvs_proto::{
    MEDIA_CODEC_BIT_AV1, MEDIA_CODEC_BIT_H264, MEDIA_CODEC_BIT_VP9, TextureCodec,
};
use skia_safe::{Canvas, Paint as SkPaint, Rect as SkRect};

/// Parses Annex-B byte streams (`00 00 01` or `00 00 00 01` start codes) into raw NALU slices.
pub fn parse_annex_b_nalus(data: &[u8]) -> Vec<&[u8]> {
    let mut starts: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    let len = data.len();
    while i + 2 < len {
        if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                starts.push((i, i + 3));
                i += 3;
                continue;
            }
            if i + 3 < len && data[i + 2] == 0 && data[i + 3] == 1 {
                starts.push((i, i + 4));
                i += 4;
                continue;
            }
        }
        i += 1;
    }

    let mut nalus = Vec::with_capacity(starts.len());
    for idx in 0..starts.len() {
        let payload_start = starts[idx].1;
        let payload_end = if idx + 1 < starts.len() {
            starts[idx + 1].0
        } else {
            len
        };
        if payload_start < payload_end {
            nalus.push(&data[payload_start..payload_end]);
        }
    }
    nalus
}

/// Extracts SPS/PPS NALUs and converts Annex-B H.264 slice NALUs into 4-byte length-prefixed AVCC.
pub fn annex_b_to_avcc(data: &[u8]) -> (Vec<Vec<u8>>, Vec<Vec<u8>>, Vec<u8>) {
    let nalus = parse_annex_b_nalus(data);
    let mut sps_list = Vec::new();
    let mut pps_list = Vec::new();
    let mut avcc = Vec::with_capacity(data.len() + 16);

    for nalu in nalus {
        if nalu.is_empty() {
            continue;
        }
        let nal_type = nalu[0] & 0x1f;
        match nal_type {
            7 => sps_list.push(nalu.to_vec()),
            8 => pps_list.push(nalu.to_vec()),
            9 => {} // Access Unit Delimiter (skip for VideoToolbox AVCC sample buffers)
            _ => {
                let n = nalu.len() as u32;
                avcc.extend_from_slice(&n.to_be_bytes());
                avcc.extend_from_slice(nalu);
            }
        }
    }
    (sps_list, pps_list, avcc)
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
mod apple {
    use super::*;
    use std::ffi::CStr;
    use std::ptr::{self, NonNull};
    use std::sync::{Arc, Mutex, Once};

    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2_metal::{MTLCreateSystemDefaultDevice, MTLDevice};
    use skia_safe::canvas::SrcRectConstraint;
    use skia_safe::gpu::{
        self, SurfaceOrigin, backend_textures, images as gpu_images, mtl,
    };
    use skia_safe::{
        AlphaType, ColorSpace, ColorType, Data, FilterMode, ImageInfo, MipmapMode,
        SamplingOptions, images as sk_images,
    };
    use tracing::{debug, warn};

    type CFTypeRef = *const c_void;
    type CFAllocatorRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFNumberRef = *const c_void;
    type CFDataRef = *const c_void;
    type CVPixelBufferRef = *mut c_void;
    type CVMetalTextureCacheRef = *mut c_void;
    type CVMetalTextureRef = *mut c_void;
    type CMFormatDescriptionRef = *const c_void;
    type CMBlockBufferRef = *mut c_void;
    type CMSampleBufferRef = *mut c_void;
    type VTDecompressionSessionRef = *mut c_void;
    type OSStatus = i32;
    type CVReturn = i32;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NUMBER_SINT32_TYPE: isize = 3;
    const K_CV_PIXEL_FORMAT_32_BGRA: i32 = 0x4247_5241; // 'BGRA'
    const K_CV_PIXEL_BUFFER_LOCK_READ_ONLY: u64 = 1;
    const MTL_PIXEL_FORMAT_BGRA8_UNORM: usize = 80;

    const K_CM_VIDEO_CODEC_VP9: u32 = u32::from_be_bytes(*b"vp09");
    const K_CM_VIDEO_CODEC_AV1: u32 = u32::from_be_bytes(*b"av01");

    const K_CM_TIME_FLAGS_VALID: u32 = 1;
    const MAX_PENDING_FRAMES: usize = 6;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CMTime {
        value: i64,
        timescale: i32,
        flags: u32,
        epoch: i64,
    }

    impl CMTime {
        const INVALID: Self = Self {
            value: 0,
            timescale: 0,
            flags: 0,
            epoch: 0,
        };

        fn from_micros(us: u64) -> Self {
            Self {
                value: us as i64,
                timescale: 1_000_000,
                flags: K_CM_TIME_FLAGS_VALID,
                epoch: 0,
            }
        }
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CMSampleTimingInfo {
        duration: CMTime,
        presentation_time_stamp: CMTime,
        decode_time_stamp: CMTime,
    }

    type VTDecompressionOutputCallback = unsafe extern "C" fn(
        decompression_output_refcon: *mut c_void,
        source_frame_refcon: *mut c_void,
        status: OSStatus,
        info_flags: u32,
        image_buffer: CVPixelBufferRef,
        presentation_time_stamp: CMTime,
        presentation_duration: CMTime,
    );

    #[repr(C)]
    struct VTDecompressionOutputCallbackRecord {
        decompression_output_callback: VTDecompressionOutputCallback,
        decompression_output_refcon: *mut c_void,
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFAllocatorDefault: CFAllocatorRef;
        static kCFBooleanTrue: CFTypeRef;
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;

        fn CFRetain(cf: CFTypeRef) -> CFTypeRef;
        fn CFRelease(cf: CFTypeRef);
        fn CFStringCreateWithCString(
            alloc: CFAllocatorRef,
            c_str: *const i8,
            encoding: u32,
        ) -> CFStringRef;
        fn CFNumberCreate(
            allocator: CFAllocatorRef,
            the_type: isize,
            value_ptr: *const c_void,
        ) -> CFNumberRef;
        fn CFDataCreate(
            allocator: CFAllocatorRef,
            bytes: *const u8,
            length: isize,
        ) -> CFDataRef;
        fn CFDictionaryCreate(
            allocator: CFAllocatorRef,
            keys: *const CFTypeRef,
            values: *const CFTypeRef,
            num_values: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFDictionaryRef;
    }

    #[link(name = "CoreVideo", kind = "framework")]
    unsafe extern "C" {
        static kCVPixelBufferPixelFormatTypeKey: CFStringRef;
        static kCVPixelBufferMetalCompatibilityKey: CFStringRef;
        static kCVPixelBufferIOSurfacePropertiesKey: CFStringRef;

        fn CVPixelBufferRetain(texture: CVPixelBufferRef) -> CVPixelBufferRef;
        fn CVPixelBufferRelease(texture: CVPixelBufferRef);
        fn CVPixelBufferGetWidth(pixel_buffer: CVPixelBufferRef) -> usize;
        fn CVPixelBufferGetHeight(pixel_buffer: CVPixelBufferRef) -> usize;
        fn CVPixelBufferGetBytesPerRow(pixel_buffer: CVPixelBufferRef) -> usize;
        fn CVPixelBufferGetBaseAddress(pixel_buffer: CVPixelBufferRef) -> *const u8;
        fn CVPixelBufferLockBaseAddress(pixel_buffer: CVPixelBufferRef, lock_flags: u64)
            -> CVReturn;
        fn CVPixelBufferUnlockBaseAddress(
            pixel_buffer: CVPixelBufferRef,
            unlock_flags: u64,
        ) -> CVReturn;

        fn CVMetalTextureCacheCreate(
            allocator: CFAllocatorRef,
            cache_attributes: CFDictionaryRef,
            metal_device: *const c_void,
            texture_attributes: CFDictionaryRef,
            cache_out: *mut CVMetalTextureCacheRef,
        ) -> CVReturn;
        fn CVMetalTextureCacheCreateTextureFromImage(
            allocator: CFAllocatorRef,
            texture_cache: CVMetalTextureCacheRef,
            source_image: CVPixelBufferRef,
            texture_attributes: CFDictionaryRef,
            pixel_format: usize,
            width: usize,
            height: usize,
            plane_index: usize,
            texture_out: *mut CVMetalTextureRef,
        ) -> CVReturn;
        fn CVMetalTextureGetTexture(image: CVMetalTextureRef) -> *const c_void;
        fn CVMetalTextureCacheFlush(texture_cache: CVMetalTextureCacheRef, options: u64);
    }

    #[link(name = "CoreMedia", kind = "framework")]
    unsafe extern "C" {
        static kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms: CFStringRef;

        fn CMVideoFormatDescriptionCreate(
            allocator: CFAllocatorRef,
            codec_type: u32,
            width: i32,
            height: i32,
            extensions: CFDictionaryRef,
            format_description_out: *mut CMFormatDescriptionRef,
        ) -> OSStatus;

        fn CMVideoFormatDescriptionCreateFromH264ParameterSets(
            allocator: CFAllocatorRef,
            parameter_set_count: usize,
            parameter_set_pointers: *const *const u8,
            parameter_set_sizes: *const usize,
            nal_unit_header_length: i32,
            format_description_out: *mut CMFormatDescriptionRef,
        ) -> OSStatus;

        fn CMBlockBufferCreateWithMemoryBlock(
            structure_allocator: CFAllocatorRef,
            memory_block: *mut c_void,
            block_length: usize,
            block_allocator: CFAllocatorRef,
            custom_block_source: *const c_void,
            offset_to_data: usize,
            data_length: usize,
            flags: u32,
            block_buffer_out: *mut CMBlockBufferRef,
        ) -> OSStatus;

        fn CMBlockBufferReplaceDataBytes(
            source_bytes: *const c_void,
            destination_buffer: CMBlockBufferRef,
            offset_into_destination: usize,
            data_length: usize,
        ) -> OSStatus;

        fn CMSampleBufferCreateReady(
            allocator: CFAllocatorRef,
            data_buffer: CMBlockBufferRef,
            format_description: CMFormatDescriptionRef,
            num_samples: isize,
            num_sample_timing_entries: isize,
            sample_timing_array: *const CMSampleTimingInfo,
            num_sample_size_entries: isize,
            sample_size_array: *const usize,
            sample_buffer_out: *mut CMSampleBufferRef,
        ) -> OSStatus;
    }

    #[link(name = "VideoToolbox", kind = "framework")]
    unsafe extern "C" {
        fn VTDecompressionSessionCreate(
            allocator: CFAllocatorRef,
            video_format_description: CMFormatDescriptionRef,
            video_decoder_specification: CFDictionaryRef,
            destination_image_buffer_attributes: CFDictionaryRef,
            output_callback: *const VTDecompressionOutputCallbackRecord,
            decompression_session_out: *mut VTDecompressionSessionRef,
        ) -> OSStatus;

        fn VTDecompressionSessionDecodeFrame(
            session: VTDecompressionSessionRef,
            sample_buffer: CMSampleBufferRef,
            decode_flags: u32,
            source_frame_refcon: *mut c_void,
            info_flags_out: *mut u32,
        ) -> OSStatus;

        fn VTDecompressionSessionInvalidate(session: VTDecompressionSessionRef);

        fn VTIsHardwareDecodeSupported(codec_type: u32) -> u8;
    }

    unsafe extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const i8) -> *mut c_void;
    }

    // RTLD_DEFAULT on Apple platforms is `-2 as *mut c_void`.
    const RTLD_DEFAULT: *mut c_void = -2isize as *mut c_void;

    static SUPPLEMENTAL_INIT: Once = Once::new();

    fn register_supplemental_decoders_once() {
        SUPPLEMENTAL_INIT.call_once(|| {
            let sym = unsafe {
                dlsym(
                    RTLD_DEFAULT,
                    c"VTRegisterSupplementalVideoDecoderIfAvailable".as_ptr(),
                )
            };
            if !sym.is_null() {
                let func: unsafe extern "C" fn(u32) = unsafe { std::mem::transmute(sym) };
                unsafe {
                    func(K_CM_VIDEO_CODEC_VP9);
                    func(K_CM_VIDEO_CODEC_AV1);
                }
            }
        });
    }

    pub fn supported_codec_mask() -> u8 {
        register_supplemental_decoders_once();
        let mut mask = MEDIA_CODEC_BIT_H264;
        if unsafe { VTIsHardwareDecodeSupported(K_CM_VIDEO_CODEC_VP9) } != 0 {
            mask |= MEDIA_CODEC_BIT_VP9;
        }
        if unsafe { VTIsHardwareDecodeSupported(K_CM_VIDEO_CODEC_AV1) } != 0 {
            mask |= MEDIA_CODEC_BIT_AV1;
        }
        mask
    }

    struct RetainedPixelBuffer {
        ptr: NonNull<c_void>,
        width: usize,
        height: usize,
    }

    // `CVPixelBufferRef` is thread-safe for retain/release and read-only Metal binding.
    unsafe impl Send for RetainedPixelBuffer {}
    unsafe impl Sync for RetainedPixelBuffer {}

    impl RetainedPixelBuffer {
        unsafe fn retain(raw: CVPixelBufferRef) -> Option<Self> {
            let ptr = NonNull::new(raw)?;
            unsafe {
                CVPixelBufferRetain(raw);
            }
            let width = unsafe { CVPixelBufferGetWidth(raw) };
            let height = unsafe { CVPixelBufferGetHeight(raw) };
            if width == 0 || height == 0 {
                unsafe {
                    CVPixelBufferRelease(raw);
                }
                return None;
            }
            Some(Self { ptr, width, height })
        }

        fn as_raw(&self) -> CVPixelBufferRef {
            self.ptr.as_ptr()
        }
    }

    impl Drop for RetainedPixelBuffer {
        fn drop(&mut self) {
            unsafe {
                CVPixelBufferRelease(self.ptr.as_ptr());
            }
        }
    }

    struct DecodedFrame {
        pts_us: u64,
        pixel_buffer: RetainedPixelBuffer,
    }

    struct CallbackQueue {
        frames: Mutex<Vec<DecodedFrame>>,
    }

    unsafe extern "C" fn vt_output_callback(
        decompression_output_refcon: *mut c_void,
        source_frame_refcon: *mut c_void,
        status: OSStatus,
        _info_flags: u32,
        image_buffer: CVPixelBufferRef,
        presentation_time_stamp: CMTime,
        _presentation_duration: CMTime,
    ) {
        if status != 0 || image_buffer.is_null() || decompression_output_refcon.is_null() {
            return;
        }
        let Some(pb) = (unsafe { RetainedPixelBuffer::retain(image_buffer) }) else {
            return;
        };
        let pts_us = if (presentation_time_stamp.flags & K_CM_TIME_FLAGS_VALID) != 0
            && presentation_time_stamp.value >= 0
            && presentation_time_stamp.timescale > 0
        {
            ((presentation_time_stamp.value as u128 * 1_000_000u128)
                / (presentation_time_stamp.timescale as u128)) as u64
        } else {
            source_frame_refcon as usize as u64
        };

        let queue = unsafe { &*(decompression_output_refcon as *const CallbackQueue) };
        if let Ok(mut guard) = queue.frames.lock() {
            guard.push(DecodedFrame {
                pts_us,
                pixel_buffer: pb,
            });
        }
    }

    struct VtSession {
        session: VTDecompressionSessionRef,
        format_desc: CMFormatDescriptionRef,
        queue: Arc<CallbackQueue>,
        /// Keeps the `Arc` pointer alive for the lifetime of `session`.
        queue_raw: *const CallbackQueue,
    }

    impl VtSession {
        fn create(format_desc: CMFormatDescriptionRef) -> Result<Self, OSStatus> {
            let queue = Arc::new(CallbackQueue {
                frames: Mutex::new(Vec::new()),
            });
            let queue_raw = Arc::into_raw(Arc::clone(&queue));

            let bgra_fmt: i32 = K_CV_PIXEL_FORMAT_32_BGRA;
            let cf_fmt = unsafe {
                CFNumberCreate(
                    kCFAllocatorDefault,
                    K_CF_NUMBER_SINT32_TYPE,
                    &bgra_fmt as *const i32 as *const c_void,
                )
            };
            let empty_dict = unsafe {
                CFDictionaryCreate(
                    kCFAllocatorDefault,
                    ptr::null(),
                    ptr::null(),
                    0,
                    &kCFTypeDictionaryKeyCallBacks,
                    &kCFTypeDictionaryValueCallBacks,
                )
            };
            let keys = unsafe {
                [
                    kCVPixelBufferPixelFormatTypeKey as CFTypeRef,
                    kCVPixelBufferMetalCompatibilityKey as CFTypeRef,
                    kCVPixelBufferIOSurfacePropertiesKey as CFTypeRef,
                ]
            };
            let values = unsafe { [cf_fmt as CFTypeRef, kCFBooleanTrue, empty_dict as CFTypeRef] };
            let attrs = unsafe {
                CFDictionaryCreate(
                    kCFAllocatorDefault,
                    keys.as_ptr(),
                    values.as_ptr(),
                    keys.len() as isize,
                    &kCFTypeDictionaryKeyCallBacks,
                    &kCFTypeDictionaryValueCallBacks,
                )
            };

            let cb_rec = VTDecompressionOutputCallbackRecord {
                decompression_output_callback: vt_output_callback,
                decompression_output_refcon: queue_raw as *mut c_void,
            };

            let mut session: VTDecompressionSessionRef = ptr::null_mut();
            let status = unsafe {
                VTDecompressionSessionCreate(
                    kCFAllocatorDefault,
                    format_desc,
                    ptr::null(),
                    attrs,
                    &cb_rec,
                    &mut session,
                )
            };

            unsafe {
                if !attrs.is_null() {
                    CFRelease(attrs);
                }
                if !empty_dict.is_null() {
                    CFRelease(empty_dict);
                }
                if !cf_fmt.is_null() {
                    CFRelease(cf_fmt);
                }
            }

            if status != 0 || session.is_null() {
                unsafe {
                    drop(Arc::from_raw(queue_raw));
                }
                return Err(status);
            }

            unsafe {
                CFRetain(format_desc);
            }

            Ok(Self {
                session,
                format_desc,
                queue,
                queue_raw,
            })
        }

        fn decode(&self, payload: &[u8], timestamp_us: u64) -> Result<Vec<DecodedFrame>, OSStatus> {
            if payload.is_empty() {
                return Ok(Vec::new());
            }

            let mut block_buf: CMBlockBufferRef = ptr::null_mut();
            let st_block = unsafe {
                CMBlockBufferCreateWithMemoryBlock(
                    kCFAllocatorDefault,
                    ptr::null_mut(),
                    payload.len(),
                    kCFAllocatorDefault,
                    ptr::null(),
                    0,
                    payload.len(),
                    0,
                    &mut block_buf,
                )
            };
            if st_block != 0 || block_buf.is_null() {
                return Err(st_block);
            }
            let st_copy = unsafe {
                CMBlockBufferReplaceDataBytes(
                    payload.as_ptr() as *const c_void,
                    block_buf,
                    0,
                    payload.len(),
                )
            };
            if st_copy != 0 {
                unsafe {
                    CFRelease(block_buf);
                }
                return Err(st_copy);
            }

            let timing = CMSampleTimingInfo {
                duration: CMTime::INVALID,
                presentation_time_stamp: CMTime::from_micros(timestamp_us),
                decode_time_stamp: CMTime::INVALID,
            };
            let sample_size = payload.len();
            let mut sample_buf: CMSampleBufferRef = ptr::null_mut();
            let st_sample = unsafe {
                CMSampleBufferCreateReady(
                    kCFAllocatorDefault,
                    block_buf,
                    self.format_desc,
                    1,
                    1,
                    &timing,
                    1,
                    &sample_size,
                    &mut sample_buf,
                )
            };
            unsafe {
                CFRelease(block_buf);
            }
            if st_sample != 0 || sample_buf.is_null() {
                return Err(st_sample);
            }

            let mut info_flags: u32 = 0;
            // Synchronous decode (decode_flags = 0): runs on Apple Silicon AVE hardware and
            // invokes vt_output_callback deterministically before returning.
            let st_dec = unsafe {
                VTDecompressionSessionDecodeFrame(
                    self.session,
                    sample_buf,
                    0,
                    timestamp_us as usize as *mut c_void,
                    &mut info_flags,
                )
            };
            unsafe {
                CFRelease(sample_buf);
            }
            if st_dec != 0 {
                return Err(st_dec);
            }

            let drained = self
                .queue
                .frames
                .lock()
                .map(|mut g| std::mem::take(&mut *g))
                .unwrap_or_default();
            Ok(drained)
        }
    }

    impl Drop for VtSession {
        fn drop(&mut self) {
            unsafe {
                VTDecompressionSessionInvalidate(self.session);
                CFRelease(self.session);
                CFRelease(self.format_desc);
                drop(Arc::from_raw(self.queue_raw));
            }
        }
    }

    fn make_h264_format_desc(sps: &[Vec<u8>], pps: &[Vec<u8>]) -> Result<CMFormatDescriptionRef, OSStatus> {
        let mut ptrs: Vec<*const u8> = Vec::with_capacity(sps.len() + pps.len());
        let mut sizes: Vec<usize> = Vec::with_capacity(sps.len() + pps.len());
        for s in sps {
            ptrs.push(s.as_ptr());
            sizes.push(s.len());
        }
        for p in pps {
            ptrs.push(p.as_ptr());
            sizes.push(p.len());
        }
        let mut desc: CMFormatDescriptionRef = ptr::null();
        let status = unsafe {
            CMVideoFormatDescriptionCreateFromH264ParameterSets(
                kCFAllocatorDefault,
                ptrs.len(),
                ptrs.as_ptr(),
                sizes.as_ptr(),
                4,
                &mut desc,
            )
        };
        if status != 0 || desc.is_null() {
            Err(status)
        } else {
            Ok(desc)
        }
    }

    fn make_atom_format_desc(
        codec_type: u32,
        width: u32,
        height: u32,
        atom_name: &CStr,
        atom_bytes: &[u8],
    ) -> Result<CMFormatDescriptionRef, OSStatus> {
        let cf_atom_key = unsafe {
            CFStringCreateWithCString(
                kCFAllocatorDefault,
                atom_name.as_ptr(),
                K_CF_STRING_ENCODING_UTF8,
            )
        };
        let cf_atom_val = unsafe {
            CFDataCreate(
                kCFAllocatorDefault,
                atom_bytes.as_ptr(),
                atom_bytes.len() as isize,
            )
        };
        let atom_keys = [cf_atom_key as CFTypeRef];
        let atom_vals = [cf_atom_val as CFTypeRef];
        let atoms_dict = unsafe {
            CFDictionaryCreate(
                kCFAllocatorDefault,
                atom_keys.as_ptr(),
                atom_vals.as_ptr(),
                1,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            )
        };

        let ext_keys = unsafe { [kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms as CFTypeRef] };
        let ext_vals = [atoms_dict as CFTypeRef];
        let ext_dict = unsafe {
            CFDictionaryCreate(
                kCFAllocatorDefault,
                ext_keys.as_ptr(),
                ext_vals.as_ptr(),
                1,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks,
            )
        };

        let mut desc: CMFormatDescriptionRef = ptr::null();
        let status = unsafe {
            CMVideoFormatDescriptionCreate(
                kCFAllocatorDefault,
                codec_type,
                width.max(2) as i32,
                height.max(2) as i32,
                ext_dict,
                &mut desc,
            )
        };

        unsafe {
            if !ext_dict.is_null() {
                CFRelease(ext_dict);
            }
            if !atoms_dict.is_null() {
                CFRelease(atoms_dict);
            }
            if !cf_atom_val.is_null() {
                CFRelease(cf_atom_val);
            }
            if !cf_atom_key.is_null() {
                CFRelease(cf_atom_key);
            }
        }

        if status != 0 || desc.is_null() {
            Err(status)
        } else {
            Ok(desc)
        }
    }

    struct SurfaceVideoState {
        codec: TextureCodec,
        config_seq: u32,
        coded_width: u32,
        coded_height: u32,
        passthrough: bool,
        got_keyframe: bool,
        has_presented: bool,
        wanted_pts_us: Option<u64>,
        sps: Vec<Vec<u8>>,
        pps: Vec<Vec<u8>>,
        session: Option<VtSession>,
        pending_frames: Vec<DecodedFrame>,
        displayed: Option<RetainedPixelBuffer>,
    }

    impl SurfaceVideoState {
        fn new(
            codec: TextureCodec,
            config_seq: u32,
            coded_width: u32,
            coded_height: u32,
            passthrough: bool,
        ) -> Self {
            Self {
                codec,
                config_seq,
                coded_width,
                coded_height,
                passthrough,
                got_keyframe: false,
                has_presented: false,
                wanted_pts_us: None,
                sps: Vec::new(),
                pps: Vec::new(),
                session: None,
                pending_frames: Vec::new(),
                displayed: None,
            }
        }

        fn present_queued_frame(&mut self, target_pts_us: u64) -> bool {
            if self.pending_frames.is_empty() {
                return false;
            }
            let mut chosen_idx: Option<usize> = None;
            for (i, f) in self.pending_frames.iter().enumerate() {
                if f.pts_us <= target_pts_us.saturating_add(8_000) {
                    chosen_idx = Some(i);
                } else {
                    break;
                }
            }
            let idx = match chosen_idx {
                Some(i) => i,
                None => {
                    if self.pending_frames.len() >= 4 {
                        0
                    } else {
                        return false;
                    }
                }
            };
            let chosen = self.pending_frames.drain(0..=idx).last();
            if let Some(frame) = chosen {
                // During replay the present can precede most of the decode.
                // Display progress, but keep chasing the paused frame.
                if frame.pts_us.saturating_add(8_000) >= target_pts_us {
                    self.wanted_pts_us = None;
                }
                self.has_presented = true;
                self.displayed = Some(frame.pixel_buffer);
                return true;
            }
            false
        }

        fn push_decoded_frames(&mut self, frames: Vec<DecodedFrame>) -> bool {
            let mut displayed_changed = false;
            for frame in frames {
                if !self.passthrough {
                    self.has_presented = true;
                    self.displayed = Some(frame.pixel_buffer);
                    displayed_changed = true;
                    continue;
                }

                // Insert in ascending PTS order (handles H.264 B-frame reordering).
                let ts = frame.pts_us;
                let mut insert_at = self.pending_frames.len();
                while insert_at > 0 && self.pending_frames[insert_at - 1].pts_us > ts {
                    insert_at -= 1;
                }
                self.pending_frames.insert(insert_at, frame);

                while self.pending_frames.len() > MAX_PENDING_FRAMES {
                    let evicted = self.pending_frames.remove(0);
                    if let Some(wanted) = self.wanted_pts_us {
                        if evicted.pts_us <= wanted.saturating_add(8_000) {
                            self.has_presented = true;
                            self.displayed = Some(evicted.pixel_buffer);
                            if evicted.pts_us.saturating_add(8_000) >= wanted {
                                self.wanted_pts_us = None;
                            }
                            displayed_changed = true;
                        }
                    }
                }

                if let Some(wanted) = self.wanted_pts_us {
                    displayed_changed |= self.present_queued_frame(wanted);
                } else if !self.has_presented && !self.pending_frames.is_empty() {
                    let first = self.pending_frames.remove(0);
                    self.has_presented = true;
                    self.displayed = Some(first.pixel_buffer);
                    displayed_changed = true;
                }
            }
            displayed_changed
        }
    }

    /// Holds the `CVMetalTextureCacheRef` and retains the active `CVMetalTextureRef` per surface
    /// so zero-copy `MTLTexture`s stay alive through the current Metal command buffer submission.
    struct MetalTextureBinder {
        _device: Retained<ProtocolObject<dyn MTLDevice>>,
        cache: CVMetalTextureCacheRef,
        /// Retained `CVMetalTextureRef`s drawn on the current frame (cleared on next frame or trim).
        held_textures: Vec<CVMetalTextureRef>,
    }

    impl MetalTextureBinder {
        fn new() -> Option<Self> {
            let device = MTLCreateSystemDefaultDevice()?;
            let mut cache: CVMetalTextureCacheRef = ptr::null_mut();
            let status = unsafe {
                CVMetalTextureCacheCreate(
                    kCFAllocatorDefault,
                    ptr::null(),
                    Retained::as_ptr(&device) as *const c_void,
                    ptr::null(),
                    &mut cache,
                )
            };
            if status != 0 || cache.is_null() {
                return None;
            }
            Some(Self {
                _device: device,
                cache,
                held_textures: Vec::new(),
            })
        }

        fn release_held(&mut self) {
            for tex in self.held_textures.drain(..) {
                unsafe {
                    CFRelease(tex);
                }
            }
        }

        fn flush(&mut self) {
            self.release_held();
            unsafe {
                CVMetalTextureCacheFlush(self.cache, 0);
            }
        }

        fn bind_image(
            &mut self,
            pb: &RetainedPixelBuffer,
            rctx: &mut gpu::RecordingContext,
        ) -> Option<skia_safe::Image> {
            let mut cv_tex: CVMetalTextureRef = ptr::null_mut();
            let status = unsafe {
                CVMetalTextureCacheCreateTextureFromImage(
                    kCFAllocatorDefault,
                    self.cache,
                    pb.as_raw(),
                    ptr::null(),
                    MTL_PIXEL_FORMAT_BGRA8_UNORM,
                    pb.width,
                    pb.height,
                    0,
                    &mut cv_tex,
                )
            };
            if status != 0 || cv_tex.is_null() {
                return None;
            }
            let mtl_tex = unsafe { CVMetalTextureGetTexture(cv_tex) };
            if mtl_tex.is_null() {
                unsafe {
                    CFRelease(cv_tex);
                }
                return None;
            }
            let tex_info = unsafe { mtl::TextureInfo::new(mtl_tex as mtl::Handle) };
            let backend_tex = unsafe {
                backend_textures::make_mtl(
                    (pb.width as i32, pb.height as i32),
                    gpu::Mipmapped::No,
                    &tex_info,
                    "bvs-vt-video",
                )
            };
            let img = gpu_images::borrow_texture_from(
                rctx,
                &backend_tex,
                SurfaceOrigin::TopLeft,
                ColorType::BGRA8888,
                AlphaType::Opaque,
                Some(ColorSpace::new_srgb()),
            );
            if img.is_some() {
                // Keep CVMetalTexture alive until the next frame so Metal finishes sampling it.
                self.held_textures.push(cv_tex);
            } else {
                unsafe {
                    CFRelease(cv_tex);
                }
            }
            img
        }
    }

    impl Drop for MetalTextureBinder {
        fn drop(&mut self) {
            self.release_held();
            unsafe {
                CFRelease(self.cache);
            }
        }
    }

    fn raster_image_from_pixel_buffer(pb: &RetainedPixelBuffer) -> Option<skia_safe::Image> {
        let raw = pb.as_raw();
        let locked = unsafe { CVPixelBufferLockBaseAddress(raw, K_CV_PIXEL_BUFFER_LOCK_READ_ONLY) };
        if locked != 0 {
            return None;
        }
        let base = unsafe { CVPixelBufferGetBaseAddress(raw) };
        let row_bytes = unsafe { CVPixelBufferGetBytesPerRow(raw) };
        let img = if !base.is_null() && row_bytes >= pb.width * 4 {
            let total = row_bytes.saturating_mul(pb.height);
            let slice = unsafe { std::slice::from_raw_parts(base, total) };
            let info = ImageInfo::new(
                (pb.width as i32, pb.height as i32),
                ColorType::BGRA8888,
                AlphaType::Opaque,
                Some(ColorSpace::new_srgb()),
            );
            sk_images::raster_from_data(&info, Data::new_copy(slice), row_bytes)
        } else {
            None
        };
        unsafe {
            CVPixelBufferUnlockBaseAddress(raw, K_CV_PIXEL_BUFFER_LOCK_READ_ONLY);
        }
        img
    }

    pub struct ExternalVideoManager {
        surfaces: HashMap<u64, SurfaceVideoState>,
        binder: Option<MetalTextureBinder>,
        binder_attempted: bool,
        keyframe_requests: Vec<u64>,
    }

    impl Default for ExternalVideoManager {
        fn default() -> Self {
            Self::new()
        }
    }

    impl ExternalVideoManager {
        pub fn new() -> Self {
            register_supplemental_decoders_once();
            Self {
                surfaces: HashMap::new(),
                binder: None,
                binder_attempted: false,
                keyframe_requests: Vec::new(),
            }
        }

        pub fn clear(&mut self) {
            self.surfaces.clear();
            self.keyframe_requests.clear();
            if let Some(b) = self.binder.as_mut() {
                b.flush();
            }
        }

        pub fn trim_memory(&mut self) {
            if let Some(b) = self.binder.as_mut() {
                b.flush();
            }
        }

        pub fn has_surface(&self, surface_id: u64) -> bool {
            self.surfaces
                .get(&surface_id)
                .is_some_and(|s| s.displayed.is_some())
        }

        pub fn take_keyframe_requests(&mut self) -> Vec<u64> {
            std::mem::take(&mut self.keyframe_requests)
        }

        pub fn configure(
            &mut self,
            surface_id: u64,
            config_seq: u32,
            codec: TextureCodec,
            coded_width: u32,
            coded_height: u32,
            visible_width: u32,
            visible_height: u32,
            _codec_string: &str,
            _description: &[u8],
        ) {
            let w = if coded_width > 0 {
                coded_width
            } else {
                visible_width.max(2)
            };
            let h = if coded_height > 0 {
                coded_height
            } else {
                visible_height.max(2)
            };
            let mut state = SurfaceVideoState::new(codec, config_seq, w, h, true);
            if matches!(codec, TextureCodec::Vp9 | TextureCodec::Av1) {
                Self::ensure_non_h264_session(&mut state);
            }
            self.surfaces.insert(surface_id, state);
        }

        fn ensure_non_h264_session(state: &mut SurfaceVideoState) {
            if state.session.is_some() {
                return;
            }
            let desc_res = match state.codec {
                TextureCodec::Vp9 => {
                    // ISO BMFF vpcC box (version 1, profile 0, level 4.1, 8-bit 4:2:0, BT.709).
                    const VPCC: [u8; 12] = [1, 0, 0, 0, 0, 41, 0x82, 1, 1, 1, 0, 0];
                    make_atom_format_desc(
                        K_CM_VIDEO_CODEC_VP9,
                        state.coded_width,
                        state.coded_height,
                        c"vpcC",
                        &VPCC,
                    )
                }
                TextureCodec::Av1 => {
                    // Minimal av1C box (marker=1, version=1, Main profile 0, level 4.0, 8-bit 4:2:0).
                    const AV1C: [u8; 4] = [0x81, 0x08, 0x0C, 0x00];
                    make_atom_format_desc(
                        K_CM_VIDEO_CODEC_AV1,
                        state.coded_width,
                        state.coded_height,
                        c"av1C",
                        &AV1C,
                    )
                }
                _ => return,
            };
            match desc_res {
                Ok(desc) => {
                    match VtSession::create(desc) {
                        Ok(sess) => state.session = Some(sess),
                        Err(err) => {
                            warn!(codec = ?state.codec, status = err, "VideoToolbox session create failed");
                        }
                    }
                    unsafe {
                        CFRelease(desc);
                    }
                }
                Err(err) => {
                    warn!(codec = ?state.codec, status = err, "CMVideoFormatDescription create failed");
                }
            }
        }

        pub fn decode_chunk(
            &mut self,
            surface_id: u64,
            codec: TextureCodec,
            width: u32,
            height: u32,
            timestamp_us: u64,
            is_keyframe: bool,
            data: &[u8],
        ) -> bool {
            if !matches!(
                codec,
                TextureCodec::H264 | TextureCodec::Vp9 | TextureCodec::Av1
            ) || data.is_empty()
            {
                return false;
            }

            let state = self.surfaces.entry(surface_id).or_insert_with(|| {
                SurfaceVideoState::new(codec, 0, width.max(2), height.max(2), false)
            });

            if state.codec != codec
                || (!state.passthrough
                    && (state.coded_width != width || state.coded_height != height)
                    && width > 0
                    && height > 0)
            {
                *state = SurfaceVideoState::new(
                    codec,
                    state.config_seq,
                    width.max(2),
                    height.max(2),
                    state.passthrough,
                );
            }

            if !state.got_keyframe {
                if !is_keyframe {
                    return false;
                }
                state.got_keyframe = true;
            }

            let decoded = match codec {
                TextureCodec::H264 => {
                    let (sps, pps, avcc) = annex_b_to_avcc(data);
                    if !sps.is_empty() && !pps.is_empty() && (sps != state.sps || pps != state.pps || state.session.is_none()) {
                        match make_h264_format_desc(&sps, &pps) {
                            Ok(desc) => {
                                match VtSession::create(desc) {
                                    Ok(sess) => {
                                        state.sps = sps;
                                        state.pps = pps;
                                        state.session = Some(sess);
                                    }
                                    Err(err) => {
                                        warn!(surface_id, status = err, "VideoToolbox H.264 session create failed");
                                        state.got_keyframe = false;
                                        self.keyframe_requests.push(surface_id);
                                    }
                                }
                                unsafe {
                                    CFRelease(desc);
                                }
                            }
                            Err(err) => {
                                warn!(surface_id, status = err, "CMVideoFormatDescription H.264 failed");
                                state.got_keyframe = false;
                                self.keyframe_requests.push(surface_id);
                                return false;
                            }
                        }
                    }
                    let Some(sess) = state.session.as_ref() else {
                        state.got_keyframe = false;
                        self.keyframe_requests.push(surface_id);
                        return false;
                    };
                    sess.decode(&avcc, timestamp_us)
                }
                TextureCodec::Vp9 | TextureCodec::Av1 => {
                    Self::ensure_non_h264_session(state);
                    let Some(sess) = state.session.as_ref() else {
                        return false;
                    };
                    sess.decode(data, timestamp_us)
                }
                _ => return false,
            };

            match decoded {
                Ok(frames) => state.push_decoded_frames(frames),
                Err(status) => {
                    debug!(surface_id, ?codec, status, "VideoToolbox decode failed; requesting keyframe");
                    state.got_keyframe = false;
                    self.keyframe_requests.push(surface_id);
                    false
                }
            }
        }

        pub fn present(&mut self, surface_id: u64, _config_seq: u32, timestamp_us: u64) -> bool {
            let Some(state) = self.surfaces.get_mut(&surface_id) else {
                return false;
            };
            if !state.passthrough {
                return false;
            }
            state.wanted_pts_us = Some(timestamp_us);
            state.present_queued_frame(timestamp_us)
        }

        /// Releases `CVMetalTextureRef`s held from the previous frame before beginning a new draw pass.
        pub fn begin_frame(&mut self) {
            if let Some(b) = self.binder.as_mut() {
                b.release_held();
            }
        }

        pub fn draw_surface(
            &mut self,
            surface_id: u64,
            canvas: &Canvas,
            dst: SkRect,
            paint: &SkPaint,
        ) -> bool {
            let Some(pb) = self
                .surfaces
                .get(&surface_id)
                .and_then(|s| s.displayed.as_ref())
            else {
                return false;
            };

            let img = if let Some(mut rctx) = canvas.recording_context() {
                if self.binder.is_none() && !self.binder_attempted {
                    self.binder_attempted = true;
                    self.binder = MetalTextureBinder::new();
                }
                self.binder
                    .as_mut()
                    .and_then(|b| b.bind_image(pb, &mut rctx))
                    .or_else(|| raster_image_from_pixel_buffer(pb))
            } else {
                raster_image_from_pixel_buffer(pb)
            };

            let Some(img) = img else {
                return false;
            };
            let sampling = SamplingOptions::new(FilterMode::Linear, MipmapMode::None);
            canvas.draw_image_rect_with_sampling_options(
                &img,
                None,
                dst,
                sampling,
                paint,
            );
            let _ = SrcRectConstraint::Fast;
            true
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
mod fallback {
    use super::*;

    pub fn supported_codec_mask() -> u8 {
        0
    }

    #[derive(Default)]
    pub struct ExternalVideoManager;

    impl ExternalVideoManager {
        pub fn new() -> Self {
            Self
        }
        pub fn clear(&mut self) {}
        pub fn trim_memory(&mut self) {}
        pub fn has_surface(&self, _surface_id: u64) -> bool {
            false
        }
        pub fn take_keyframe_requests(&mut self) -> Vec<u64> {
            Vec::new()
        }
        #[allow(clippy::too_many_arguments)]
        pub fn configure(
            &mut self,
            _surface_id: u64,
            _config_seq: u32,
            _codec: TextureCodec,
            _coded_width: u32,
            _coded_height: u32,
            _visible_width: u32,
            _visible_height: u32,
            _codec_string: &str,
            _description: &[u8],
        ) {
        }
        #[allow(clippy::too_many_arguments)]
        pub fn decode_chunk(
            &mut self,
            _surface_id: u64,
            _codec: TextureCodec,
            _width: u32,
            _height: u32,
            _timestamp_us: u64,
            _is_keyframe: bool,
            _data: &[u8],
        ) -> bool {
            false
        }
        pub fn present(&mut self, _surface_id: u64, _config_seq: u32, _timestamp_us: u64) -> bool {
            false
        }
        pub fn begin_frame(&mut self) {}
        pub fn draw_surface(
            &mut self,
            _surface_id: u64,
            _canvas: &Canvas,
            _dst: SkRect,
            _paint: &SkPaint,
        ) -> bool {
            false
        }
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub use apple::{ExternalVideoManager, supported_codec_mask};

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
pub use fallback::{ExternalVideoManager, supported_codec_mask};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_annex_b_3_and_4_byte_start_codes_into_avcc() {
        // AUD (type 9), SPS (type 7), PPS (type 8), IDR slice (type 5)
        let stream: Vec<u8> = vec![
            0, 0, 0, 1, 0x09, 0x10,
            0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1e,
            0, 0, 1, 0x68, 0xce, 0x3c, 0x80,
            0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21, 0xa0,
        ];
        let (sps, pps, avcc) = annex_b_to_avcc(&stream);
        assert_eq!(sps, vec![vec![0x67, 0x42, 0xe0, 0x1e]]);
        assert_eq!(pps, vec![vec![0x68, 0xce, 0x3c, 0x80]]);
        assert_eq!(avcc, vec![0, 0, 0, 5, 0x65, 0x88, 0x84, 0x21, 0xa0]);
    }

    #[cfg(any(target_os = "macos", target_os = "ios"))]
    #[test]
    fn apple_videotoolbox_advertises_h264() {
        let mask = supported_codec_mask();
        assert_ne!(
            mask & MEDIA_CODEC_BIT_H264,
            0,
            "VideoToolbox must advertise H.264 on Apple platforms"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn decodes_h264_annex_b_idr_frame_and_renders_via_metal_gpu() {
        use bvs_proto::{BlendMode, LayerQuad, LayerQuadKind, Rect, ServerMessage};
        use crate::renderer::{BvsRenderer, HeadlessRenderTarget};

        // 64x64 solid red (#e62020) H.264 Baseline Annex-B keyframe (SPS + PPS + IDR).
        const RED_H264_ANNEX_B: &[u8] = &[
            0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x0a, 0xd9, 0x04, 0x26, 0xc0, 0x44, 0x00,
            0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0xc8, 0x3c, 0x48, 0x99, 0x20,
            0x00, 0x00, 0x00, 0x01, 0x68, 0xcb, 0x83, 0xcb, 0x20,
            0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x0a, 0xf1, 0x18, 0xa0, 0x00, 0x22, 0xd7, 0x1c,
            0x00, 0x04, 0x2a, 0xe3, 0x80, 0x00, 0x92, 0x34, 0x9c, 0x9c, 0x9d, 0x75, 0xd7, 0x5d,
            0x75, 0xd7, 0x5d, 0x75, 0xd7, 0x5e,
        ];

        let mut renderer = BvsRenderer::new();
        renderer.handle_message(
            ServerMessage::ConfigureExternalVideo {
                surface_id: 42,
                config_seq: 1,
                codec: TextureCodec::H264,
                coded_width: 64,
                coded_height: 64,
                visible_width: 64,
                visible_height: 64,
                codec_string: "avc1.42c00a".to_owned(),
                description: Vec::new(),
            },
            0,
        );
        renderer.handle_message(
            ServerMessage::UpdateExternalTexture {
                surface_id: 42,
                codec: TextureCodec::H264,
                width: 64,
                height: 64,
                timestamp_us: 1000,
                is_keyframe: true,
                data: RED_H264_ANNEX_B.to_vec(),
            },
            RED_H264_ANNEX_B.len(),
        );
        renderer.handle_message(
            ServerMessage::PresentExternalTexture {
                surface_id: 42,
                config_seq: 1,
                timestamp_us: 1000,
                server_time_us: 0,
            },
            0,
        );
        renderer.handle_message(
            ServerMessage::SceneFrame {
                frame_seq: 1,
                ack_input_seq: 0,
                viewport_w: 64.0,
                viewport_h: 64.0,
                dpr: 1.0,
                clear_color: 0xff000000,
                scroll_nodes: Vec::new(),
                layers: vec![LayerQuad {
                    layer_id: 1,
                    scroll_id: 0,
                    clip_scroll_id: 0,
                    transform: [1.0, 0.0, 0.0, 0.0, 1.0, 0.0],
                    clip_rect: None,
                    opacity: 1.0,
                    blend_mode: BlendMode::SrcOver,
                    filter_blur_sigma: 0.0,
                    backdrop_blur_sigma: 0.0,
                    sticky: None,
                    kind: LayerQuadKind::ExternalTexture {
                        surface_id: 42,
                        dst_rect: Rect::xywh(0.0, 0.0, 64.0, 64.0),
                    },
                }],
                text_caret: None,
            },
            0,
        );

        let mut target = HeadlessRenderTarget::new(64, 64).expect("Metal headless target");
        let rgba = target.render_rgba(&mut renderer, 1.0).expect("render_rgba");
        // Center pixel (32, 32)
        let idx = (32 * 64 + 32) * 4;
        let (r, g, b, a) = (rgba[idx], rgba[idx + 1], rgba[idx + 2], rgba[idx + 3]);
        assert!(
            r > 200 && g < 60 && b < 60 && a == 255,
            "expected hardware-decoded red video frame on Metal GPU, got RGBA=({r}, {g}, {b}, {a})"
        );
    }
}
