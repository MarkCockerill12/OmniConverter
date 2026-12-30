import type { EditOptions } from "@/lib/formats";
import { needsLosslessVideo, pcmShapeFor } from "@/lib/compression";
import { usesBestQuality, type MediaProbe } from "@/lib/video-plan";
import { cssFilterFor, quarterTurns } from "./native";

/**
 * WebCodecs fast lane.
 *
 * Mediabunny demuxes, re-encodes through the platform's hardware codecs and
 * remuxes — typically 5-20x faster than FFmpeg.wasm for H.264/AAC work, with
 * no 30 MB core download. Anything it cannot express (colour keying, GIF,
 * exotic containers) falls back to the FFmpeg worker.
 */

/** Containers mediabunny can write, mapped to their output-format class name. */
const OUTPUT_FORMATS = ["mp4", "mov", "mkv", "webm", "mp3", "wav", "ogg", "flac", "m4a"] as const;
/** Containers mediabunny can read. */
const INPUT_FORMATS = ["mp4", "mov", "m4a", "mkv", "webm", "mp3", "wav", "ogg", "flac", "aac", "ts"];

export function fastLaneSupports(sourceExt: string, targetExt: string, options: EditOptions = {}) {
  if (typeof window === "undefined") return false;
  if (typeof (window as any).VideoEncoder === "undefined" && typeof (window as any).AudioEncoder === "undefined") return false;
  if (!INPUT_FORMATS.includes(sourceExt)) return false;
  if (!(OUTPUT_FORMATS as readonly string[]).includes(targetExt)) return false;
  // Colour keying has no WebCodecs equivalent; leave it to FFmpeg's filter graph.
  if (options.transparencyColor) return false;
  // Playback-rate changes need a filter graph too.
  if (options.speed && options.speed !== 1) return false;
  // Gain, fades and loudness normalisation are FFmpeg audio filters.
  if ((options.volume ?? 100) !== 100 || options.fadeIn || options.fadeOut || options.normalize) return false;
  // Hardware encoders have no lossless mode.
  if (needsLosslessVideo(targetExt, options) && !AUDIO_ONLY.has(targetExt)) return false;
  // The slow, higher quality encoder only exists in FFmpeg.
  if (usesBestQuality(options, targetExt)) return false;
  // Mediabunny rotates before cropping, the other engines crop first.
  if (options.crop && options.rotate) return false;
  return true;
}

async function buildOutputFormat(target: string) {
  const mb = await import("mediabunny");
  switch (target) {
    case "mp4":
    case "m4a":
      return new mb.Mp4OutputFormat();
    case "mov":
      return new mb.MovOutputFormat();
    case "mkv":
      return new mb.MkvOutputFormat();
    case "webm":
      return new mb.WebMOutputFormat();
    case "mp3":
      return new mb.Mp3OutputFormat();
    case "wav":
      return new mb.WavOutputFormat();
    case "ogg":
      return new mb.OggOutputFormat();
    case "flac":
      return new mb.FlacOutputFormat();
    default:
      throw new Error(`No fast-lane container for .${target}`);
  }
}

const AUDIO_ONLY = new Set(["mp3", "wav", "ogg", "flac", "m4a"]);

const OUTPUT_MIME: Record<string, string> = {
  mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska", webm: "video/webm",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4",
};

/**
 * Per-frame canvas pass: colour filters, mirroring and subtitle cues. FFmpeg.wasm's
 * core carries no libass, so burn-in happens here on a canvas instead.
 */
function buildFrameProcessor(options: EditOptions) {
  let canvas: OffscreenCanvas | null = null;
  const cues = options.subtitles ?? [];
  const filter = cssFilterFor(options);

  return (sample: { timestamp: number; displayWidth: number; displayHeight: number; toCanvasImageSource: () => CanvasImageSource }) => {
    const width = sample.displayWidth;
    const height = sample.displayHeight;
    if (!canvas || canvas.width !== width || canvas.height !== height) canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return sample.toCanvasImageSource();

    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.filter = filter;
    ctx.translate(options.flipH ? width : 0, options.flipV ? height : 0);
    ctx.scale(options.flipH ? -1 : 1, options.flipV ? -1 : 1);
    ctx.drawImage(sample.toCanvasImageSource(), 0, 0, width, height);
    ctx.restore();

    const cue = cues.find((c) => sample.timestamp >= c.start && sample.timestamp <= c.end);
    if (cue) {
      const fontSize = Math.max(14, Math.round(height * 0.055));
      ctx.font = `700 ${fontSize}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.lineJoin = "round";
      ctx.lineWidth = Math.max(2, fontSize * 0.18);
      ctx.strokeStyle = "rgba(0,0,0,0.85)";
      ctx.fillStyle = "#ffffff";

      // Wrap to ~90% of the frame width.
      const maxWidth = width * 0.9;
      const lines: string[] = [];
      for (const raw of cue.text.split("\n")) {
        let line = "";
        for (const word of raw.split(" ")) {
          const candidate = line ? `${line} ${word}` : word;
          if (ctx.measureText(candidate).width > maxWidth && line) {
            lines.push(line);
            line = word;
          } else {
            line = candidate;
          }
        }
        if (line) lines.push(line);
      }

      let y = height - Math.round(height * 0.06);
      for (const line of lines.reverse()) {
        ctx.strokeText(line, width / 2, y);
        ctx.fillText(line, width / 2, y);
        y -= fontSize * 1.2;
      }
    }
    return canvas;
  };
}

/**
 * Runs a conversion entirely on the platform's media stack.
 * Throws (so the caller can fall back to FFmpeg) when the requested output is
 * not encodable on this device.
 */
export async function convertMediaFast(
  file: File,
  target: string,
  options: EditOptions = {},
  onProgress?: (percent: number) => void
): Promise<Blob> {
  const mb = await import("mediabunny");
  const lower = target.toLowerCase();

  const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
  const output = new mb.Output({ format: await buildOutputFormat(lower), target: new mb.BufferTarget() });

  const audioOnly = AUDIO_ONLY.has(lower);
  const video: Record<string, unknown> = audioOnly ? { discard: true } : {};

  if (!audioOnly) {
    if (options.crop) {
      video.crop = { left: options.crop.x, top: options.crop.y, width: options.crop.width, height: options.crop.height };
    }
    if (options.resolution) {
      const [w, h] = options.resolution.split("x").map(Number);
      if (w > 0 && h > 0) {
        video.width = w;
        video.height = h;
        video.fit = "contain";
      } else if (w > 0) {
        video.width = w; // height follows the aspect ratio
      } else if (h > 0) {
        video.height = h;
      }
    }
    // Size-limited files are made for sharing, and H.264 plays everywhere.
    if (options.targetSizeMB && lower !== "webm") video.codec = "avc";
    if (options.fps) video.frameRate = options.fps;
    const turns = quarterTurns(options);
    if (turns) {
      video.rotate = turns * 90;
      video.allowRotationMetadata = false;
    }
    if (options.videoBitrate) {
      video.quality = new mb.Quality({ bitrate: options.videoBitrate });
    } else if (options.compression && options.compression !== "lossless") {
      video.quality = { balanced: mb.QUALITY_MEDIUM, small: mb.QUALITY_LOW, smallest: mb.QUALITY_VERY_LOW }[options.compression];
      // Without this a compatible track is copied across at its original size.
      video.forceTranscode = true;
    }
    if (options.subtitles?.length || options.flipH || options.flipV || cssFilterFor(options) !== "none") {
      video.process = buildFrameProcessor(options);
    }
  }

  const audio: Record<string, unknown> = options.mute && !audioOnly ? { discard: true } : {};
  if (options.audioBitrate && !options.copyAudio) {
    const bits = parseInt(options.audioBitrate, 10) * 1000;
    if (Number.isFinite(bits) && bits > 0) audio.quality = new mb.Quality({ bitrate: bits });
  }
  if (options.mono) audio.numberOfChannels = 1;
  if (options.compression && !options.copyAudio) {
    const { sampleRate } = pcmShapeFor(lower, options.compression);
    if (sampleRate) audio.sampleRate = sampleRate;
    audio.forceTranscode = true;
  }

  const trim: { start?: number; end?: number } = {};
  if (options.trimStart) trim.start = options.trimStart;
  if (options.trimEnd) trim.end = options.trimEnd;

  const conversion = await mb.Conversion.init({
    input,
    output,
    video: video as never,
    audio: audio as never,
    ...(trim.start !== undefined || trim.end !== undefined ? { trim } : {}),
    showWarnings: false,
  });

  if (!conversion.isValid) {
    const reasons = conversion.discardedTracks.map((t) => t.reason).join(", ");
    throw new Error(`Fast lane cannot produce this output (${reasons || "unsupported codec"}).`);
  }

  if (onProgress) conversion.onProgress = (progress) => onProgress(Math.round(progress * 100));
  await conversion.execute();

  const buffer = (output.target as { buffer: ArrayBuffer | null }).buffer;
  if (!buffer) throw new Error("Fast lane produced no output.");
  return new Blob([buffer], { type: OUTPUT_MIME[lower] || "application/octet-stream" });
}

/** Scales a percentage request into explicit pixel dimensions for the fast lane. */
export async function resolveScaledResolution(file: File, scalePercent: number): Promise<string | undefined> {
  try {
    const mb = await import("mediabunny");
    const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
    const track = await input.getPrimaryVideoTrack();
    if (!track) return undefined;
    const width = Math.max(2, Math.round((track.displayWidth * scalePercent) / 100));
    const height = Math.max(2, Math.round((track.displayHeight * scalePercent) / 100));
    // Encoders require even dimensions for 4:2:0 chroma.
    return `${width - (width % 2)}x${height - (height % 2)}`;
  } catch {
    return undefined;
  }
}

/** A short sample measures slightly off, so near misses count as the standard rate. */
function snapFps(measured: number) {
  if (!measured) return 30;
  const nearest = [24, 25, 30, 50, 60, 120].reduce((a, b) => (Math.abs(b - measured) < Math.abs(a - measured) ? b : a));
  return Math.abs(nearest - measured) / nearest < 0.03 ? nearest : Math.min(240, measured);
}

/** Reads what the encoder planner needs to know; null when the file cannot be parsed. */
export async function probeMedia(file: File): Promise<MediaProbe | null> {
  try {
    const mb = await import("mediabunny");
    const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
    const video = await input.getPrimaryVideoTrack();
    if (!video) return null;
    const audio = await input.getPrimaryAudioTrack();
    const [duration, videoStats, audioStats] = await Promise.all([
      input.computeDuration(), video.computePacketStats(200), audio?.computePacketStats(200),
    ]);
    const audioBitrate = audioStats?.averageBitrate ?? 0;
    return {
      width: video.displayWidth,
      height: video.displayHeight,
      fps: snapFps(videoStats.averagePacketRate),
      duration,
      size: file.size,
      // The opening packets rarely represent the whole clip; the file size does.
      videoBitrate: duration > 0 ? Math.max(0, (file.size * 8) / duration - audioBitrate) : 0,
      audioBitrate,
      videoCodec: video.codec,
      audioCodec: audio?.codec ?? (audio ? "unknown" : null),
    };
  } catch {
    return null;
  }
}
