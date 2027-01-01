import type { EditOptions } from "@/lib/formats";

/** Messages between the page and the encoder workers. */

export type X264Preset = "slow" | "medium" | "faster";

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
  tree: Uint8Array;
}

export interface EncodeTask {
  kind: "encode";
  file: File;
  picture: PictureJob;
  preset: X264Preset;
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
  /** 1 measures at constant quality `rate`; 2 writes the file at `rate` kbps. */
  pass: 1 | 2;
  rate: number;
  /** Highest kbps any part gets; the same for all of them. */
  peak: number;
  stats?: PassStats;
  softwareDecode?: boolean;
}

export interface BenchTask {
  kind: "bench";
}

export type X264Task = EncodeTask | BenchTask;

export interface EncodedPart {
  bytes: number;
  frames: number;
  stats?: PassStats;
  /** Pass 2 only: packets back to back in decode order. */
  data: Uint8Array;
  sizes: number[];
  /** Seconds in the finished clip. */
  times: number[];
  keys: boolean[];
  sps: Uint8Array;
  pps: Uint8Array;
}

export type X264Reply =
  | { id: number; type: "frames"; count: number }
  | { id: number; type: "done"; part: EncodedPart }
  | { id: number; type: "error"; message: string };
