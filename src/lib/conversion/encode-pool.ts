import type { Codec, EncodedPart, WorkerReply, WorkerTask } from "./encode-types";

/** No sign of life for this long means a decoder or worker has hung. */
const STALL_MS = 60_000;
const MAX_WORKERS = 12;
/** Browsers stop a tab near 8 GB; this leaves room for the page, decoders and peaks. */
const TAB_BUDGET_MB: Record<Codec, number> = { x264: 4400, vp9: 5500 };

/** Memory one encoder takes: a fixed part, and one that follows the frame size. */
const FIXED_MB = 90;
const MB_PER_MEGAPIXEL = 190;
/** VP9 parts are decoded in the tab's own memory, which follows the size of the source. */
const DECODER_MB_PER_MEGAPIXEL = 60;

/** The bundler needs each worker's address written out. */
function startWorker(codec: Codec) {
  return codec === "vp9"
    ? new Worker(new URL("../../workers/vp9.worker.ts", import.meta.url), { type: "module" })
    : new Worker(new URL("../../workers/x264.worker.ts", import.meta.url), { type: "module" });
}

/** How many encoders this device can run at once at a frame size, `sourcePixels` being that of the original. */
export function workerCount(codec: Codec, width: number, height: number, sourcePixels = width * height) {
  const cores = navigator.hardwareConcurrency || 4;
  // Browsers that hide the memory size get the cautious common value.
  const memory = ((navigator as { deviceMemory?: number }).deviceMemory ?? 8) * 1024;
  const decoder = codec === "vp9" ? sourcePixels * DECODER_MB_PER_MEGAPIXEL : 0;
  const each = FIXED_MB + (width * height * MB_PER_MEGAPIXEL + decoder) / (1024 * 1024);
  return Math.max(1, Math.min(cores, MAX_WORKERS, Math.floor(Math.min(memory / 2.5, TAB_BUDGET_MB[codec]) / each)));
}

/** `steer` hands a running VP9 part more bits, or fewer when negative. */
export type OnFrames = (count: number, steer?: (bits: number) => void) => void;

interface Job {
  id: number;
  task: WorkerTask;
  onFrames?: OnFrames;
  resolve: (part: EncodedPart) => void;
  reject: (error: Error) => void;
}

/** A fixed set of encoder workers fed from one queue. */
export class EncodePool {
  private idle: Worker[] = [];
  private all: Worker[] = [];
  private queue: Job[] = [];
  private running = new Map<Worker, Job>();
  private nextId = 0;
  private lastSign = Date.now();
  private watchdog: ReturnType<typeof setInterval>;

  constructor(readonly codec: Codec, readonly size: number) {
    for (let i = 0; i < size; i++) {
      const worker = startWorker(codec);
      worker.addEventListener("message", (event: MessageEvent<WorkerReply>) => this.receive(worker, event.data));
      worker.addEventListener("error", (event) => this.fail(new Error(event.message || "An encoder worker crashed.")));
      this.all.push(worker);
      this.idle.push(worker);
    }
    this.watchdog = setInterval(() => {
      if (this.running.size && Date.now() - this.lastSign > STALL_MS) this.fail(new Error("The encoder stopped responding."));
    }, 5_000);
  }

  run(task: WorkerTask, onFrames?: OnFrames): Promise<EncodedPart> {
    return new Promise((resolve, reject) => {
      this.queue.push({ id: ++this.nextId, task, onFrames, resolve, reject });
      this.feed();
    });
  }

  private feed() {
    while (this.idle.length && this.queue.length) {
      const worker = this.idle.pop() as Worker;
      const job = this.queue.shift() as Job;
      this.lastSign = Date.now();
      this.running.set(worker, job);
      worker.postMessage({ id: job.id, task: job.task });
    }
  }

  private receive(worker: Worker, reply: WorkerReply) {
    this.lastSign = Date.now();
    const job = this.running.get(worker);
    if (!job || job.id !== reply.id) return;
    if (reply.type === "frames") return job.onFrames?.(reply.count, (bits) => {
      if (this.running.get(worker) === job) worker.postMessage({ id: job.id, steer: bits });
    });
    this.running.delete(worker);
    this.idle.push(worker);
    if (reply.type === "done") job.resolve(reply.part);
    else job.reject(new Error(reply.message));
    this.feed();
  }

  private fail(error: Error) {
    const jobs = [...this.running.values(), ...this.queue];
    this.destroy();
    for (const job of jobs) job.reject(error);
  }

  destroy() {
    clearInterval(this.watchdog);
    for (const worker of this.all) worker.terminate();
    this.all = [];
    this.idle = [];
    this.queue = [];
    this.running.clear();
  }
}
