import type { PictureModule } from "../frame-loader";

/** The Emscripten module built by encoder/vp9/build.sh. */
export interface Vp9Module extends PictureModule {
  UTF8ToString(pointer: number): string;
  _enc_open(width: number, height: number, fpsNum: number, fpsDen: number, pass: number, kbps: number, speed: number): number;
  _enc_stats(bytes: number): number;
  _enc_stats_data(): number;
  _enc_stats_size(): number;
  _enc_steer(bits: number): void;
  _enc_weight(): number;
  _enc_frame(index: number): number;
  _enc_flush(): number;
  _enc_next(): number;
  _enc_data(): number;
  _enc_index(): number;
  _enc_key(): number;
  _enc_quantizer(): number;
  _enc_error(): number;
  _enc_close(): void;
}
export default function createVp9(): Promise<Vp9Module>;
