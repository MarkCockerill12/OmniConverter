import { getExtension } from "./utils";

export type Category = "Image" | "3D Model" | "Document" | "Video" | "Audio" | "Archive" | "Unrecognized";

export const FORMAT_CATEGORIES: Record<Category, string[]> = {
  "Image": ["PNG", "JPG", "JPEG", "WEBP", "GIF", "TIFF", "TIF", "BMP", "SVG", "ICO", "AVIF"],
  "3D Model": ["GLB", "GLTF", "OBJ", "STL", "FBX", "DAE", "3MF", "PLY", "SZS", "MDL0"],
  "Document": ["PDF", "DOCX", "DOC", "TXT", "RTF", "MD"],
  "Video": ["MP4", "WEBM", "MKV", "MOV", "AVI", "TS", "M4V"],
  "Audio": ["MP3", "WAV", "FLAC", "OGG", "M4A", "AAC", "OPUS"],
  "Archive": ["ZIP", "RAR", "7Z", "TAR", "GZ", "TGZ"],
  "Unrecognized": []
};

export const IMAGE_TARGETS = ["PNG", "JPG", "WEBP", "GIF", "TIFF", "BMP", "ICO"];
export const RASTER_TARGETS = ["PNG", "JPG", "WEBP"];
/** Picture formats that can store transparency. */
export const ALPHA_TARGETS = ["PNG", "WEBP", "GIF", "TIFF", "ICO"];
export const VIDEO_TARGETS = ["MP4", "WEBM", "MKV", "MOV", "AVI"];
export const AUDIO_TARGETS = ["MP3", "WAV", "FLAC", "OGG", "M4A"];
export const MODEL_TARGETS = ["GLB", "GLTF", "OBJ", "STL"];
export const ARCHIVE_TARGETS = ["ZIP", "TAR", "GZ"];

export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
}

/**
 * How hard to squeeze the output. "lossless" never changes the content;
 * the three lossy steps trade quality for size. See `lib/compression.ts`.
 */
export type CompressionLevel = "lossless" | "balanced" | "small" | "smallest";

/** One page of the edited PDF: which source document it comes from, and how it is turned. */
export interface PdfPageRef {
  key: string;
  /** 0 is the queued file; 1+ index into `PdfEdits.attachments`. */
  source: number;
  index: number;
  /** Extra clockwise rotation in degrees, on top of the page's own. */
  rotate: number;
}

/**
 * Something drawn onto a PDF page. Coordinates are in PDF points, measured from
 * the top-left of the page as it is displayed before any extra rotation.
 */
export interface PdfAnnotation {
  id: string;
  page: string;
  /**
   * "redact" removes whatever lies under the box from the file itself;
   * "edit" replaces a line of the page's own text.
   */
  type: "text" | "highlight" | "rect" | "ink" | "image" | "redact" | "edit";
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
  size?: number;
  color?: string;
  opacity?: number;
  /** Ink strokes, as point lists in the same coordinate space. */
  strokes?: { x: number; y: number }[][];
  strokeWidth?: number;
  image?: Blob;
  /** redact/edit: glyphs of the page's own text, as [show sequence, first, last] spans. */
  glyphs?: [number, number, number][];
  /** edit: the line as it was, where it sat and how it looked. */
  source?: {
    x: number; y: number; size: number; text: string; color: string; font: string;
    /** Per character of `text`: index into the expanded `glyphs`, or -1 for a gap that only positioning makes. */
    map?: number[];
  };
  /** edit: "match" reuses the line's own font when it has every character needed. */
  font?: "match" | "sans" | "serif" | "mono";
  bold?: boolean;
  italic?: boolean;
}

export interface PdfEdits {
  pages?: PdfPageRef[];
  /** Extra PDFs or images merged in; referenced by `PdfPageRef.source`. */
  attachments?: File[];
  annotations?: PdfAnnotation[];
  /** Form field values by field name. */
  fields?: Record<string, string | boolean>;
  flattenForm?: boolean;
  watermark?: { text: string; opacity: number; size: number; color: string };
  pageNumbers?: boolean;
  metadata?: { title?: string; author?: string; subject?: string; keywords?: string };
  stripMetadata?: boolean;
  /** Password needed to open the source, when it is encrypted. */
  openPassword?: string;
  /** Encrypt the output with this password. */
  protectPassword?: string;
  /** Write one PDF per page (delivered as a ZIP). */
  split?: boolean;
}

export interface EditOptions {
  compression?: CompressionLevel;
  /** Deflate effort for ZIP/GZ output, 0 (store) to 9. */
  archiveLevel?: number;
  /** Clockwise rotation in 90 degree steps. */
  rotate?: number;
  flipH?: boolean;
  flipV?: boolean;
  /** Percentages, 100 = unchanged. */
  brightness?: number;
  contrast?: number;
  saturation?: number;
  /** Gaussian blur radius in pixels. */
  blur?: number;
  grayscale?: boolean;
  /** Audio gain as a percentage, 100 = unchanged. */
  volume?: number;
  fadeIn?: number;
  fadeOut?: number;
  normalize?: boolean;
  mono?: boolean;
  /** Drop the audio track from a video. */
  mute?: boolean;
  /** Output length in seconds, filled in by the router to place the fade-out. */
  clipDuration?: number;
  pdf?: PdfEdits;
  trimStart?: number;
  trimEnd?: number;
  crop?: { x: number; y: number; width: number; height: number };
  resolution?: string;
  /** Uniform scale as a percentage of the source size. */
  scalePercent?: number;
  /** Encoder quality for lossy image output, 1-100. */
  quality?: number;
  /** Keep source metadata (EXIF/tags); forces the FFmpeg path for images. */
  preserveMetadata?: boolean;
  transparencyColor?: string;
  transparencySimilarity?: number;
  transparencyBlend?: number;
  audioBitrate?: string;
  /** Explicit video bitrate in bits per second. */
  videoBitrate?: number;
  /** Desired output size; converted to a bitrate once the duration is known. */
  targetSizeMB?: number;
  /** Shrinks the picture until its short side fits; never enlarges. */
  maxShortSide?: number;
  /** Keep `maxShortSide` even when a size limit would favour a smaller picture. */
  fixedResolution?: boolean;
  /** Spend far longer encoding for a cleaner picture at the same size. On by default under a size limit. */
  bestQuality?: boolean;
  /** Set by the planner: bytes to aim for, and the share of them that is not video. */
  sizeTarget?: number;
  fixedBytes?: number;
  /** Set by the planner: frame sizes worth comparing (largest first) and where to sample the source. */
  sizeTrial?: SizeTrial;
  /** Set by the planner: the source audio already fits and is kept as it is. */
  copyAudio?: boolean;
  fps?: number;
  /** Playback rate multiplier (0.25 - 4). */
  speed?: number;
  frameTimestamp?: number;
  subtitles?: SubtitleCue[];
  subtitleName?: string;
}

export interface SizeTrial {
  sizes: string[];
  fps: number;
  /** Sample positions and length, in seconds of the source. */
  starts: number[];
  length: number;
}

export function getFileCategory(fileName: string): Category {
  const ext = fileName.split('.').pop()?.toUpperCase() || "";
  for (const [cat, exts] of Object.entries(FORMAT_CATEGORIES)) {
    if (exts.includes(ext)) return cat as Category;
  }
  return "Unrecognized";
}

/**
 * The formats Omni can actually produce for a given source file, grouped by
 * category. An empty result means no engine handles that input.
 */
export function allowedTargets(fileName: string): Partial<Record<Category, string[]>> {
  const ext = getExtension(fileName);
  switch (getFileCategory(fileName)) {
    case "Image":
      // Vector sources are rasterised on a canvas, which only writes RGB formats.
      return ext === "svg"
        ? { "Image": [...RASTER_TARGETS, "ICO"], "Document": ["PDF"] }
        : { "Image": IMAGE_TARGETS, "Document": ["PDF"] };
    case "Video":
      return { "Video": VIDEO_TARGETS, "Audio": AUDIO_TARGETS, "Image": [...RASTER_TARGETS, "GIF"] };
    case "Audio":
      return { "Audio": AUDIO_TARGETS };
    case "3D Model":
      return { "3D Model": MODEL_TARGETS };
    case "Archive":
      if (ext === "rar" || ext === "7z") return {}; // no client-side reader for these containers
      // ZIPs are usually model bundles here, so the 3D tab leads; plain
      // tarballs are more likely to just need repacking. An image target
      // converts the pictures inside a ZIP and keeps everything else.
      return ext === "zip"
        ? { "3D Model": MODEL_TARGETS, "Archive": ARCHIVE_TARGETS, "Image": IMAGE_TARGETS }
        : { "Archive": ARCHIVE_TARGETS, "3D Model": MODEL_TARGETS };
    case "Document":
      if (ext === "pdf") return { "Document": ["PDF", "TXT", "DOCX"], "Image": RASTER_TARGETS };
      if (ext === "docx") return { "Document": ["PDF", "TXT", "MD"] };
      if (ext === "txt" || ext === "md" || ext === "rtf") {
        return { "Document": ["PDF", "DOCX", "TXT", "MD"].filter((t) => t.toLowerCase() !== ext) };
      }
      return {}; // legacy binary .doc has no client-side reader
    default:
      return {};
  }
}

/** True when this file can be converted to `format`. */
export function canConvertTo(fileName: string, format: string) {
  return Object.values(allowedTargets(fileName)).some((formats) => formats.includes(format));
}

/** Every format at least one of these files can become, grouped by category. */
export function combinedTargets(fileNames: string[]): Partial<Record<Category, string[]>> {
  const all = fileNames.map(allowedTargets);
  const combined: Partial<Record<Category, string[]>> = {};
  for (const category of Object.keys(FORMAT_CATEGORIES) as Category[]) {
    const formats = new Set(all.flatMap((targets) => targets[category] ?? []));
    if (formats.size > 0) combined[category] = [...formats];
  }
  return combined;
}

/** True when Omni has an engine that can convert this file to something. */
export function canConvert(fileName: string) {
  return Object.keys(allowedTargets(fileName)).length > 0;
}

export interface Preset {
  id: string;
  label: string;
  hint: string;
  target: string;
  categories: Category[];
  options: EditOptions;
}

/**
 * One-click recipes. `targetSizeMB` is resolved into a bitrate at conversion
 * time, once the source duration is known.
 */
export const PRESETS: Preset[] = [
  {
    id: "discord",
    label: "Discord 10 MB",
    hint: "1080p MP4 that fills the limit",
    target: "MP4",
    categories: ["Video"],
    options: { targetSizeMB: 10, maxShortSide: 1080, fixedResolution: true, audioBitrate: "128k" },
  },
  {
    id: "whatsapp",
    label: "WhatsApp 16 MB",
    hint: "Sharpest MP4 that fits",
    target: "MP4",
    categories: ["Video"],
    options: { targetSizeMB: 16, audioBitrate: "128k" },
  },
  {
    id: "instagram",
    label: "Instagram 1:1",
    hint: "1080x1080 square MP4",
    target: "MP4",
    categories: ["Video"],
    options: { resolution: "1080x1080", videoBitrate: 5_000_000, audioBitrate: "192k" },
  },
  {
    id: "web720",
    label: "Web 720p",
    hint: "Balanced streaming MP4",
    target: "MP4",
    categories: ["Video"],
    options: { maxShortSide: 720, videoBitrate: 2_500_000, audioBitrate: "160k" },
  },
  {
    id: "gif",
    label: "Share GIF",
    hint: "480px, 15 fps, dithered palette",
    target: "GIF",
    categories: ["Video"],
    options: { resolution: "480x-2", fps: 15 },
  },
  {
    id: "podcast",
    label: "Podcast MP3",
    hint: "Mono-friendly 128 kbps",
    target: "MP3",
    categories: ["Video", "Audio"],
    options: { audioBitrate: "128k" },
  },
  {
    id: "shrink-video",
    label: "Shrink video",
    hint: "Same picture, smaller MP4",
    target: "MP4",
    categories: ["Video"],
    options: { compression: "small" },
  },
  {
    id: "archive-audio",
    label: "Archive FLAC",
    hint: "Lossless, about half of WAV",
    target: "FLAC",
    categories: ["Audio"],
    options: { compression: "lossless" },
  },
  {
    id: "web-image",
    label: "Web image",
    hint: "WEBP at 80% quality",
    target: "WEBP",
    categories: ["Image"],
    options: { quality: 80 },
  },
  {
    id: "thumbnail",
    label: "Thumbnail",
    hint: "50% scale JPG",
    target: "JPG",
    categories: ["Image"],
    options: { scalePercent: 50, quality: 85 },
  },
];

/** Parses SRT or WebVTT into cue objects for burn-in. */
export function parseSubtitles(text: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  const toSeconds = (stamp: string) => {
    const [h, m, s] = stamp.replace(",", ".").split(":");
    return Number(h) * 3600 + Number(m) * 60 + parseFloat(s);
  };

  for (const block of text.replace(/\r/g, "").split(/\n{2,}/)) {
    const lines = block.split("\n").filter((l) => l.trim() && !/^WEBVTT/i.test(l));
    const timingIndex = lines.findIndex((l) => l.includes("-->"));
    if (timingIndex === -1) continue;
    const [from, to] = lines[timingIndex].split("-->").map((s) => s.trim().split(" ")[0]);
    const body = lines.slice(timingIndex + 1).join("\n").replace(/<[^>]+>/g, "").trim();
    if (!body) continue;
    try {
      cues.push({ start: toSeconds(from), end: toSeconds(to), text: body });
    } catch {
      /* skip malformed cue */
    }
  }
  return cues;
}
