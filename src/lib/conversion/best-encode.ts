import type { InputVideoTrack } from "mediabunny";
import type { EditOptions } from "@/lib/formats";
import { measureSpeed, partCount, presetFor, recordSpeed } from "@/lib/encode-speed";
import { INPUT_FORMATS } from "./fast-media";
import { cssFilterFor, quarterTurns } from "./native";
import { ByteBalance } from "./byte-balance";
import { EncodePool, workerCount, type OnFrames } from "./encode-pool";
import { muxParts, prepareAudio } from "./part-mux";
import { codecFor, type Codec, type EncodedPart, type EncodeTask, type PassStats, type PictureJob } from "./encode-types";

/**
 * The best picture for a given size, as fast as the computer allows.
 *
 * The clip is cut into parts that are encoded side by side, one per core, by
 * x264 or for WEBM by VP9. A quick first pass measures every part, which tells
 * how the bytes should be shared out; the second pass writes the parts at that
 * share.
 */

export interface EncodeRequest {
  file: File;
  target: string;
  /** From the planner, so bitrate, size and frame rate are settled. */
  options: EditOptions;
  /** Encodes the sound when the browser cannot. */
  audio: (options: EditOptions) => Promise<Blob>;
  onProgress?: (percent: number) => void;
}

const MB = 1024 * 1024;
/** Part of a size limit to aim for, and how far below it a file may land before parts are redone. */
const AIM = 0.985;
const CLOSE_ENOUGH = 0.98;
const MAX_CORRECTIONS = 2;
/** Most one part's size is changed by a correction, so parts never differ visibly. */
const MAX_STEP = 0.2;
/** Second-pass work per frame, counted in first-pass frames. */
const SECOND_PASS_COST: Record<Codec, number> = { x264: 2.4, vp9: 6.5 };
/** VP9 takes so long per frame that evenly filled cores matter more than quick seeking. */
const CUT_SLACK: Record<Codec, number> = { x264: 0.2, vp9: 0.04 };
const MUX_BYTES_PER_FRAME: Record<Codec, number> = { x264: 14, vp9: 10 };
/** Quality at which a smaller picture starts to look better than a blockier one. */
const MAX_CRF = 33;
const SAMPLE_CRF = 28;
/** Size trials run on x264; VP9 then needs this much less for the same picture. */
const VP9_SAVING = 1.35;

const WRITABLE = new Set(["mp4", "mov", "mkv", "webm"]);
export const bestEncodeSupports = (ext: string, target: string, options: EditOptions) =>
  typeof window !== "undefined" && "VideoDecoder" in window && "OffscreenCanvas" in window &&
  INPUT_FORMATS.includes(ext) && WRITABLE.has(target) && !!options.videoBitrate && !options.transparencyColor;

interface Part {
  from: number;
  to: number;
  first: boolean;
}

/** One job owns every core, so others wait their turn. */
let turn: Promise<unknown> = Promise.resolve();
export function encodeBest(request: EncodeRequest): Promise<Blob> {
  const job = turn.then(() => encodeWithinMemory(request));
  turn = job.catch(() => undefined);
  return job;
}

/** Running out of memory shows up as any of these, in the encoder or in the decoder. */
const SHORT_OF_MEMORY = /malloc|memory|decod|could not start|stopped responding|crashed/i;

async function encodeWithinMemory(request: EncodeRequest) {
  for (let share = 1; ; share /= 2) {
    try {
      return await encode(request, share);
    } catch (error) {
      if (share < 0.5 || !SHORT_OF_MEMORY.test(String(error))) throw error;
      console.warn("[Convert] Trying again with fewer encoders:", error);
    }
  }
}

const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);

function parseSize(size: string) {
  const [width, height] = size.split("x").map(Number);
  return { width: even(width), height: even(height) };
}

/** Cuts the clip into parts, at the source's own key frames where one is within `slack` of a part. */
async function cutParts(track: InputVideoTrack, start: number, end: number, count: number, slack: number): Promise<Part[]> {
  const { EncodedPacketSink } = await import("mediabunny");
  const length = (end - start) / count;
  const sink = new EncodedPacketSink(track);
  const cuts = [start];
  for (let i = 1; i < count; i++) {
    const ideal = start + i * length;
    const key = (await sink.getKeyPacket(ideal + length * slack))?.timestamp ?? ideal;
    cuts.push(Math.abs(key - ideal) <= length * slack ? key : ideal);
  }
  return cuts.map((from, i) => ({ from, to: cuts[i + 1] ?? end, first: i === 0 }));
}

async function encode({ file, target, options, audio: encodeAudio, onProgress }: EncodeRequest, share: number): Promise<Blob> {
  const began = performance.now();
  const codec = codecFor(target);
  const secondCost = SECOND_PASS_COST[codec];
  const mb = await import("mediabunny");
  const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
  let pool: EncodePool | undefined;
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track || !(await track.canDecode())) throw new Error("This browser cannot decode the video.");

    const length = await input.computeDuration();
    const origin = options.trimStart || Math.max(0, await input.getFirstTimestamp());
    const end = Math.min(options.trimEnd || length, length);
    const speed = options.speed || 1;
    const seconds = Math.max(0.05, (end - origin) / speed);
    const turns = quarterTurns(options);
    const shape = options.crop ?? { width: track.displayWidth, height: track.displayHeight };
    const source = turns % 2 ? { width: shape.height, height: shape.width } : shape;
    let size = options.resolution ? parseSize(options.resolution) : { width: even(source.width), height: even(source.height) };

    const sourceFps = (await track.computePacketStats(200)).averagePacketRate || 30;
    const maxFps = options.fps && options.fps < sourceFps * speed * 0.97 ? options.fps : undefined;
    const fps = Math.min(240, maxFps ?? sourceFps * speed);
    const filter = cssFilterFor(options);
    const picture = (frame: { width: number; height: number }): PictureJob => ({
      ...frame, crop: options.crop, turns, flipH: !!options.flipH, flipV: !!options.flipV, filter, subtitles: options.subtitles,
      edited: !!(options.crop || turns || options.flipH || options.flipV || options.subtitles?.length || filter !== "none"),
    });

    // The pool is sized for the largest picture tried.
    const sound = prepareAudio(file, codec, options, { start: origin, end }, encodeAudio);
    sound.catch(() => undefined);
    const measured = await measureSpeed(codec);
    const workers = Math.max(1, Math.floor(workerCount(codec, size.width, size.height, track.codedWidth * track.codedHeight) * share));
    let crew = new EncodePool(options.sizeTrial ? "x264" : codec, workers);
    pool = crew;
    // Graphics hardware can give up halfway, and decoding is a sliver of the work next to VP9.
    let softwareDecode = codec === "vp9";
    const run = async (task: Omit<EncodeTask, "kind" | "file" | "origin" | "speed" | "fps" | "maxFps" | "softwareDecode">, onFrames?: OnFrames) => {
      const attempt = (software: boolean) => crew.run({ kind: "encode", file, origin, speed, fps, maxFps, softwareDecode: software, ...task }, onFrames);
      if (softwareDecode) return attempt(true);
      try {
        return await attempt(false);
      } catch (error) {
        console.warn("[Convert] Retrying a part with software decoding:", error);
        // Graphics hardware only runs so many decoders at once.
        softwareDecode = true;
        return attempt(true);
      }
    };

    if (options.sizeTrial) {
      size = await pickSize(options, size, codec === "vp9" ? VP9_SAVING : 1, (frame, from, to) =>
        run({ picture: picture(frame), preset: "faster", from, to, first: false, pass: 1, rate: SAMPLE_CRF, peak: 0 }));
      if (crew.codec !== codec) {
        crew.destroy();
        pool = crew = new EncodePool(codec, workers);
      }
    }

    const clip = { ...size, fps, duration: seconds, videoBitrate: options.videoBitrate as number };
    const preset = presetFor(codec, clip, measured);
    const parts = await cutParts(track, origin, end, partCount(clip, workers), CUT_SLACK[codec]);

    // Progress counts frames, weighted by how long each pass takes.
    const expected = seconds * fps;
    let done = 0;
    let total = expected * (1 + secondCost);
    const advance = (weight: number) => (count: number) => {
      done += count * weight;
      onProgress?.(Math.min(99, Math.round((done / total) * 100)));
    };

    // Measured near the final quality: far from it, the second pass misjudges what a picture costs.
    const density = (options.videoBitrate as number) / (size.width * size.height * fps);
    const scarcity = Math.log2(0.06 / density);
    const firstRate = Math.round(Math.min(44, Math.max(18, 30 + scarcity * (scarcity > 0 ? 3.2 : 5))));
    const firstPass = await Promise.all(parts.map((part) =>
      run({ ...part, picture: picture(size), preset, pass: 1, rate: firstRate, peak: 0 }, advance(1))));
    const frames = firstPass.reduce((sum, part) => sum + part.frames, 0);
    if (!frames) throw new Error("No frames were decoded.");
    total = frames * (1 + secondCost);

    const audio = await sound;
    const limit = options.targetSizeMB ? options.targetSizeMB * MB : Infinity;
    const fixed = (audio ? audio.bytes + audio.packets.length * 8 : 0) + frames * MUX_BYTES_PER_FRAME[codec] + 2000;
    const aim = Math.min(limit * AIM, options.sizeTarget ?? Infinity);
    const videoBytes = Number.isFinite(aim) ? Math.max(aim - fixed, 1000) : ((options.videoBitrate as number) * seconds) / 8;
    const weights = firstPass.reduce((sum, part) => sum + part.weight, 0);

    // VP9 is told a steady frame rate, so its seconds are counted in frames.
    const spans = parts.map((part, i) => (codec === "vp9" ? firstPass[i].frames / fps : (part.to - part.from) / speed));
    const goals = firstPass.map((part) => (part.weight / weights) * videoBytes);
    const rate = (i: number) => (goals[i] * 8) / spans[i] / 1000;
    const filled = firstPass.map((_, i) => i).filter((i) => firstPass[i].frames);
    const peak = Math.max(...filled.map(rate)) * 1.3;
    const balance = new ByteBalance();
    const write = async (i: number, balanced: boolean) => {
      const count = advance(secondCost);
      const part = await run(
        { ...parts[i], picture: picture(size), preset, pass: 2, rate: rate(i), peak, stats: firstPass[i].stats as PassStats },
        (frameCount, steer) => {
          count(frameCount);
          if (balanced && codec === "vp9") balance.progress(i, frameCount, steer);
        }
      );
      if (balanced) balance.finish(i, part.bytes);
      return part;
    };
    // The heaviest parts start first, so none is left running alone at the end.
    const made: EncodedPart[] = [];
    for (const i of filled) balance.start(i, goals[i], firstPass[i].frames);
    await Promise.all([...filled].sort((a, b) => goals[b] - goals[a]).map(async (i) => { made[i] = await write(i, true); }));

    const build = () => muxParts(target, codec, filled.map((i) => made[i]), audio, { ...size, fps, end: seconds });
    let best = await build();
    for (let round = 0; Number.isFinite(aim) && round < MAX_CORRECTIONS; round++) {
      const miss = aim - best.size;
      if (best.size <= limit && best.size >= aim * CLOSE_ENOUGH) break;
      // As few parts as possible carry the difference, those furthest off their goal first.
      const order = [...filled].sort((a, b) => (miss > 0 ? 1 : -1) * ((goals[b] - made[b].bytes) - (goals[a] - made[a].bytes)));
      const chosen: number[] = [];
      let room = 0;
      for (const i of order) {
        if (room >= Math.abs(miss)) break;
        chosen.push(i);
        room += made[i].bytes * MAX_STEP;
      }
      const change = miss / chosen.reduce((sum, i) => sum + made[i].bytes, 0);
      total += chosen.reduce((sum, i) => sum + made[i].frames, 0) * secondCost;
      const before = [...made];
      await Promise.all(chosen.map(async (i) => {
        goals[i] *= Math.max(0.3, 1 + change);
        // Parts miss their goal the same way twice, so the goal moves by what the size should, without steering.
        made[i] = await write(i, false);
      }));
      const next = await build();
      const better = next.size <= limit ? best.size > limit || next.size > best.size : next.size < best.size;
      if (better) best = next;
      else made.splice(0, made.length, ...before);
      // More bits went unused: the picture is already as good as it gets.
      if (next.size <= limit && miss > 0 && next.size < aim - miss * 0.8) break;
    }

    const took = (performance.now() - began) / 1000;
    recordSpeed(codec, clip, preset, took);
    console.info(`[Convert] ${codec} ${preset} ${size.width}x${size.height}, ${frames} frames, ${filled.length} parts on ${workers} workers, ${(best.size / MB).toFixed(2)} MB in ${took.toFixed(1)}s`);
    return best;
  } finally {
    pool?.destroy();
    input.dispose();
  }
}

/** Tries short samples at each size and takes the largest that stays clean at the available bitrate. */
async function pickSize(
  options: EditOptions,
  fallback: { width: number; height: number },
  saving: number,
  sample: (size: { width: number; height: number }, from: number, to: number) => Promise<EncodedPart>
) {
  const trial = options.sizeTrial;
  if (!trial) return fallback;
  const sizes = trial.sizes.map(parseSize);
  const budget = ((options.videoBitrate as number) / 8) * trial.length * trial.starts.length * (saving / (options.speed || 1));
  const needed = await Promise.all(sizes.map(async (size) => {
    const parts = await Promise.all(trial.starts.map((from) => sample(size, from, from + trial.length)));
    const bytes = parts.reduce((sum, part) => sum + part.bytes, 0);
    // Six steps of CRF halve the size.
    return bytes ? SAMPLE_CRF + 6 * Math.log2(bytes / budget) : 0;
  }));
  const found = needed.findIndex((crf) => crf <= MAX_CRF);
  const index = found < 0 ? sizes.length - 1 : found;
  console.info(`[Convert] size trial ${sizes.map((s, i) => `${s.height}p=${needed[i].toFixed(1)}`).join(" ")}, using ${sizes[index].height}p`);
  return sizes[index];
}
