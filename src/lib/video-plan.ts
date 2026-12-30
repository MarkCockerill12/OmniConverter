import type { CompressionLevel, EditOptions } from "./formats";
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
/** Codecs that need noticeably fewer bits than H.264 for the same picture. */
const EFFICIENT_CODECS = new Set(["hevc", "vp9", "av1"]);

/** Share of a size limit given to the streams; the rest covers the container. */
const STREAM_SHARE = 0.96;
const MIN_VIDEO_BITRATE = 50_000;
/** Below this many bits per pixel a smaller, sharper frame scores better (VMAF). */
const DOWNSCALE_BPP = 0.045;
const TIGHT_BPP = 0.03;
/** Short-side heights tried in turn when bits are scarce. */
const LADDER = [1080, 720, 540, 480, 360, 240];
/** Bitrates at 1080p30; other sizes scale sublinearly, as detail does. */
const LEVEL_BITRATE: Record<Exclude<CompressionLevel, "lossless">, number> = { balanced: 6_000_000, small: 3_700_000, smallest: 2_000_000 };
/** Most of the source bitrate each level may spend. */
const LEVEL_SHARE: Record<Exclude<CompressionLevel, "lossless">, number> = { balanced: 0.7, small: 0.45, smallest: 0.25 };

export const isVideoTarget = (target: string) => VIDEO_CONTAINERS.has(target.toLowerCase());

/** True when something in the request decides how many bits the video gets. */
export function hasRateControl(options: EditOptions) {
  return !!options.targetSizeMB || !!options.videoBitrate || (!!options.compression && options.compression !== "lossless");
}

/** The slow software encoder writes H.264 only and cannot burn in subtitles. */
export function usesBestQuality(options: EditOptions, target: string) {
  return !!options.bestQuality && hasRateControl(options) && H264_CONTAINERS.has(target.toLowerCase()) && !options.subtitles?.length;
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
  return target === "webm" ? ["opus", "vorbis"].includes(probe.audioCodec) : probe.audioCodec === "aac";
}

/** Audio gives way first on tiny budgets, where every kilobit shows in the picture. */
function audioShare(total: number, wanted: number) {
  const ceiling = total < 250_000 ? 32_000 : total < 500_000 ? 64_000 : total < 1_000_000 ? 96_000 : wanted;
  return Math.min(wanted, ceiling);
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
  const compatible = h264 && probe.videoCodec === "avc" && (!hasAudio || probe.audioCodec === "aac");
  if (options.targetSizeMB && probe.size <= limitBytes * 0.99 && compatible && !changesPicture(options) && !options.maxShortSide && !changesSound(options)) {
    return {
      mode: "copy", ...source, fps: probe.fps, duration,
      videoBitrate: probe.videoBitrate, audioBitrate: hasAudio ? probe.audioBitrate : 0,
      estimatedBytes: probe.size, tight: false, fits: true,
      options: { ...options, videoBitrate: undefined, audioBitrate: undefined, bestQuality: undefined },
    };
  }

  // Audio.
  const totalBitrate = options.targetSizeMB ? (limitBytes * 8 * STREAM_SHARE) / duration : Infinity;
  const wantedAudio = (parseInt(options.audioBitrate || "128k", 10) || 128) * 1000;
  let audioBitrate = hasAudio ? audioShare(totalBitrate, wantedAudio) : 0;
  const copyAudio = hasAudio && canCopyAudio(probe, target, options) && probe.audioBitrate <= audioBitrate * 1.1;
  if (copyAudio) audioBitrate = probe.audioBitrate;

  // Video. More bits than the source carries cannot add detail back.
  const gain = h264 && EFFICIENT_CODECS.has(probe.videoCodec ?? "") ? 1.4 : 1;
  const sourceCeiling = probe.videoBitrate > 0 ? probe.videoBitrate * gain : Infinity;
  const sourceFps = probe.fps || 30;
  const chosen = requestedSize(source, options);
  const start = chosen ?? shrinkTo(source.width, source.height, options.maxShortSide ?? Infinity);

  let videoBitrate: number;
  if (options.targetSizeMB) videoBitrate = Math.min(totalBitrate - audioBitrate, sourceCeiling);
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
  let fps = options.fps ?? sourceFps;
  if (options.targetSizeMB) {
    if (!options.fps && fps > 40 && videoBitrate / (Math.min(1280 * 720, size.width * size.height) * fps) < DOWNSCALE_BPP) fps = 30;
    if (!chosen) {
      const rungs = [size, ...LADDER.filter((s) => s < Math.min(size.width, size.height)).map((s) => shrinkTo(size.width, size.height, s))];
      size = rungs.find((r) => videoBitrate / (r.width * r.height * fps) >= DOWNSCALE_BPP) ?? rungs[rungs.length - 1];
    }
  }

  const resized = !chosen && (size.width < source.width - 1 || size.height < source.height - 1);
  return {
    mode: "encode", ...size, fps, duration, videoBitrate, audioBitrate,
    estimatedBytes: ((videoBitrate + audioBitrate) * duration) / 8,
    tight: videoBitrate / (size.width * size.height * fps) < TIGHT_BPP && videoBitrate < sourceCeiling * 0.9,
    fits,
    options: {
      ...options,
      videoBitrate,
      audioBitrate: hasAudio ? `${Math.max(32, Math.round(audioBitrate / 1000))}k` : options.audioBitrate,
      copyAudio: copyAudio || undefined,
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

/** Scales the video bitrate so the next attempt lands under the limit. */
export function tighten(options: EditOptions, producedBytes: number, limitBytes: number): EditOptions {
  const video = options.videoBitrate ?? 2_500_000;
  const audio = options.mute ? 0 : (parseInt(options.audioBitrate || "128k", 10) || 128) * 1000;
  const next = (video + audio) * (limitBytes / producedBytes) * 0.95 - audio;
  return { ...options, videoBitrate: Math.round(Math.max(MIN_VIDEO_BITRATE, Math.min(next, video * 0.9))) };
}

/** Rough wait for the slow encoder, from two-pass timings in the browser. */
export const bestQualitySeconds = (plan: VideoPlan, threads: boolean) =>
  (plan.width * plan.height * plan.fps * plan.duration) / (threads ? 5_500_000 : 2_800_000);
