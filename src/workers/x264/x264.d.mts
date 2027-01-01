import type { PictureModule } from "../frame-loader";

/** The Emscripten module built by encoder/build.sh. */
export interface X264Module extends PictureModule {
  FS: { readFile(path: string): Uint8Array; writeFile(path: string, data: Uint8Array): void };
  ccall(name: string, returns: "number" | null, types: ("number" | "string")[], args: (number | string)[]): number;
  _enc_headers(): number;
  _enc_nal_count(): number;
  _enc_nal_type(index: number): number;
  _enc_nal_size(index: number): number;
  _enc_nal_data(index: number): number;
  _enc_frame(pts: number): number;
  _enc_flush(): number;
  _enc_pts(): number;
  _enc_key(): number;
  _enc_close(): void;
}
export default function createX264(options?: { printErr?: (line: string) => void }): Promise<X264Module>;
