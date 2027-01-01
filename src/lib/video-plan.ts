import type { CompressionLevel, EditOptions, SizeTrial } from "./formats";
import { resolveCompression } from "./compression";

/**
 * Turns "fit in 10 MB" or "make it smaller" into concrete encoder settings.
 *
 * Pure arithmetic over a probe of the source, shared by the converter and by
 * the editor's estimate so both always describe the same output.
 */

export interface MediaProbe {
  width: number;
  height: number;
  fps: number;
  duration: number;
  size: number;
  /** Bits per second; audio is 0 when there is no audio track. */
  videoBitrate: number;
  audioBitrate: number;
  videoCodec: string | null;
  audioCodec: string | null;
}

export interface VideoPlan {
  /** `copy` keeps the source streams bit for bit. */
  mode: "copy" | "encode";
  width: number;
  height: number;
  fps: number;
  duration: number;
  videoBitrate: number;
  audioBitrate: number;
  estimatedBytes: number;
  /** The bitrate is low enough for artefacts to be obvious. */
  tight: boolean;
  /** False when even the lowest usable bitrate overshoots the size limit. */
  fits: boolean;
  /** The request with every automatic choice filled in. */
  options: EditOptions;
}

const MB = 1024 * 1024;
const VIDEO_CONTAINERS = new Set(["mp4", "mov", "mkv", "webm", "avi"]);
const H264_CONTAINERS = new Set(["mp4", "mov", "mkv"]);
const WEBM_VIDEO = new Set(["vp8", "vp9", "av1"]);
const WEBM_AUDIO = new Set(["opus", "vorbis"]);
/** Codecs that need noticeably fewer bits than H.264 for the same picture. */
const EFFICIENT_CODECS = new Set(["hevc", "vp9", "av1"]);

/** Share of a size limit to fill: 9.9 MB out of 10. */
const FILL = 0.99;
/** Container bookkeeping per frame of video and per second of audio. */
const FRAME_OVERHEAD = 12;
const AUDIO_OVERHEAD = 400;
/** Beyond this multiple of the source bitrate a re-encode is indistinguishable from it. */
const TRANSPARENT_GAIN = 3;
/** Smooth motion is worth its bits down to here; below it, 60 fps is halved. */
const MIN_SMOOTH_BITRATE = 400_000;
const MIN_VIDEO_BITRATE = 50_000;
/** Typical bits per pixel at which a smaller frame starts to look better; the size trial refines it. */
const DOWNSCALE_BPP = 0.045;
const TIGHT_BPP = 0.03;
/** Short-side heights tried in turn when bits are scarce. */
const LADDER = [1080, 900, 720, 540, 480, 360, 240];
/** Seconds per sample of the size trial, and how many are taken. */
const SAMPLE_SECONDS = 1.5;
const SAMPLES = 3;
/** Bitrates at 1080p30; other sizes scale sublinearly, as detail does. */
const LEVEL_BITRATE: Record<Exclude<CompressionLevel, "lossless">, number> = { balanced: 6_000_000, small: 3_700_000, smallest: 2_000_000 };
/** Most of the source bitrate each level may spend. */
const LEVEL_SHARE: Record<Exclude<CompressionLevel, "lossless">, number> = { balanced: 0.7, small: 0.45, smallest: 0.25 };

export const isVideoTarget = (target: string) => VIDEO_CONTAINERS.has(target.toLowerCase());

/** True when something in the request decides how many bits the video gets. */
export function hasRateControl(options: EditOptions) {
  return !!options.targetSizeMB || !!options.videoBitrate || (!!options.compression && options.compression !== "lossless");
}

/** A size limit is a promise of the best picture that fits, so the software encoder is its default. */
export const wantsBestQuality = (options: EditOptions) => options.bestQuality ?? !!options.targetSizeMB;

/** The software encoders write H.264, and VP9 for WEBM. */
export function usesBestQuality(options: EditOptions, target: string) {
  return wantsBestQuality(options) && hasRateControl(options) && (H264_CONTAINERS.has(target.toLowerCase()) || target.toLowerCase() === "webm");
}

const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);

function shrinkTo(width: number, height: number, shortSide: number) {
  const factor = Math.min(1, shortSide / Math.min(width, height));
  return { width: even(width * factor), height: even(height * factor) };
}

/** Frame size after cropping and rotating, before any scaling. */
function editedSize(probe: MediaProbe, options: EditOptions) {
  const width = options.crop?.width || probe.width;
  const height = options.crop?.height || probe.height;
  return Math.round((options.rotate ?? 0) / 90) % 2 ? { width: height, height: width } : { width, height };
}

/** The size the user asked for, or null when it is ours to choose. */
function requestedSize(source: { width: number; height: number }, options: EditOptions) {
  if (options.resolution) {
    const [w, h] = options.resolution.split("x").map(Number);
    if (w > 0 && h > 0) return { width: w, height: h };
    if (w > 0) return { width: w, height: even((source.height * w) / source.width) };
    if (h > 0) return { width: even((source.width * h) / source.height), height: h };
  }
  const scale = options.scalePercent ?? 100;
  if (scale !== 100) return { width: even((source.width * scale) / 100), height: even((source.height * scale) / 100) };
  return null;
}

function changesPicture(o: EditOptions) {
  return !!(o.trimStart || o.trimEnd || o.crop || o.resolution || o.fps || o.rotate || o.flipH || o.flipV || o.blur || o.grayscale ||
    o.subtitles?.length || (o.speed ?? 1) !== 1 || (o.scalePercent ?? 100) !== 100 ||
    (o.brightness ?? 100) !== 100 || (o.contrast ?? 100) !== 100 || (o.saturation ?? 100) !== 100);
}

function changesSound(o: EditOptions) {
  return !!(o.fadeIn || o.fadeOut || o.normalize || o.mono || (o.volume ?? 100) !== 100 || (o.speed ?? 1) !== 1);
}

function canCopyAudio(probe: MediaProbe, target: string, options: EditOptions) {
  if (!probe.audioCodec || changesSound(options)) return false;
  return target === "webm" ? WEBM_AUDIO.has(probe.audioCodec) : probe.audioCodec === "aac";
}

/** Audio gives way first on tiny budgets, where every kilobit shows in the picture. */
function audioShare(total: number, wanted: number) {
  const ceiling = total < 250_000 ? 32_000 : total < 500_000 ? 64_000 : total < 1_000_000 ? 96_000 : wanted;
  return Math.min(wanted, ceiling);
}

/** Evenly spread samples of the part being kept; a short clip is sampled in one piece. */
function samplePoints(start: number, seconds: number) {
  if (seconds <= SAMPLES * SAMPLE_SECONDS * 1.5) return { starts: [start], length: Math.min(seconds, SAMPLES * SAMPLE_SECONDS) };
  const part = seconds / SAMPLES;
  return { starts: Array.from({ length: SAMPLES }, (_, i) => start + part * (i + 0.5) - SAMPLE_SECONDS / 2), length: SAMPLE_SECONDS };
}

/** Null when the request leaves the bitrate to the encoder, or has nothing to do with video. */
export function planVideo(probe: MediaProbe, request: EditOptions, targetFormat: string): VideoPlan | null {
  const target = targetFormat.toLowerCase();
  if (!isVideoTarget(target) || !hasRateControl(request) || !probe.width || !probe.height || !probe.duration) return null;

  const options = resolveCompression(request, target);
  const speed = options.speed || 1;
  const end = Math.min(options.trimEnd || probe.duration, probe.duration);
  const duration = Math.max(0.1, end - (options.trimStart ?? 0)) / speed;
  const limitBytes = options.targetSizeMB ? options.targetSizeMB * MB : Infinity;
  const h264 = H264_CONTAINERS.has(target);
  const source = editedSize(probe, options);
  const hasAudio = !!probe.audioCodec && !options.mute;

  // Already small enough and playable everywhere: re-encoding could only hurt.
  const compatible = target === "webm"
    ? WEBM_VIDEO.has(probe.videoCodec ?? "") && (!hasAudio || WEBM_AUDIO.has(probe.audioCodec ?? ""))
    : h264 && probe.videoCodec === "avc" && (!hasAudio || probe.audioCodec === "aac");
  if (options.targetSizeMB && probe.size <= limitBytes * 0.99 && compatible && !changesPicture(options) && !options.maxShortSide && !changesSound(options)) {
    return {
      mode: "copy", ...source, fps: probe.fps, duration,
      videoBitrate: probe.videoBitrate, audioBitrate: hasAudio ? probe.audioBitrate : 0,
      estimatedBytes: probe.size, tight: false, fits: true,
      options: { ...options, videoBitrate: undefined, audioBitrate: undefined, bestQuality: false },
    };
  }

  // Audio.
  const sourceFps = probe.fps || 30;
  const capFps = options.targetSizeMB ? Math.min(60, sourceFps) : sourceFps;
  const overhead = 2000 + duration * ((options.fps ?? capFps) * FRAME_OVERHEAD + (hasAudio ? AUDIO_OVERHEAD : 0));
  const totalBitrate = options.targetSizeMB ? Math.max(0, (limitBytes * FILL - overhead) * 8) / duration : Infinity;
  const wantedAudio = (parseInt(options.audioBitrate || "128k", 10) || 128) * 1000;
  let audioBitrate = hasAudio ? audioShare(totalBitrate, wantedAudio) : 0;
  const copyAudio = hasAudio && canCopyAudio(probe, target, options) && probe.audioBitrate <= audioBitrate * 1.1;
  if (copyAudio) audioBitrate = probe.audioBitrate;

  // Video. More bits than the source carries cannot add detail back.
  const gain = h264 && EFFICIENT_CODECS.has(probe.videoCodec ?? "") ? 1.4 : 1;
  const sourceCeiling = probe.videoBitrate > 0 ? probe.videoBitrate * gain : Infinity;
  const chosen = requestedSize(source, options);
  const start = chosen ?? shrinkTo(source.width, source.height, options.maxShortSide ?? Infinity);

  let videoBitrate: number;
  if (options.targetSizeMB) videoBitrate = Math.min(totalBitrate - audioBitrate, sourceCeiling * TRANSPARENT_GAIN);
  else if (options.videoBitrate) videoBitrate = Math.min(options.videoBitrate, sourceCeiling);
  else {
    const level = options.compression as Exclude<CompressionLevel, "lossless">;
    const load = (start.width * start.height * (options.fps ?? sourceFps)) / (1920 * 1080 * 30);
    const share = Math.min(0.9, LEVEL_SHARE[level] * gain);
    videoBitrate = Math.min(LEVEL_BITRATE[level] * Math.pow(load, 0.75), probe.videoBitrate > 0 ? probe.videoBitrate * share : Infinity);
  }
  const fits = !options.targetSizeMB || videoBitrate >= MIN_VIDEO_BITRATE || sourceCeiling < MIN_VIDEO_BITRATE;
  videoBitrate = Math.round(Math.max(MIN_VIDEO_BITRATE, videoBitrate));

  // Frame size and rate, chosen only under a size limit and only downwards.
  let size = start;
  let fps = options.fps ?? capFps;
  let sizeTrial: SizeTrial | undefined;
  if (options.targetSizeMB) {
    if (!options.fps && fps > 40 && videoBitrate < MIN_SMOOTH_BITRATE) fps /= 2;
    if (!chosen && !options.fixedResolution) {
      // Larger pictures look no sharper on the screens these files are watched on.
      size = shrinkTo(size.width, size.height, LADDER[0]);
      const rungs = [size, ...LADDER.filter((s) => s < Math.min(size.width, size.height)).map((s) => shrinkTo(size.width, size.height, s))];
      const found = rungs.findIndex((r) => videoBitrate / (r.width * r.height * fps) >= DOWNSCALE_BPP);
      const guess = found < 0 ? rungs.length - 1 : found;
      size = rungs[guess];
      const nearby = rungs.slice(Math.max(0, guess - 2), guess + 4);
      // A huge budget needs no trial: every size would look perfect.
      if (usesBestQuality(options, target) && nearby.length > 1 && !(guess === 0 && videoBitrate / (size.width * size.height * fps) > 0.25)) {
        sizeTrial = { sizes: nearby.map((r) => `${r.width}x${r.height}`), fps, ...samplePoints(options.trimStart ?? 0, duration * speed) };
      }
    }
  }

  const fixedBytes = options.targetSizeMB ? (audioBitrate * duration) / 8 + overhead : 0;
  const estimatedBytes = (videoBitrate * duration) / 8 + (fixedBytes || (audioBitrate * duration) / 8);
  const resized = !chosen && (size.width < source.width - 1 || size.height < source.height - 1);
  return {
    mode: "encode", ...size, fps, duration, videoBitrate, audioBitrate,
    estimatedBytes,
    tight: videoBitrate / (size.width * size.height * fps) < TIGHT_BPP && videoBitrate < sourceCeiling * 0.9,
    fits,
    options: {
      ...options,
      videoBitrate,
      audioBitrate: hasAudio ? `${Math.max(32, Math.round(audioBitrate / 1000))}k` : options.audioBitrate,
      copyAudio: copyAudio || undefined,
      ...(options.targetSizeMB ? { sizeTarget: estimatedBytes, fixedBytes, sizeTrial } : {}),
      ...(resized ? { resolution: `${size.width}x${size.height}` } : {}),
      ...(options.fps || fps !== sourceFps ? { fps } : {}),
    },
  };
}

/** Settings for sources that cannot be probed; the size check then corrects them. */
export function planBlind(options: EditOptions): EditOptions {
  if (!options.targetSizeMB && !options.maxShortSide) return options;
  const free = !options.resolution && (options.scalePercent ?? 100) === 100;
  return {
    ...options,
    videoBitrate: options.videoBitrate ?? 2_500_000,
    maxShortSide: free ? options.maxShortSide ?? 720 : undefined,
  };
}

/** Largest acceptable output in bytes, or Infinity when size was not the point. */
export function sizeLimit(sourceBytes: number, options: EditOptions): number {
  if (options.targetSizeMB) return options.targetSizeMB * MB;
  const enlarges = !!options.resolution || (options.scalePercent ?? 100) > 100 || (options.speed ?? 1) < 1;
  return options.compression && options.compression !== "lossless" && !enlarges ? sourceBytes : Infinity;
}

/** Scales the video bitrate so the next attempt lands on `aimBytes`. */
export function retarget(options: EditOptions, producedBytes: number, aimBytes: number): EditOptions {
  const video = options.videoBitrate ?? 2_500_000;
  const audio = options.mute ? 0 : (parseInt(options.audioBitrate || "128k", 10) || 128) * 1000;
  const next = Math.min(video * 4, (video + audio) * (aimBytes / producedBytes) - audio);
  return { ...options, videoBitrate: Math.round(Math.max(MIN_VIDEO_BITRATE, next)) };
}
