import { unzipSync, zipSync, gzipSync, gunzipSync } from "fflate";
import { canConvertTo, getFileCategory } from "@/lib/formats";
import { getExtension, stripExtension } from "@/lib/utils";

/**
 * Archive repacking. fflate covers ZIP and gzip; TAR is a 512-byte-header
 * format that is cheaper to implement than to depend on.
 */

export type ArchiveEntries = Record<string, Uint8Array>;

const TEXT = new TextEncoder();
const DECODER = new TextDecoder();

function readOctal(bytes: Uint8Array, offset: number, length: number) {
  const text = DECODER.decode(bytes.subarray(offset, offset + length)).replace(/\0.*$/, "").trim();
  return text ? parseInt(text, 8) : 0;
}

export function untar(data: Uint8Array): ArchiveEntries {
  const entries: ArchiveEntries = {};
  let offset = 0;
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break; // end-of-archive padding

    const rawName = DECODER.decode(header.subarray(0, 100)).replace(/\0.*$/, "");
    const prefix = DECODER.decode(header.subarray(345, 500)).replace(/\0.*$/, "");
    const name = prefix ? `${prefix}/${rawName}` : rawName;
    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    offset += 512;

    if (name && (type === "0" || type === "\0" || type === "48")) {
      entries[name] = data.slice(offset, offset + size);
    }
    offset += Math.ceil(size / 512) * 512;
  }
  return entries;
}

export function tar(entries: ArchiveEntries): Uint8Array {
  const blocks: Uint8Array[] = [];

  for (const [path, data] of Object.entries(entries)) {
    const header = new Uint8Array(512);
    const name = TEXT.encode(path.slice(0, 100));
    header.set(name, 0);
    header.set(TEXT.encode("0000644\0"), 100); // mode
    header.set(TEXT.encode("0000000\0"), 108); // uid
    header.set(TEXT.encode("0000000\0"), 116); // gid
    header.set(TEXT.encode(data.length.toString(8).padStart(11, "0") + "\0"), 124);
    header.set(TEXT.encode(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0"), 136);
    header.set(TEXT.encode("        "), 148); // checksum placeholder (spaces)
    header[156] = 0x30; // typeflag '0' = regular file
    header.set(TEXT.encode("ustar\0"), 257);
    header.set(TEXT.encode("00"), 263);

    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.set(TEXT.encode(checksum.toString(8).padStart(6, "0") + "\0 "), 148);

    blocks.push(header);
    blocks.push(data);
    const padding = (512 - (data.length % 512)) % 512;
    if (padding) blocks.push(new Uint8Array(padding));
  }

  blocks.push(new Uint8Array(1024)); // two empty blocks terminate the archive

  const total = blocks.reduce((sum, b) => sum + b.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const block of blocks) {
    out.set(block, offset);
    offset += block.length;
  }
  return out;
}

/** True for names this module knows how to read. */
export function isReadableArchive(fileName: string) {
  const lower = fileName.toLowerCase();
  return lower.endsWith(".zip") || lower.endsWith(".tar") || lower.endsWith(".gz") || lower.endsWith(".tgz");
}

/** Unpacks ZIP, TAR, TAR.GZ or a single gzipped file into a flat entry map. */
export async function readArchive(file: File): Promise<ArchiveEntries> {
  const ext = getExtension(file.name);
  const lower = file.name.toLowerCase();
  let data: Uint8Array<ArrayBufferLike> = new Uint8Array(await file.arrayBuffer());

  if (ext === "gz" || ext === "tgz") {
    data = gunzipSync(data);
    if (lower.endsWith(".tar.gz") || ext === "tgz" || looksLikeTar(data)) return untar(data);
    return { [file.name.replace(/\.(t?gz)$/i, "") || "file"]: data };
  }
  if (ext === "tar") return untar(data);
  return Object.fromEntries(Object.entries(unzipSync(data)).map(([path, bytes]) => [repairName(path), bytes]));
}

/**
 * macOS writes UTF-8 names without setting the flag that says so, and fflate
 * then reads them as Latin-1. Names that are valid UTF-8 underneath are restored.
 */
function repairName(path: string) {
  const codes = Array.from(path, (char) => char.charCodeAt(0));
  if (!codes.some((code) => code > 0x7f) || codes.some((code) => code > 0xff)) return path;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(codes));
  } catch {
    return path;
  }
}

function looksLikeTar(data: Uint8Array) {
  return data.length > 262 && DECODER.decode(data.subarray(257, 262)) === "ustar";
}

function packLevelFor(level = 6) {
  return Math.max(0, Math.min(9, Math.round(level))) as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
}

/** Repacks an archive into another container format. */
export async function convertArchive(
  file: File,
  target: string,
  packLevel?: number
): Promise<{ blob: Blob; extension: string }> {
  const entries = await readArchive(file);
  if (Object.keys(entries).length === 0) throw new Error("The archive is empty or unreadable.");
  const level = packLevelFor(packLevel);

  switch (target.toLowerCase()) {
    case "zip":
      return { blob: new Blob([zipSync(entries, { level }) as BlobPart], { type: "application/zip" }), extension: "zip" };
    case "tar":
      return { blob: new Blob([tar(entries) as BlobPart], { type: "application/x-tar" }), extension: "tar" };
    case "gz":
      return {
        blob: new Blob([gzipSync(tar(entries), { level }) as BlobPart], { type: "application/gzip" }),
        extension: "tar.gz",
      };
    default:
      throw new Error(`${target.toUpperCase()} is not a supported archive target.`);
  }
}

/** Different spellings of one format, so those files are not re-encoded for nothing. */
function formatId(extension: string) {
  const lower = extension.toLowerCase();
  return lower === "jpeg" ? "jpg" : lower === "tif" ? "tiff" : lower;
}

function isImageEntry(path: string) {
  // macOS stores resource forks as "__MACOSX/._photo.png"; they are not pictures.
  if (path.startsWith("__MACOSX/") || path.split("/").pop()!.startsWith("._")) return false;
  return getFileCategory(path) === "Image";
}

/**
 * Converts the pictures inside a ZIP and packs everything into a new one. Only
 * the extension of a converted picture changes; every other file, and any
 * picture that cannot be converted, is carried over byte for byte.
 */
export async function convertZipImages(
  file: File,
  target: string,
  convertImage: (image: File) => Promise<Blob>,
  { packLevel, onProgress }: { packLevel?: number; onProgress?: (percent: number) => void } = {}
): Promise<{ blob: Blob; note: string }> {
  const entries = await readArchive(file);
  const images = Object.keys(entries).filter(isImageEntry);
  if (images.length === 0) throw new Error("There are no images in this ZIP.");

  const pending = images.filter((path) => formatId(getExtension(path)) !== formatId(target));
  const converted = new Map<string, Uint8Array>();
  let failure: unknown;
  // One at a time: a decoded picture is far larger than its file.
  for (const [index, path] of pending.entries()) {
    onProgress?.(Math.round(5 + (index / pending.length) * 85));
    if (!canConvertTo(path, target.toUpperCase())) continue;
    try {
      const blob = await convertImage(new File([entries[path] as BlobPart], path.split("/").pop()!));
      converted.set(path, new Uint8Array(await blob.arrayBuffer()));
    } catch (err) {
      console.warn(`[Archive] Kept ${path} as it was:`, err);
      failure = err;
    }
  }
  if (pending.length > 0 && converted.size === 0) {
    throw failure ?? new Error(`These images cannot be converted to ${target.toUpperCase()}.`);
  }

  // Untouched files keep their names, so a.png steps aside when a.jpg is already
  // there. Compared without case, as Windows and macOS do when unpacking.
  const taken = new Set(Object.keys(entries).filter((path) => !converted.has(path)).map((path) => path.toLowerCase()));
  const output: ArchiveEntries = {};
  for (const [path, data] of Object.entries(entries)) {
    const result = converted.get(path);
    if (!result) {
      output[path] = data;
      continue;
    }
    const base = stripExtension(path);
    let name = `${base}.${target}`;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}_${n}.${target}`;
    taken.add(name.toLowerCase());
    output[name] = result;
  }

  const kept = pending.length - converted.size;
  const note = pending.length === 0
    ? `images were already ${target.toUpperCase()}`
    : `${converted.size} ${converted.size === 1 ? "image" : "images"} converted${kept ? `, ${kept} could not be and ${kept === 1 ? "was" : "were"} kept` : ""}`;
  const blob = new Blob([zipSync(output, { level: packLevelFor(packLevel) }) as BlobPart], { type: "application/zip" });
  return { blob, note };
}

export interface ArchiveEntryInfo {
  path: string;
  size: number;
}

/** Flat listing used by the archive inspector. */
export async function inspectArchive(file: File): Promise<ArchiveEntryInfo[]> {
  const entries = await readArchive(file);
  return Object.entries(entries)
    .map(([path, data]) => ({ path, size: data.length }))
    .sort((a, b) => a.path.localeCompare(b.path));
}
