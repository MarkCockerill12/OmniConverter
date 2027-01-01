/**
 * Carries a photo's EXIF block (camera, date, location) across a canvas
 * conversion, which would otherwise drop it. JPEG, PNG and WebP on both ends.
 */

const EXIF_FORMATS = /^(jpg|jpeg|png|webp)$/i;
const JPEG_HEADER = [0x45, 0x78, 0x69, 0x66, 0, 0]; // "Exif\0\0"

export function canKeepExif(sourceExtension: string, target: string) {
  return EXIF_FORMATS.test(sourceExtension) && EXIF_FORMATS.test(target);
}

const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const withoutHeader = (block: Uint8Array) => (ascii(block, 0, 4) === "Exif" ? block.slice(6) : block.slice());

/** The TIFF-structured EXIF payload of an image, or null when it has none. */
function readExif(bytes: Uint8Array): Uint8Array | null {
  const view = viewOf(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let i = 2; i + 4 <= bytes.length && bytes[i] === 0xff && bytes[i + 1] !== 0xda; ) {
      const length = view.getUint16(i + 2);
      if (bytes[i + 1] === 0xe1 && ascii(bytes, i + 4, 4) === "Exif") return withoutHeader(bytes.subarray(i + 4, i + 2 + length));
      i += 2 + length;
    }
  } else if (ascii(bytes, 1, 3) === "PNG") {
    for (let i = 8; i + 12 <= bytes.length; ) {
      const length = view.getUint32(i);
      if (ascii(bytes, i + 4, 4) === "eXIf") return withoutHeader(bytes.subarray(i + 8, i + 8 + length));
      i += 12 + length;
    }
  } else if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    for (let i = 12; i + 8 <= bytes.length; ) {
      const length = view.getUint32(i + 4, true);
      if (ascii(bytes, i, 4) === "EXIF") return withoutHeader(bytes.subarray(i + 8, i + 8 + length));
      i += 8 + length + (length & 1);
    }
  }
  return null;
}

/**
 * The canvas has already turned the picture upright, so the orientation tag is
 * reset. The embedded thumbnail is wiped: it still shows the unedited photo,
 * including anything the user cropped away.
 */
function cleanExif(exif: Uint8Array) {
  const view = viewOf(exif);
  const little = exif[0] === 0x49;
  const u16 = (at: number) => view.getUint16(at, little);
  const u32 = (at: number) => view.getUint32(at, little);
  const first = u32(4);
  const count = u16(first);
  for (let i = 0; i < count; i++) {
    const entry = first + 2 + i * 12;
    if (u16(entry) === 0x0112) view.setUint16(entry + 8, 1, little);
  }
  const link = first + 2 + count * 12;
  const second = link + 4 <= exif.length ? u32(link) : 0;
  if (!second) return exif;
  view.setUint32(link, 0, little);
  let start = 0;
  let length = 0;
  for (let i = 0; i < u16(second); i++) {
    const entry = second + 2 + i * 12;
    if (u16(entry) === 0x0201) start = u32(entry + 8);
    if (u16(entry) === 0x0202) length = u32(entry + 8);
  }
  if (start) exif.fill(0, start, start + length);
  return exif;
}

function crc32(bytes: Uint8Array) {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

function writeExif(image: Uint8Array, exif: Uint8Array, size: { width: number; height: number }): BlobPart[] | null {
  const part = (bytes: Uint8Array) => bytes as unknown as BlobPart;

  if (image[0] === 0xff && image[1] === 0xd8) {
    const length = exif.length + JPEG_HEADER.length + 2;
    if (length > 0xffff) return null;
    return [part(image.slice(0, 2)), part(new Uint8Array([0xff, 0xe1, length >> 8, length & 255, ...JPEG_HEADER])), part(exif), part(image.slice(2))];
  }

  if (ascii(image, 1, 3) === "PNG") {
    const chunk = new Uint8Array(exif.length + 12);
    viewOf(chunk).setUint32(0, exif.length);
    chunk.set([0x65, 0x58, 0x49, 0x66], 4); // "eXIf"
    chunk.set(exif, 8);
    viewOf(chunk).setUint32(exif.length + 8, crc32(chunk.subarray(4, exif.length + 8)));
    const afterHeader = 33; // signature + IHDR
    return [part(image.slice(0, afterHeader)), part(chunk), part(image.slice(afterHeader))];
  }

  if (ascii(image, 8, 4) !== "WEBP") return null;
  // WebP only carries metadata in its extended layout, so a plain file gains a VP8X header.
  let body = image.slice(12);
  if (ascii(body, 0, 4) === "VP8X") {
    body[8] |= 0x08;
  } else {
    const alpha = ascii(body, 0, 4) === "VP8L" && (body[12] >> 4) & 1;
    const w = size.width - 1;
    const h = size.height - 1;
    const header = [0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0x08 | (alpha ? 0x10 : 0), 0, 0, 0, w & 255, (w >> 8) & 255, w >> 16, h & 255, (h >> 8) & 255, h >> 16];
    const extended = new Uint8Array(header.length + body.length);
    extended.set(header);
    extended.set(body, header.length);
    body = extended;
  }
  const chunk = new Uint8Array(8 + exif.length + (exif.length & 1));
  chunk.set([0x45, 0x58, 0x49, 0x46]); // "EXIF"
  viewOf(chunk).setUint32(4, exif.length, true);
  chunk.set(exif, 8);
  const riff = image.slice(0, 12);
  viewOf(riff).setUint32(4, 4 + body.length + chunk.length, true);
  return [part(riff), part(body), part(chunk)];
}

/** Returns `output` with the source's EXIF added, or untouched when there is none to carry. */
export async function copyExif(source: Blob, output: Blob, size: { width: number; height: number }): Promise<Blob> {
  try {
    const exif = readExif(new Uint8Array(await source.arrayBuffer()));
    if (!exif) return output;
    const parts = writeExif(new Uint8Array(await output.arrayBuffer()), cleanExif(exif), size);
    return parts ? new Blob(parts, { type: output.type }) : output;
  } catch {
    return output; // A damaged block must not cost the user their picture.
  }
}
