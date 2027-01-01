import type { VideoSample } from "mediabunny";
import type { PictureJob } from "@/lib/conversion/encode-types";
import { drawSubtitle } from "@/lib/conversion/subtitle-draw";

/** What both encoder modules share: memory, and a way to hand over a picture. */
export interface PictureModule {
  HEAPU8: Uint8Array;
  _enc_load_yuv(y: number, yStride: number, u: number, uStride: number, v: number, vStride: number, width: number, height: number, nv12: number): void;
  _enc_load_rgba(pixels: number): void;
  _malloc(bytes: number): number;
  _free(pointer: number): void;
}

/**
 * Hands decoded frames to the encoder.
 *
 * An untouched frame goes across in its native YUV and is scaled in WebAssembly.
 * Anything else (edits, subtitles, HDR, unusual colour) is drawn on a canvas.
 */
export class FrameLoader {
  private buffer = 0;
  private size = 0;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;

  constructor(private module: PictureModule, private job: PictureJob) {}

  private reserve(bytes: number) {
    if (bytes > this.size) {
      this.module._free(this.buffer);
      this.buffer = this.module._malloc(bytes);
      if (!this.buffer) throw new Error("Out of memory");
      this.size = bytes;
    }
    return this.buffer;
  }

  /** `time` is the position in the finished clip, which is what subtitles follow. */
  async load(sample: VideoSample, time: number) {
    if (!this.job.edited && this.isPlain(sample)) await this.loadYuv(sample);
    else this.loadCanvas(sample, time);
  }

  dispose() {
    this.module._free(this.buffer);
    this.buffer = this.size = 0;
  }

  private isPlain(sample: VideoSample) {
    const { format, rotation, displayWidth, displayHeight, colorSpace } = sample;
    if ((format !== "I420" && format !== "NV12") || rotation !== 0) return false;
    if (colorSpace.fullRange || (colorSpace.matrix && colorSpace.matrix !== "bt709")) return false;
    // An untagged small picture is BT.601 by convention.
    if (!colorSpace.matrix && displayHeight < 720 && displayWidth < 1280) return false;
    // A different shape needs bars, which the canvas adds.
    return Math.abs((displayWidth / displayHeight) * (this.job.height / this.job.width) - 1) < 0.01;
  }

  private async loadYuv(sample: VideoSample) {
    const at = this.reserve(sample.allocationSize());
    const planes = await sample.copyTo(this.module.HEAPU8.subarray(at, at + this.size));
    const { width, height } = sample.visibleRect;
    const nv12 = sample.format === "NV12";
    const [y, u] = planes;
    const v = nv12 ? u : planes[2];
    this.module._enc_load_yuv(at + y.offset, y.stride, at + u.offset, u.stride, at + v.offset, v.stride, width, height, nv12 ? 1 : 0);
  }

  private loadCanvas(sample: VideoSample, time: number) {
    const { width, height, crop, turns, flipH, flipV, filter, subtitles } = this.job;
    this.ctx ??= new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
    const ctx = this.ctx;
    if (!ctx) throw new Error("Canvas 2D context unavailable.");
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, width, height);

    const from = crop ?? { x: 0, y: 0, width: sample.displayWidth, height: sample.displayHeight };
    const sideways = turns % 2 === 1;
    const shown = sideways ? { width: from.height, height: from.width } : from;
    let scaleX = width / shown.width;
    let scaleY = height / shown.height;
    // Rounding to even sizes is absorbed; a different shape gets bars instead of stretching.
    if (Math.abs(scaleX / scaleY - 1) > 0.01) scaleX = scaleY = Math.min(scaleX, scaleY);
    const drawW = from.width * (sideways ? scaleY : scaleX);
    const drawH = from.height * (sideways ? scaleX : scaleY);

    ctx.save();
    ctx.imageSmoothingQuality = "high";
    ctx.filter = filter;
    // Draw centred so rotation and mirroring pivot on the middle of the frame.
    ctx.translate(width / 2, height / 2);
    ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
    ctx.rotate((turns * Math.PI) / 2);
    sample.draw(ctx, from.x, from.y, from.width, from.height, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();
    if (subtitles?.length) drawSubtitle(ctx, subtitles, time, width, height);

    const at = this.reserve(width * height * 4);
    this.module.HEAPU8.set(ctx.getImageData(0, 0, width, height).data, at);
    this.module._enc_load_rgba(at);
  }
}
