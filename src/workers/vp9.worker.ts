import createVp9, { type Vp9Module } from "./vp9/vp9.mjs";
import { serveEncoder, type PartEncoder, type Settings } from "./part-encoder";
import type { EncodedPart } from "@/lib/conversion/encode-types";

/** Encodes one part of a clip as VP9 on this worker's core. */

class Encoder implements PartEncoder {
  private chunks: Uint8Array[] = [];
  private sizes: number[] = [];
  private times: number[] = [];
  private keys: boolean[] = [];
  /** When each frame handed in is shown; the encoder only knows its number. */
  private shown: number[] = [];
  private bytes = 0;

  constructor(private vp9: Vp9Module, private settings: Settings) {
    const { width, height, fps, pass, rate, preset, stats } = settings;
    if (pass === 2 && stats) {
      // The address first: making room may replace the memory behind HEAPU8.
      const at = vp9._enc_stats(stats.frames.length);
      vp9.HEAPU8.set(stats.frames, at);
    }
    const opened = vp9._enc_open(width, height, Math.round(fps * 1000), 1000, pass, pass === 2 ? rate : 1000, Number(preset));
    if (opened < 0) throw new Error(`VP9 could not start (${opened})`);
  }

  get frames() { return this.shown.length; }
  get finished() { return this.settings.pass === 1 ? this.frames : this.sizes.length; }

  encode(time: number) {
    // Two frames at the same moment would break the file.
    this.shown.push(Math.max(time, (this.shown.at(-1) ?? -1) + 1e-3));
    this.check(this.vp9._enc_frame(this.frames - 1));
    this.take();
  }

  private check(result: number) {
    if (result < 0) throw new Error(`VP9 failed: ${this.vp9.UTF8ToString(this.vp9._enc_error())} (frame ${this.frames}, pass ${this.settings.pass})`);
  }

  private take() {
    const { vp9 } = this;
    let count = 0;
    for (let size = vp9._enc_next(); size > 0; size = vp9._enc_next(), count++) {
      const at = vp9._enc_data();
      this.chunks.push(vp9.HEAPU8.slice(at, at + size));
      this.sizes.push(size);
      this.times.push(this.shown[vp9._enc_index()]);
      this.keys.push(!!vp9._enc_key());
      this.bytes += size;
    }
    return count;
  }

  steer(bits: number) { this.vp9._enc_steer(bits); }

  async finish(pause: () => Promise<void>): Promise<EncodedPart> {
    const { vp9, settings: { pass } } = this;
    for (;;) {
      this.check(vp9._enc_flush());
      if (!this.take()) break;
      await pause();
    }
    const weight = pass === 1 ? vp9._enc_weight() : 0;
    const at = vp9._enc_stats_data();
    const stats = pass === 1 ? { frames: vp9.HEAPU8.slice(at, at + vp9._enc_stats_size()) } : undefined;
    vp9._enc_close();
    const data = new Uint8Array(this.bytes);
    let end = 0;
    for (const chunk of this.chunks) { data.set(chunk, end); end += chunk.length; }
    const { bytes, frames, sizes, times, keys } = this;
    if (pass === 2 && sizes.length !== frames) throw new Error(`VP9 returned ${sizes.length} of ${frames} frames`);
    return { bytes, frames, weight, stats, data, sizes, times, keys };
  }
}

serveEncoder({ load: () => createVp9(), open: (vp9, settings) => new Encoder(vp9, settings) });
