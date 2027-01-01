import type { EncodedPart, X264Reply, X264Task } from "./x264-types";

/** No sign of life for this long means a decoder or worker has hung. */
const STALL_MS = 60_000;
const MAX_WORKERS = 12;
/** Browsers stop a tab near 8 GB; this leaves room for the page, decoders and peaks. */
const TAB_BUDGET_MB = 4400;

/** How many encoders this device can run at once at a frame size. */
export function workerCount(width: number, height: number) {
  const cores = navigator.hardwareConcurrency || 4;
  // Browsers that hide the memory size get the cautious common value.
  const memory = ((navigator as { deviceMemory?: number }).deviceMemory ?? 8) * 1024;
  const each = 90 + (width * height * 190) / (1024 * 1024);
  return Math.max(1, Math.min(cores, MAX_WORKERS, Math.floor(Math.min(memory / 2.5, TAB_BUDGET_MB) / each)));
}

interface Job {
  id: number;
  task: X264Task;
  onFrames?: (count: number) => void;
  resolve: (part: EncodedPart) => void;
  reject: (error: Error) => void;
}

/** A fixed set of encoder workers fed from one queue. */
export class X264Pool {
  private idle: Worker[] = [];
  private all: Worker[] = [];
  private queue: Job[] = [];
  private running = new Map<Worker, Job>();
  private nextId = 0;
  private lastSign = Date.now();
  private watchdog: ReturnType<typeof setInterval>;

  constructor(readonly size: number) {
    for (let i = 0; i < size; i++) {
      const worker = new Worker(new URL("../../workers/x264.worker.ts", import.meta.url), { type: "module" });
      worker.addEventListener("message", (event: MessageEvent<X264Reply>) => this.receive(worker, event.data));
      worker.addEventListener("error", (event) => this.fail(new Error(event.message || "An encoder worker crashed.")));
      this.all.push(worker);
      this.idle.push(worker);
    }
    this.watchdog = setInterval(() => {
      if (this.running.size && Date.now() - this.lastSign > STALL_MS) this.fail(new Error("The encoder stopped responding."));
    }, 5_000);
  }

  run(task: X264Task, onFrames?: (count: number) => void): Promise<EncodedPart> {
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

  private receive(worker: Worker, reply: X264Reply) {
    this.lastSign = Date.now();
    const job = this.running.get(worker);
    if (!job || job.id !== reply.id) return;
    if (reply.type === "frames") return job.onFrames?.(reply.count);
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
