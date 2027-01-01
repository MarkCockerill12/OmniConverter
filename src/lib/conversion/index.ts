import { getExtension, stripExtension } from "@/lib/utils";
import { ALPHA_TARGETS, getFileCategory, IMAGE_TARGETS, MODEL_TARGETS, type EditOptions } from "@/lib/formats";
import { modelPlanFor, resolveCompression } from "@/lib/compression";
import { isVideoTarget, planBlind, planVideo, retarget, sizeLimit, usesBestQuality } from "@/lib/video-plan";
import { CANVAS_MIME } from "./native";
import { fastLaneSupports } from "./fast-media";
import { bestEncodeSupports } from "./best-encode";
import { codecFor } from "./encode-types";

/**
 * Conversion router.
 *
 * Every job is dispatched to the cheapest engine that can produce the result:
 * canvas/WebAudio first, then the WebCodecs fast lane, then the headless
 * Three.js pipeline, and finally FFmpeg.wasm as the universal fallback. Video
 * with a size limit goes to x264 or VP9 on every core instead, for its quality.
 */

export type Engine = "native" | "webcodecs" | "x264" | "vp9" | "ffmpeg" | "three" | "document" | "archive";

export interface FfmpegBridge {
  (payload: { file: File; target: string; options: EditOptions; onProgress: (percent: number) => void }): Promise<Blob>;
}

export interface ConvertRequest {
  file: File;
  target: string;
  options?: EditOptions;
  ffmpeg: FfmpegBridge;
  nintendoWorker?: Worker | null;
  onProgress?: (percent: number) => void;
  onEngine?: (engine: Engine) => void;
}

export interface ConvertResult {
  blob: Blob;
  fileName: string;
  engine: Engine;
  /** Shown next to the result when it needs a caveat. */
  note?: string;
}

/** Reads a media file's duration without decoding it. */
export async function readDuration(file: File): Promise<number> {
  const url = URL.createObjectURL(file);
  const el = document.createElement(file.type.startsWith("audio") ? "audio" : "video");
  try {
    return await new Promise<number>((resolve) => {
      const done = (value: number) => resolve(Number.isFinite(value) && value > 0 ? value : 0);
      el.onloadedmetadata = () => done(el.duration);
      el.onerror = () => done(0);
      el.preload = "metadata";
      el.src = url;
      setTimeout(() => done(0), 10_000);
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Extra encodes allowed when a file misses its size limit. */
const MAX_SIZE_RETRIES = 2;

/** Picks bitrate, frame size and frame rate for video output from the actual source. */
async function resolveVideoPlan(file: File, target: string, options: EditOptions): Promise<EditOptions> {
  if (getFileCategory(file.name) !== "Video" || !isVideoTarget(target)) return options;
  if (!options.targetSizeMB && !options.videoBitrate && !options.compression) return options;
  const { probeMedia } = await import("./fast-media");
  const probe = await probeMedia(file);
  return probe ? planVideo(probe, options, target)?.options ?? options : planBlind(options);
}

/** The fade-out is placed from the end, so FFmpeg needs the output length up front. */
async function resolveClipDuration(file: File, options: EditOptions): Promise<EditOptions> {
  if (!options.fadeOut) return options;
  const end = options.trimEnd ?? (await readDuration(file));
  const length = (end - (options.trimStart ?? 0)) / (options.speed || 1);
  return length > 0 ? { ...options, clipDuration: length } : options;
}

function outputName(sourceName: string, extension: string) {
  const base = stripExtension(sourceName);
  const sourceExt = getExtension(sourceName);
  // Avoid handing back a file that looks identical to the input.
  return sourceExt === extension ? `${base}_converted.${extension}` : `${base}.${extension}`;
}

export async function convertFile(request: ConvertRequest): Promise<ConvertResult> {
  const { file, ffmpeg, nintendoWorker, onProgress, onEngine } = request;
  const target = request.target.toLowerCase();
  const ext = getExtension(file.name);
  const category = getFileCategory(file.name);
  const options = {
    ...(await resolveClipDuration(
      file,
      await resolveVideoPlan(file, target, resolveCompression(request.options || {}, target))
    )),
  };
  // Settings left over from another format: a moving picture has no single
  // frame, and a format without transparency has nothing to clear.
  if (target === "gif" || getFileCategory(`x.${target}`) !== "Image") options.frameTimestamp = undefined;
  if (!ALPHA_TARGETS.includes(target.toUpperCase())) options.transparencyColor = undefined;
  const report = (engine: Engine) => onEngine?.(engine);
  const finish = (blob: Blob, engine: Engine, extension = target): ConvertResult => {
    onProgress?.(100);
    return { blob, fileName: outputName(file.name, extension), engine };
  };

  // 1. 3D models, and archives asked to produce a model.
  if (category === "3D Model" || (category === "Archive" && MODEL_TARGETS.includes(target.toUpperCase()))) {
    report("three");
    onProgress?.(20);
    const { convert3DModelHeadless } = await import("@/lib/3d-converter");
    const exportOptions = options.compression && target === "glb" ? modelPlanFor(options.compression) : {};
    return finish(await convert3DModelHeadless(file, target, nintendoWorker, exportOptions), "three");
  }

  // 2. Pictures inside a ZIP, each sent back through this router.
  if (ext === "zip" && IMAGE_TARGETS.includes(target.toUpperCase())) {
    report("archive");
    const { convertZipImages } = await import("./archives");
    const { blob, note } = await convertZipImages(
      file,
      target,
      async (image) => (await convertFile({ file: image, target, ffmpeg })).blob,
      { packLevel: options.archiveLevel, onProgress }
    );
    return { ...finish(blob, "archive", "zip"), note };
  }

  // 2b. Archive repacking.
  if (category === "Archive") {
    report("archive");
    onProgress?.(30);
    const { convertArchive } = await import("./archives");
    const { blob, extension } = await convertArchive(file, target, options.archiveLevel);
    return finish(blob, "archive", extension);
  }

  // 3. PDF in: edited PDF, images, text or a Word document out.
  if (ext === "pdf") {
    report("document");
    onProgress?.(20);
    const { editPdf, hasPdfEdits } = await import("./pdf-edit");
    if (target === "pdf") {
      const edited = await editPdf(file, options);
      return finish(edited, "document", edited.type === "application/zip" ? "zip" : "pdf");
    }

    // Page edits apply to every other target too; the intermediate file is
    // never encrypted or split, whatever the PDF output would have been.
    let source = file;
    if (hasPdfEdits(options)) {
      const pdf = { ...options.pdf, protectPassword: undefined, split: false };
      source = new File([await editPdf(file, { pdf })], file.name, { type: "application/pdf" });
      onProgress?.(50);
    }
    const documents = await import("./documents");
    if (target === "txt") return finish(await documents.pdfToText(source), "document");
    if (target === "docx") {
      const { blocksToDocx } = await import("./text-docs");
      return finish(blocksToDocx(await documents.pdfToBlocks(source)), "document");
    }
    const blob = await documents.pdfToImages(source, target, options);
    return finish(blob, "document", blob.type === "application/zip" ? "zip" : target);
  }

  // 3b. Text documents (TXT, Markdown, RTF, DOCX) into each other or PDF.
  if (category === "Document") {
    report("document");
    onProgress?.(30);
    const docs = await import("./text-docs");
    const blocks = await docs.readDocument(file);
    if (target === "pdf") return finish(await docs.blocksToPdf(blocks), "document");
    if (target === "docx") return finish(docs.blocksToDocx(blocks), "document");
    if (target === "txt" || target === "md") return finish(docs.blocksToText(blocks, target === "md"), "document");
    throw new Error(`${ext.toUpperCase()} cannot be written as ${target.toUpperCase()}.`);
  }

  // 4. Images.
  if (category === "Image") {
    if (target === "pdf") {
      report("document");
      const { imageToPdf } = await import("./documents");
      return finish(await imageToPdf(file, options), "document");
    }
    const native = await import("./native");
    if (target === "ico") {
      report("native");
      return finish(await native.convertToIco(file, options), "native");
    }
    // Canvas cannot write GIF, TIFF or BMP.
    if (CANVAS_MIME[target]) {
      report("native");
      try {
        return finish(await native.convertImageNative(file, target, options), "native");
      } catch (err) {
        // Browsers cannot open every format FFmpeg can (TIFF); FFmpeg has no SVG reader.
        if (ext === "svg") throw err;
      }
    }
    report("ffmpeg");
    return finish(await ffmpeg({ file, target, options, onProgress: (p) => onProgress?.(p) }), "ffmpeg");
  }

  // 5. Single frame out of a video: the browser's own decoder is instant.
  if (category === "Video" && CANVAS_MIME[target]) {
    const native = await import("./native");
    try {
      report("native");
      return finish(await native.grabVideoFrame(file, target, options), "native");
    } catch {
      report("ffmpeg");
      return finish(await ffmpeg({ file, target, options, onProgress: (p) => onProgress?.(p) }), "ffmpeg");
    }
  }

  // 6. Audio and video: WebCodecs where possible, FFmpeg otherwise.
  const encode = async (settings: EditOptions): Promise<{ blob: Blob; engine: Engine }> => {
    const isMedia = category === "Video" || category === "Audio";
    if (category === "Video" && usesBestQuality(settings, target) && bestEncodeSupports(ext, target, settings)) {
      const engine = codecFor(target);
      try {
        report(engine);
        const { encodeBest } = await import("./best-encode");
        const audio = (sound: EditOptions) => ffmpeg({ file, target: engine === "vp9" ? "ogg" : "m4a", options: sound, onProgress: () => undefined });
        return { blob: await encodeBest({ file, target, options: settings, audio, onProgress }), engine };
      } catch (err) {
        console.warn(`[Convert] ${engine} unavailable, falling back:`, err);
        // FFmpeg takes hours over VP9, so the browser's own encoder comes first there.
        const quick = { ...settings, bestQuality: false };
        if (engine === "vp9" && fastLaneSupports(ext, target, quick)) return encode(quick);
      }
    }
    if (isMedia && fastLaneSupports(ext, target, settings)) {
      try {
        report("webcodecs");
        const fast = await import("./fast-media");
        let fastOptions = settings;
        if (settings.scalePercent && !settings.resolution) {
          const resolution = await fast.resolveScaledResolution(file, settings.scalePercent);
          if (resolution) fastOptions = { ...settings, resolution };
        }
        return { blob: await fast.convertMediaFast(file, target, fastOptions, (p) => onProgress?.(p)), engine: "webcodecs" };
      } catch (err) {
        console.warn("[Convert] Fast lane unavailable, falling back to FFmpeg:", err);
      }
    }

    // The WebAudio writer only trims; anything else needs a real filter graph.
    const plainAudio = !settings.speed && !settings.fadeIn && !settings.fadeOut && !settings.normalize &&
      !settings.mono && !settings.compression && (settings.volume ?? 100) === 100;
    if (target === "wav" && category === "Audio" && plainAudio) {
      try {
        report("native");
        const { audioToWav } = await import("./native");
        return { blob: await audioToWav(file, settings), engine: "native" };
      } catch {
        /* fall through to FFmpeg */
      }
    }

    // 7. Everything else.
    report("ffmpeg");
    try {
      return { blob: await ffmpeg({ file, target, options: settings, onProgress: (p) => onProgress?.(p) }), engine: "ffmpeg" };
    } catch (err) {
      // A file too big for FFmpeg's memory can still go through the browser's own encoder.
      const fallback = { ...settings, bestQuality: false };
      if (!usesBestQuality(settings, target) || !fastLaneSupports(ext, target, fallback)) throw err;
      console.warn("[Convert] FFmpeg failed, using the browser's encoder:", err);
      return encode(fallback);
    }
  };

  let best = await encode(options);
  if (category !== "Video" || !isVideoTarget(target)) return finish(best.blob, best.engine);

  // Encoders treat a bitrate as a suggestion, so a size limit is checked and enforced.
  const limit = sizeLimit(file.size, request.options || {});
  let settings = options;
  let produced = best.blob.size;
  // The software encoders already fill the limit by themselves.
  const filled = (engine: Engine, size: number) => engine === "x264" || engine === "vp9" || engine === "ffmpeg" || !options.sizeTarget || size >= options.sizeTarget * 0.95;
  for (let attempt = 0; attempt < MAX_SIZE_RETRIES && (produced > limit || !filled(best.engine, produced)); attempt++) {
    const aim = Math.min(limit * 0.95, options.sizeTarget ? options.sizeTarget * 0.98 : Infinity);
    const before = produced;
    settings = retarget(settings, produced, aim);
    const next = await encode(settings);
    produced = next.blob.size;
    if (produced <= limit ? best.blob.size > limit || produced > best.blob.size : produced < best.blob.size) best = next;
    // The encoder has nothing left to spend more bits on.
    if (before <= limit && produced >= before && produced < before * 1.02) break;
  }
  const result = finish(best.blob, best.engine);
  if (options.targetSizeMB && best.blob.size > limit) result.note = `over ${options.targetSizeMB} MB, try trimming`;
  return result;
}
