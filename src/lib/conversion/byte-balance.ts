/**
 * Lands a clip written in parallel parts on one total size.
 *
 * A finished part is rarely exactly on its goal. What it left over, or took too
 * much, goes to the parts still being written, by how much they have left to do.
 */

interface Running {
  goal: number;
  frames: number;
  done: number;
  steer?: (bits: number) => void;
}

export class ByteBalance {
  private running = new Map<number, Running>();

  start(part: number, goal: number, frames: number) {
    this.running.set(part, { goal, frames, done: 0 });
  }

  progress(part: number, count: number, steer?: (bits: number) => void) {
    const entry = this.running.get(part);
    if (entry) Object.assign(entry, { done: Math.min(entry.frames, entry.done + count), steer });
  }

  finish(part: number, bytes: number) {
    const spare = (this.running.get(part)?.goal ?? bytes) - bytes;
    this.running.delete(part);
    const left = (entry: Running) => (entry.steer ? entry.goal * (1 - entry.done / entry.frames) : 0);
    const entries = [...this.running.values()];
    const ahead = entries.reduce((sum, entry) => sum + left(entry), 0);
    if (!ahead) return;
    for (const entry of entries) {
      const share = (spare * left(entry)) / ahead;
      if (!share) continue;
      entry.goal += share;
      entry.steer?.(share * 8);
    }
  }
}
