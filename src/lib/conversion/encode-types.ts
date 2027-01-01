import type { EditOptions } from "@/lib/formats";

/** Messages between the page and the encoder workers. */

/** The encoders that run on every core: H.264 by x264 and VP9 by libvpx. */
export type Codec = "x264" | "vp9";

export const codecFor = (target: string): Codec => (target.toLowerCase() === "webm" ? "vp9" : "x264");

/** How a source frame becomes an output frame. */
export interface PictureJob {
  width: number;
  height: number;
  /** False when a frame only needs scaling. */
  edited: boolean;
  crop?: EditOptions["crop"];
  turns: number;
  flipH: boolean;
  flipV: boolean;
  filter: string;
  subtitles?: EditOptions["subtitles"];
}

/** What pass 1 learned about a part, needed by its pass 2. */
export interface PassStats {
  frames: Uint8Array;
  /** x264 only: how much later frames lean on each block. */
  tree?: Uint8Array;
}

export interface EncodeTask {
  kind: "encode";
  file: File;
  picture: PictureJob;
  /** x264's preset name, or the `cpu-used` level of VP9. */
  preset: string;
  /** Source seconds covered by this part; the end is exclusive. */
  from: number;
  to: number;
  /** Also takes the frame already on screen at `from`. */
  first: boolean;
  /** Source time that becomes zero in the output. */
  origin: number;
  speed: number;
  fps: number;
  /** Frames beyond this rate are dropped. */
  maxFps?: number;
  /** 1 measures (x264 at constant quality `rate`); 2 writes the file at `rate` kbps. */
  pass: 1 | 2;
  rate: number;
  /** x264 only: highest kbps any part gets; the same for all of them. */
  peak: number;
  stats?: PassStats;
  softwareDecode?: boolean;
}

export interface BenchTask {
  kind: "bench";
}

export type WorkerTask = EncodeTask | BenchTask;

export interface EncodedPart {
  bytes: number;
  frames: number;
  /** Pass 1 only: how large a share of the bytes this part should get, against the others. */
  weight: number;
  stats?: PassStats;
  /** Pass 2 only: packets back to back in decode order. */
  data: Uint8Array;
  sizes: number[];
  /** Seconds in the finished clip. */
  times: number[];
  keys: boolean[];
  /** x264 only: the stream headers. */
  sps?: Uint8Array;
  pps?: Uint8Array;
}

/** Tells a running VP9 part how many bits to spend beyond its plan, or to save when negative. */
export interface Steer {
  id: number;
  steer: number;
}

export type WorkerReply =
  | { id: number; type: "frames"; count: number }
  | { id: number; type: "done"; part: EncodedPart }
  | { id: number; type: "error"; message: string };
