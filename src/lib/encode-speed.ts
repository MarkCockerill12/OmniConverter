import type { VideoPlan } from "./video-plan";
import type { Codec } from "./conversion/encode-types";
import { EncodePool, workerCount } from "./conversion/encode-pool";

/**
 * How long the software encoders take on this computer.
 *
 * A short burst on every core gives the first figure. Each real encode then
 * corrects it, so the estimate settles on what this machine really does.
 */

const KEYS: Record<Codec, string> = { x264: "omni-encode-speed-1", vp9: "omni-encode-speed-vp9-1" };

interface Tier {
  preset: string;
  /** Time per pixel against the codec's reference preset. */
  cost: number;
  /** Used while the reference preset would take no longer than this. */
  patience: number;
}

/** Cleanest first. Longer waits than the patience are not worth a cleaner picture. */
const TIERS: Record<Codec, Tier[]> = {
  x264: [{ preset: "medium", cost: 1, patience: 75 }, { preset: "faster", cost: 0.67, patience: Infinity }],
  vp9: [{ preset: "2", cost: 1.45, patience: 50 }, { preset: "3", cost: 1.2, patience: 90 }, { preset: "5", cost: 1, patience: Infinity }],
};
/** Work of VP9 per pixel, counted in x264's: a first guess until a real encode has been timed. */
const VP9_WORK = 2.8;
/** Starting workers, decoding the opening and writing the file. */
const FIXED_SECONDS = 2;
/** The test pattern against real footage, which also has to be decoded and scaled. */
const BENCH_TO_REAL = 0.83;

let measuring: Promise<number> | undefined;

/** Pixels per second at the reference preset, all passes included; undefined until measured. */
export function knownSpeed(codec: Codec): number | undefined {
  try {
    const value = Number(localStorage.getItem(KEYS[codec]));
    if (value > 0) return value;
    return codec === "vp9" ? vp9From(knownSpeed("x264")) : undefined;
  } catch {
    return undefined;
  }
}

const vp9From = (x264Speed: number | undefined) => x264Speed && x264Speed / VP9_WORK;

function remember(codec: Codec, speed: number) {
  try { localStorage.setItem(KEYS[codec], String(Math.round(speed))); } catch { /* private browsing */ }
}

/** Times this computer once, in about two seconds. */
export async function measureSpeed(codec: Codec): Promise<number> {
  return knownSpeed(codec) ?? (codec === "vp9" ? (await benchmark()) / VP9_WORK : benchmark());
}

function benchmark(): Promise<number> {
  return (measuring ??= (async () => {
    const pool = new EncodePool("x264", workerCount("x264", 1920, 1080));
    try {
      // The first round only loads the encoder everywhere.
      const round = () => Promise.all(Array.from({ length: pool.size }, () => pool.run({ kind: "bench" })));
      await round();
      const started = performance.now();
      const parts = await round();
      const frames = parts.reduce((sum, part) => sum + part.frames, 0);
      const speed = ((frames * 640 * 360) / ((performance.now() - started) / 1000)) * BENCH_TO_REAL;
      remember("x264", speed);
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

/** Seconds at the reference preset. Half the workers already reach full speed, as cores slow down when all are busy. */
function baseSeconds(codec: Codec, clip: Clip, speed: number) {
  const workers = workerCount(codec, clip.width, clip.height);
  return (pixels(clip) * effort(clip)) / (speed * Math.min(1, partCount(clip, workers) / (workers * 0.5)));
}

function tierFor(codec: Codec, clip: Clip, speed: number) {
  const seconds = baseSeconds(codec, clip, speed);
  return TIERS[codec].find((tier) => seconds <= tier.patience) as Tier;
}

/** The cleanest preset that finishes in reasonable time, else the fastest good one. */
export function presetFor(codec: Codec, clip: Clip, speed: number): string {
  return tierFor(codec, clip, speed).preset;
}

export function encodeSeconds(codec: Codec, clip: Clip, speed: number) {
  return FIXED_SECONDS + baseSeconds(codec, clip, speed) * tierFor(codec, clip, speed).cost;
}

/** Learns from a finished encode. */
export function recordSpeed(codec: Codec, clip: Clip, preset: string, seconds: number) {
  const spent = seconds - FIXED_SECONDS;
  // Start-up dominates very short jobs, and hidden tabs are slowed down.
  if (spent < 4 || document.hidden) return;
  const cost = TIERS[codec].find((tier) => tier.preset === preset)?.cost ?? 1;
  // baseSeconds(codec, clip, 1) is the work in this clip, counting idle cores.
  const speed = (baseSeconds(codec, clip, 1) * cost) / spent;
  const known = knownSpeed(codec);
  remember(codec, known ? (known + speed) / 2 : speed);
}
