import type { VideoPlan } from "./video-plan";
import type { X264Preset } from "./conversion/x264-types";
import { workerCount, X264Pool } from "./conversion/x264-pool";

/**
 * How long the software encoder takes on this computer.
 *
 * A short burst on every core gives the first figure. Each real encode then
 * corrects it, so the estimate settles on what this machine really does.
 */

const KEY = "omni-encode-speed-1";
/** Time per pixel against `medium`. */
const COST: Record<X264Preset, number> = { slow: 1.3, medium: 1, faster: 0.67 };
/** Starting workers, decoding the opening and writing the file. */
const FIXED_SECONDS = 2;
/** Longest wait worth trading for a cleaner picture. */
const PATIENCE_SECONDS = 75;
/** The test pattern against real footage, which also has to be decoded and scaled. */
const BENCH_TO_REAL = 0.83;

let measuring: Promise<number> | undefined;

/** Pixels per second at `medium`, both passes included; undefined until measured. */
export function knownSpeed(): number | undefined {
  try {
    const value = Number(localStorage.getItem(KEY));
    return value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function remember(speed: number) {
  try { localStorage.setItem(KEY, String(Math.round(speed))); } catch { /* private browsing */ }
}

/** Times this computer once, in about two seconds. */
export function measureSpeed(): Promise<number> {
  const known = knownSpeed();
  if (known) return Promise.resolve(known);
  return (measuring ??= (async () => {
    const pool = new X264Pool(workerCount(1920, 1080));
    try {
      // The first round only loads the encoder everywhere.
      const round = () => Promise.all(Array.from({ length: pool.size }, () => pool.run({ kind: "bench" })));
      await round();
      const started = performance.now();
      const parts = await round();
      const frames = parts.reduce((sum, part) => sum + part.frames, 0);
      const speed = ((frames * 640 * 360) / ((performance.now() - started) / 1000)) * BENCH_TO_REAL;
      remember(speed);
      return speed;
    } finally {
      pool.destroy();
      measuring = undefined;
    }
  })());
}

type Clip = Pick<VideoPlan, "width" | "height" | "fps" | "duration" | "videoBitrate">;
const pixels = (clip: Clip) => clip.width * clip.height * clip.fps * clip.duration;

/** Seconds per part once a clip is long enough to give every core several. */
const LONG_PART_SECONDS = 4;

/** How many parts a clip is cut into for `workers` cores. */
export function partCount(clip: Clip, workers: number) {
  // Every part opens with a full picture, which a scarce bitrate can afford less often.
  const density = clip.videoBitrate / (clip.width * clip.height * clip.fps);
  const shortest = Math.min(75, Math.max(30, 5 / density));
  const wanted = clip.duration >= workers * 2 * LONG_PART_SECONDS ? Math.min(workers * 3, clip.duration / LONG_PART_SECONDS) : workers;
  return Math.max(1, Math.floor(Math.min(wanted, (clip.fps * clip.duration) / shortest)));
}

/** Work per pixel against a typical 30-second clip at 10 MB: fewer bits are quicker to choose and write. */
function effort(clip: Clip) {
  const density = clip.videoBitrate / (clip.width * clip.height * clip.fps);
  return Math.min(1.8, 0.55 + (0.45 * density) / 0.05);
}

/** Seconds at `medium`. Half the workers already reach full speed, as cores slow down when all are busy. */
function mediumSeconds(clip: Clip, speed: number) {
  const workers = workerCount(clip.width, clip.height);
  return (pixels(clip) * effort(clip)) / (speed * Math.min(1, partCount(clip, workers) / (workers * 0.5)));
}

/** The cleanest preset that finishes in reasonable time, else the fastest good one. */
export function presetFor(clip: Clip, speed: number): X264Preset {
  return mediumSeconds(clip, speed) <= PATIENCE_SECONDS ? "medium" : "faster";
}

export function encodeSeconds(clip: Clip, speed: number) {
  return FIXED_SECONDS + mediumSeconds(clip, speed) * COST[presetFor(clip, speed)];
}

/** Learns from a finished encode. */
export function recordSpeed(clip: Clip, preset: X264Preset, seconds: number) {
  const spent = seconds - FIXED_SECONDS;
  // Start-up dominates very short jobs, and hidden tabs are slowed down.
  if (spent < 4 || document.hidden) return;
  // mediumSeconds(clip, 1) is the work in this clip, counting idle cores.
  const speed = (mediumSeconds(clip, 1) * COST[preset]) / spent;
  const known = knownSpeed();
  remember(known ? (known + speed) / 2 : speed);
}
