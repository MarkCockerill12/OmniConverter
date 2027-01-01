import { ALL_FORMATS, BlobSource, Input, VideoSampleSink } from "mediabunny";
import createX264, { type X264Module } from "./x264/x264.mjs";
import { FrameLoader } from "./x264-frames";
import type { EncodedPart, EncodeTask, PassStats, X264Reply, X264Task } from "@/lib/conversion/x264-types";

/**
 * Encodes one part of a clip with x264 on this worker's core.
 *
 * Several of these run side by side, each on its own stretch of the video, so
 * the whole processor is used without shared memory.
 */

const TICKS = 90_000;
const STATS = "/stats";
const TREE = "/stats.mbtree";
const NAL_SPS = 7;
const NAL_PPS = 8;

let loading: Promise<X264Module> | undefined;
/** What x264 last complained about. */
let complaint = "";

interface Settings {
  width: number;
  height: number;
  fps: number;
  preset: string;
  pass: 1 | 2;
  rate: number;
  peak: number;
  stats?: PassStats;
}

/** Feeds frames that are already loaded into the encoder and collects what comes out. */
class Encoder {
  private chunks: Uint8Array[] = [];
  private sizes: number[] = [];
  private times: number[] = [];
  private keys: boolean[] = [];
  private sps = new Uint8Array();
  private pps = new Uint8Array();
  private last = -1;
  private bytes = 0;
  frames = 0;

  constructor(private x264: X264Module, private settings: Settings) {
    const { width, height, fps, preset, pass, rate, peak, stats } = settings;
    if (pass === 2 && stats) {
      x264.FS.writeFile(STATS, stats.frames);
      x264.FS.writeFile(TREE, stats.tree);
    }
    const opened = x264.ccall("enc_open", "number", ["string", ...Array(8).fill("number")] as ("string" | "number")[], [
      preset, width, height, Math.round(fps * 1000), 1000, pass, pass === 2 ? rate : 0, pass === 1 ? rate : 0, peak,
    ]);
    if (opened < 0) throw new Error(`x264 could not start (${opened})`);
    x264._enc_headers();
    for (let i = 0; i < x264._enc_nal_count(); i++) {
      const at = x264._enc_nal_data(i);
      // Past the four length bytes.
      const nal = x264.HEAPU8.slice(at + 4, at + x264._enc_nal_size(i));
      if (x264._enc_nal_type(i) === NAL_SPS) this.sps = nal;
      if (x264._enc_nal_type(i) === NAL_PPS) this.pps = nal;
    }
  }

  encode(time: number) {
    // Two frames on the same tick would break the stream.
    this.last = Math.max(this.last + 1, Math.round(time * TICKS));
    this.take(this.x264._enc_frame(this.last));
    this.frames++;
  }

  private take(size: number) {
    if (size < 0) throw new Error(`x264 failed: ${complaint} (frame ${this.frames}, pass ${this.settings.pass})`);
    if (!size) return;
    this.bytes += size;
    if (this.settings.pass === 1) return;
    const at = this.x264._enc_nal_data(0);
    this.chunks.push(this.x264.HEAPU8.slice(at, at + size));
    this.sizes.push(size);
    this.times.push(this.x264._enc_pts() / TICKS);
    this.keys.push(!!this.x264._enc_key());
  }

  finish(): EncodedPart {
    for (let size = this.x264._enc_flush(); size !== -1; size = this.x264._enc_flush()) this.take(size);
    this.x264._enc_close();
    const data = new Uint8Array(this.settings.pass === 1 ? 0 : this.bytes);
    let at = 0;
    for (const chunk of this.chunks) { data.set(chunk, at); at += chunk.length; }
    const stats = this.settings.pass === 1 ? { frames: this.x264.FS.readFile(STATS), tree: this.x264.FS.readFile(TREE) } : undefined;
    const { bytes, frames, sizes, times, keys, sps, pps } = this;
    return { bytes, frames, stats, data, sizes, times, keys, sps, pps };
  }
}

async function encodePart(x264: X264Module, task: EncodeTask, onFrames: (count: number) => void) {
  const { from, to, first, origin, speed, maxFps, picture } = task;
  const input = new Input({ source: new BlobSource(task.file), formats: ALL_FORMATS });
  const loader = new FrameLoader(x264, picture);
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("No video track");
    const sink = new VideoSampleSink(track, task.softwareDecode ? { hardwareAcceleration: "prefer-software" } : undefined);
    const encoder = new Encoder(x264, { ...picture, fps: task.fps, preset: task.preset, pass: task.pass, rate: task.rate, peak: task.peak, stats: task.stats });
    const slot = (time: number) => Math.floor(time * (maxFps ?? 0) + 0.25);
    // Each part decides alone which frames to drop, so it assumes a regular frame before its first.
    let previous: number | undefined;
    for await (const sample of sink.samples(from, to)) {
      try {
        if (!first && sample.timestamp < from - 1e-6) continue;
        const time = Math.max(0, (sample.timestamp - origin) / speed);
        if (maxFps) {
          const before = previous ?? (first ? -1 : time - sample.duration / speed);
          previous = time;
          if (slot(before) === slot(time)) continue;
        }
        await loader.load(sample, time);
        encoder.encode(time);
        if (encoder.frames % 8 === 0) onFrames(8);
      } finally {
        sample.close();
      }
    }
    const part = encoder.finish();
    onFrames(part.frames % 8);
    return part;
  } finally {
    loader.dispose();
    input.dispose();
  }
}

/** Encodes a fixed moving pattern, so the page can time this computer. */
function bench(x264: X264Module) {
  const width = 640, height = 360, frames = 30;
  const pixels = x264._malloc(width * height * 4);
  const noise = Uint8Array.from({ length: 65536 }, (_, i) => (Math.imul(i ^ (i >>> 7), 2654435761) >>> 24) & 31);
  let stats: PassStats | undefined;
  let part: EncodedPart | undefined;
  for (const pass of [1, 2] as const) {
    const encoder = new Encoder(x264, { width, height, fps: 30, preset: "medium", pass, rate: pass === 1 ? 26 : 700, peak: 0, stats });
    for (let t = 0; t < frames; t++) {
      const heap = x264.HEAPU8;
      for (let y = 0, at = pixels; y < height; y++) {
        for (let x = 0; x < width; x++, at += 4) {
          const u = x + t * 3, v = y + t;
          const value = 110 + 60 * Math.sin(u / 23) * Math.cos(v / 17) + noise[(v * 257 + u) & 65535];
          heap[at] = value; heap[at + 1] = value * 0.9; heap[at + 2] = 255 - value;
        }
      }
      x264._enc_load_rgba(pixels);
      encoder.encode(t / 30);
    }
    part = encoder.finish();
    stats = part.stats;
  }
  x264._free(pixels);
  return part as EncodedPart;
}

const reply = (message: X264Reply, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(message, transfer);

self.onmessage = async (event: MessageEvent<{ id: number; task: X264Task }>) => {
  const { id, task } = event.data;
  try {
    const x264 = await (loading ??= createX264({ printErr: (line) => { complaint = line; } }));
    const part = task.kind === "bench" ? bench(x264) : await encodePart(x264, task, (count) => reply({ id, type: "frames", count }));
    reply({ id, type: "done", part }, [part.data.buffer]);
  } catch (error) {
    // The encoder may be half open; the next task gets a fresh one.
    loading = undefined;
    reply({ id, type: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
