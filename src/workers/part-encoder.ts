import { ALL_FORMATS, BlobSource, Input, VideoSampleSink } from "mediabunny";
import { FrameLoader, type PictureModule } from "./frame-loader";
import type { EncodedPart, EncodeTask, Steer, WorkerReply, WorkerTask } from "@/lib/conversion/encode-types";

/**
 * The part of an encoder worker that does not depend on the codec.
 *
 * Several workers run side by side, each on its own stretch of the video, so
 * the whole processor is used without shared memory.
 */

export type Settings = Pick<EncodeTask, "fps" | "preset" | "pass" | "rate" | "peak" | "stats"> & { width: number; height: number };

/** Takes frames that are already loaded into the module, and collects what comes out. */
export interface PartEncoder {
  /** Frames handed in, and frames whose work is done. */
  readonly frames: number;
  readonly finished: number;
  /** `time` is in seconds of the finished clip. */
  encode(time: number): void;
  /** Writes frames that were held back, calling `pause` between them. */
  finish(pause: () => Promise<void>): EncodedPart | Promise<EncodedPart>;
  /** VP9 only: hands the part more bits, or fewer when negative. */
  steer?(bits: number): void;
}

interface Codec<Module> {
  load: () => Promise<Module>;
  open: (module: Module, settings: Settings) => PartEncoder;
  bench?: (module: Module) => EncodedPart;
}

async function encodePart<Module extends PictureModule>(module: Module, open: Codec<Module>["open"], task: EncodeTask, onFrames: (count: number) => void, started: (encoder: PartEncoder) => void) {
  const { from, to, first, origin, speed, maxFps, picture } = task;
  const input = new Input({ source: new BlobSource(task.file), formats: ALL_FORMATS });
  const loader = new FrameLoader(module, picture);
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("No video track");
    const sink = new VideoSampleSink(track, task.softwareDecode ? { hardwareAcceleration: "prefer-software" } : undefined);
    const encoder = open(module, { ...picture, fps: task.fps, preset: task.preset, pass: task.pass, rate: task.rate, peak: task.peak, stats: task.stats });
    started(encoder);
    let reported = 0;
    const report = () => {
      onFrames(encoder.finished - reported);
      reported = encoder.finished;
    };
    // Messages from the page only arrive while the worker has nothing to do.
    const pause = async () => {
      if (encoder.finished === reported) return;
      report();
      await new Promise((resolve) => { setTimeout(resolve, 0); });
    };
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
        if (encoder.steer && task.pass === 2) await pause();
        else if (encoder.finished - reported >= 8) report();
      } finally {
        sample.close();
      }
    }
    const part = await encoder.finish(pause);
    if (part.frames > reported) onFrames(part.frames - reported);
    return part;
  } finally {
    loader.dispose();
    input.dispose();
  }
}

/** Answers the page's tasks, one at a time. */
export function serveEncoder<Module extends PictureModule>({ load, open, bench }: Codec<Module>) {
  let loading: Promise<Module> | undefined;
  let current: { id: number; encoder: PartEncoder } | undefined;
  const reply = (message: WorkerReply, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(message, transfer);

  self.onmessage = async (event: MessageEvent<{ id: number; task: WorkerTask } | Steer>) => {
    const { id } = event.data;
    if ("steer" in event.data) {
      if (current?.id === id) current.encoder.steer?.(event.data.steer);
      return;
    }
    const { task } = event.data;
    try {
      const encoder = await (loading ??= load());
      if (task.kind === "bench" && !bench) throw new Error("This encoder has no speed test.");
      const part = task.kind === "bench"
        ? (bench as (module: Module) => EncodedPart)(encoder)
        : await encodePart(encoder, open, task, (count) => reply({ id, type: "frames", count }), (made) => { current = { id, encoder: made }; });
      current = undefined;
      reply({ id, type: "done", part }, [part.data.buffer]);
    } catch (error) {
      // The encoder may be half open; the next task gets a fresh one.
      loading = undefined;
      current = undefined;
      reply({ id, type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };
}
