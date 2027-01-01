import type { CompressionLevel, SizeTrial } from '@/lib/formats';
import { pcmShapeFor, videoCrfFor } from '@/lib/compression';
import { FFMPEG_THREADS } from '@/lib/ffmpeg-threads';
import { colorFilters, colorTags, fromRgb, toRgb, type SourceColor } from './ffmpeg-color';

/** Translates editor options into FFmpeg command lines. */

export interface TranscodeOptions {
  trimStart?: number;
  trimEnd?: number;
  crop?: { x: number; y: number; width: number; height: number };
  resolution?: string;
  scalePercent?: number;
  quality?: number;
  preserveMetadata?: boolean;
  transparencyColor?: string;
  transparencySimilarity?: number;
  transparencyBlend?: number;
  audioBitrate?: string;
  videoBitrate?: number;
  targetSizeMB?: number;
  maxShortSide?: number;
  bestQuality?: boolean;
  copyAudio?: boolean;
  sizeTarget?: number;
  fixedBytes?: number;
  sizeTrial?: SizeTrial;
  fps?: number;
  speed?: number;
  frameTimestamp?: number;
  compression?: CompressionLevel;
  rotate?: number;
  flipH?: boolean;
  flipV?: boolean;
  brightness?: number;
  contrast?: number;
  saturation?: number;
  blur?: number;
  grayscale?: boolean;
  volume?: number;
  fadeIn?: number;
  fadeOut?: number;
  normalize?: boolean;
  mono?: boolean;
  mute?: boolean;
  /** Length of the output in seconds; places the fade-out. */
  clipDuration?: number;
}

const STILL_IMAGE = /^(png|jpg|jpeg|webp|bmp|tiff)$/;
export const H264_TARGET = /^(mp4|mov|mkv)$/;
const AUDIO_ONLY = /^(mp3|wav|flac|ogg|m4a)$/;
/** MPEG-4 Part 2 has no CRF; its quantiser scale stands in for one. */
const AVI_QSCALE: Record<CompressionLevel, number> = { lossless: 1, balanced: 5, small: 9, smallest: 14 };

/** Rate control for a video target when a compression level is set. */
function videoCompressionArgs(target: string, level: CompressionLevel, options: TranscodeOptions) {
  // The planner's bitrate acts as a ceiling, so a level never outgrows its source.
  const cap = options.videoBitrate;
  if (target === 'avi' && cap) return ['-b:v', String(cap)];
  if (target === 'avi') return ['-q:v', String(AVI_QSCALE[level])];
  if (target === 'webm') {
    return level === 'lossless'
      ? ['-c:v', 'libvpx-vp9', '-lossless', '1']
      : ['-crf', String(videoCrfFor(level, 'vp9')), '-b:v', String(cap ?? 0)];
  }
  return [
    '-c:v', 'libx264', '-preset', options.bestQuality ? 'medium' : 'veryfast', '-crf', String(videoCrfFor(level)),
    ...(cap ? ['-maxrate', String(cap), '-bufsize', String(cap * 2)] : []),
    ...(level === 'lossless' ? [] : ['-pix_fmt', 'yuv420p']),
  ];
}

/** Video filter chain shared by the single-pass and GIF palette runs. */
export function videoFilters(options: TranscodeOptions, target: string, source?: SourceColor) {
  const filters: string[] = [];
  if (options.transparencyColor) {
    const color = options.transparencyColor.startsWith('#') ? options.transparencyColor : `#${options.transparencyColor}`;
    filters.push(`colorkey=${color}:${options.transparencySimilarity ?? 0.1}:${options.transparencyBlend ?? 0.1}`);
  }
  if (options.crop) {
    const { width: w, height: h, x, y } = options.crop;
    filters.push(`crop=${w}:${h}:${x}:${y}`);
  }
  const turns = ((Math.round((options.rotate ?? 0) / 90) % 4) + 4) % 4;
  if (turns === 1) filters.push('transpose=1');
  if (turns === 2) filters.push('hflip', 'vflip');
  if (turns === 3) filters.push('transpose=2');
  if (options.flipH) filters.push('hflip');
  if (options.flipV) filters.push('vflip');
  const isPicture = target === 'gif' || STILL_IMAGE.test(target);
  const color = colorFilters(options);
  if (color.length > 0) {
    // A colour key has already made the picture RGB, and its transparency has to survive.
    if (!options.transparencyColor) filters.push(...toRgb(source));
    filters.push(...color);
    if (!isPicture && !options.transparencyColor) filters.push(...fromRgb(options, source));
  }
  if (options.blur) filters.push(`gblur=sigma=${options.blur}`);
  if (options.speed && options.speed !== 1) filters.push(`setpts=${(1 / options.speed).toFixed(4)}*PTS`);
  if (options.fps && target !== 'gif') filters.push(`fps=${options.fps}`);
  if (options.resolution) {
    const [w, h] = options.resolution.split('x').map(Number);
    if (w > 0 && h > 0 && isPicture) {
      filters.push(`scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos`);
    } else if (w > 0 && h > 0) {
      // Fit inside the frame with bars rather than stretching the picture.
      filters.push(`scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos`, `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`, 'setsar=1');
    } else {
      filters.push(`scale=${w}:${h}:flags=lanczos`);
    }
  } else if (options.maxShortSide) {
    const side = options.maxShortSide;
    filters.push(`scale='if(gt(iw,ih),-2,min(iw,${side}))':'if(gt(iw,ih),min(ih,${side}),-2)':flags=lanczos`);
  } else if (options.scalePercent && options.scalePercent !== 100) {
    const factor = (options.scalePercent / 100).toFixed(4);
    filters.push(`scale=trunc(iw*${factor}/2)*2:trunc(ih*${factor}/2)*2:flags=lanczos`);
  }
  return filters;
}

/** atempo only accepts 0.5-2.0, so larger changes are chained. */
function audioFilters(options: TranscodeOptions) {
  const filters: string[] = [];
  if (options.volume !== undefined && options.volume !== 100) filters.push(`volume=${(options.volume / 100).toFixed(3)}`);
  let speed = options.speed && options.speed !== 1 ? options.speed : 0;
  while (speed) {
    const step = Math.max(0.5, Math.min(2, speed));
    filters.push(`atempo=${step.toFixed(4)}`);
    speed = Math.abs(speed / step - 1) < 0.001 ? 0 : speed / step;
  }
  if (options.fadeIn) filters.push(`afade=t=in:st=0:d=${options.fadeIn}`);
  if (options.fadeOut && options.clipDuration) {
    const start = Math.max(0, options.clipDuration - options.fadeOut);
    filters.push(`afade=t=out:st=${start.toFixed(3)}:d=${options.fadeOut}`);
  }
  if (options.normalize) filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');
  return filters;
}

export function usesTwoPasses(target: string, options: TranscodeOptions) {
  return H264_TARGET.test(target) && !options.compression && !!options.videoBitrate && !!(options.targetSizeMB || options.bestQuality);
}

/** Builds the FFmpeg argument list for one conversion. */
export function buildArgs(inputName: string, outputName: string, targetFormat: string, options: TranscodeOptions = {}, source?: SourceColor) {
  const args: string[] = [];
  const target = targetFormat.toLowerCase();

  // Seeking before -i is orders of magnitude faster than seeking on output.
  const start = options.frameTimestamp ?? options.trimStart;
  if (start !== undefined && start > 0) args.push('-ss', String(start));

  args.push('-i', inputName);

  // Output timestamps restart at 0 after an input seek, so trim with a
  // duration rather than an absolute end time.
  if (options.frameTimestamp === undefined && options.trimEnd !== undefined) {
    const duration = options.trimEnd - (options.trimStart ?? 0);
    if (duration > 0) args.push('-t', String(duration));
  }

  const vf = videoFilters(options, target, source);
  if (vf.length > 0) args.push('-vf', vf.join(','));
  if (vf.some((filter) => filter.includes('out_color_matrix'))) args.push(...colorTags(options, source));
  const af = audioFilters(options);
  const silent = !!options.mute && !AUDIO_ONLY.test(target);
  if (af.length > 0 && !STILL_IMAGE.test(target) && !silent) args.push('-af', af.join(','));
  if (silent) args.push('-an');
  if (options.mono) args.push('-ac', '1');

  // Cutting a copied track can only happen between packets, so trims re-encode it.
  if (options.copyAudio && !options.trimStart && af.length === 0 && !silent) args.push('-c:a', 'copy');
  else if (options.audioBitrate) args.push('-b:a', options.audioBitrate);
  if (options.compression && !STILL_IMAGE.test(target) && !AUDIO_ONLY.test(target)) {
    args.push(...videoCompressionArgs(target, options.compression, options));
  } else if (usesTwoPasses(target, options)) {
    // Knowing the whole clip up front, bits can move to the scenes that need them.
    const rate = options.videoBitrate as number;
    // Screen and game recordings have uneven frame times. Left alone, this core
    // snaps them to a fixed rate, which repeats frames and makes motion stutter.
    args.push('-vsync', 'passthrough', '-enc_time_base', '-1');
    args.push('-c:v', 'libx264', '-preset', options.bestQuality === false ? 'veryfast' : options.targetSizeMB ? 'slow' : 'medium', '-pix_fmt', 'yuv420p',
      '-b:v', String(rate), '-maxrate', String(rate * 2), '-bufsize', String(rate * 4));
  } else if (options.videoBitrate && !STILL_IMAGE.test(target)) {
    args.push('-b:v', String(options.videoBitrate), '-maxrate', String(options.videoBitrate), '-bufsize', String(options.videoBitrate * 2));
  }
  // Players guess an untagged small picture is BT.601, which would shift an HD source's colours.
  if (source?.matrix === 'bt709' && H264_TARGET.test(target) && !args.includes('-colorspace')) {
    args.push('-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709');
  }
  if (options.compression) {
    const { sampleRate } = pcmShapeFor(target, options.compression);
    if (sampleRate) args.push('-ar', String(sampleRate));
    if (target === 'flac') args.push('-compression_level', '8');
  }
  // JPEG quality: FFmpeg's scale is inverted (1 best, 31 worst).
  if (options.quality && /^(jpg|jpeg)$/.test(target)) {
    args.push('-q:v', String(Math.max(1, Math.round(31 - (options.quality / 100) * 30))));
  }
  if (options.quality && target === 'webp') args.push('-quality', String(options.quality));
  if (!options.preserveMetadata) args.push('-map_metadata', '-1');

  // Single-frame stills (either an explicit frame grab or a still-image target).
  if (options.frameTimestamp !== undefined || STILL_IMAGE.test(target)) args.push('-frames:v', '1');
  // Dropping the video stream keeps audio containers valid (e.g. cover art in MP3).
  if (AUDIO_ONLY.test(target)) args.push('-vn');

  args.push(outputName);
  return args;
}

/** Caps every stage: left alone, FFmpeg sizes its filter threads to the CPU and drains the pool. */
export function withThreads(args: string[]) {
  const count = String(FFMPEG_THREADS);
  return ['-filter_threads', count, '-threads', count, ...args.slice(0, -1), '-threads', count, ...args.slice(-1)];
}
