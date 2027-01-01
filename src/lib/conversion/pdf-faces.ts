import type { Font } from "@cantoo/fontkit";
import type { FontFamily } from "./pdf-fonts";
import { hostedFile } from "../file-host";

/**
 * Complete font faces for characters a PDF's own subset font does not hold.
 * In order of fidelity:
 *  1. the exact face installed on this computer (Local Font Access, once the
 *     user has allowed it), matched by the PDF's PostScript name;
 *  2. the same family from Google Fonts, or an openly licensed face that is
 *     metric-compatible with the original (Arimo for Arial/Helvetica, Tinos for
 *     Times, …), so text keeps the same width;
 * fetched per Unicode subset only when a character needs it.
 */

export interface FaceRequest {
  /** PostScript name without the subset prefix, e.g. "Arial-BoldMT". */
  name: string;
  family: FontFamily;
  bold: boolean;
  italic: boolean;
}

export interface FullFace {
  key: string;
  label: string;
  bytes: Uint8Array;
  font: Font;
}

/** Faces whose glyph widths match a common proprietary font. */
const METRIC_TWINS: [RegExp, string, string][] = [
  [/^(arial|helvetica|arimo|liberationsans)/i, "arimo", "Arimo"],
  [/^(times|tinos|liberationserif)/i, "tinos", "Tinos"],
  [/^(courier|cousine|liberationmono)/i, "cousine", "Cousine"],
  [/^calibri/i, "carlito", "Carlito"],
  [/^cambria/i, "caladea", "Caladea"],
  [/^georgia/i, "gelasio", "Gelasio"],
];
const CLASS_TWIN: Record<FontFamily, [string, string]> = { sans: ["arimo", "Arimo"], serif: ["tinos", "Tinos"], mono: ["cousine", "Cousine"] };
const SUBSETS = ["latin", "latin-ext", "cyrillic", "greek", "vietnamese"];
const WEIGHTS: [RegExp, number][] = [
  [/thin|hairline/i, 100], [/extra-?light|ultra-?light/i, 200], [/light/i, 300], [/medium/i, 500],
  [/semi-?bold|demi/i, 600], [/extra-?bold|ultra-?bold/i, 800], [/black|heavy/i, 900], [/bold/i, 700],
];

const bytesCache = new Map<string, Promise<Uint8Array | null>>();
const fetchBytes = (path: string) => {
  if (!bytesCache.has(path)) {
    bytesCache.set(path, hostedFile(path)
      .then(async (file) => (file ? new Uint8Array(await file.arrayBuffer()) : null))
      .catch(() => { bytesCache.delete(path); return null; }));
  }
  return bytesCache.get(path)!;
};

async function parse(bytes: Uint8Array, postscriptName?: string): Promise<Font | null> {
  const fontkit = (await import("@cantoo/fontkit")).default;
  try {
    const made = postscriptName ? fontkit.create(bytes, postscriptName) : fontkit.create(bytes);
    if (made && "hasGlyphForCodePoint" in made) return made as Font;
    // A collection: take its first face.
    const fonts = (made as unknown as { fonts?: Font[] })?.fonts;
    return fonts?.[0] ?? null;
  } catch {
    return null;
  }
}

function weightOf(req: FaceRequest) {
  const rest = req.name.replace(/^[^-,]*[-,]?/, "");
  for (const [re, w] of WEIGHTS) if (re.test(rest)) return w;
  return req.bold ? 700 : 400;
}

/** "OpenSans-SemiBoldItalic" -> "open-sans" (a Google Fonts / Fontsource id). */
function familySlug(name: string) {
  const base = name.split(/[-,]/)[0].replace(/(MT|PS|Std|Pro|LT)$/g, "");
  return base.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/[^A-Za-z0-9-]/g, "").toLowerCase();
}

/** The web family a face resolves to, for showing in the editor. */
export function webTwin(req: FaceRequest): { id: string; label: string; metric: boolean } {
  for (const [re, id, label] of METRIC_TWINS) if (re.test(req.name)) return { id, label, metric: true };
  const slug = familySlug(req.name);
  return { id: slug, label: slug.replace(/(^|-)([a-z])/g, (_, s, c) => (s ? " " : "") + c.toUpperCase()), metric: false };
}

async function localFace(req: FaceRequest): Promise<FullFace | null> {
  if (!localFontsSupported()) return null;
  const query = (window as unknown as { queryLocalFonts?: (o?: { postscriptNames?: string[] }) => Promise<{ postscriptName: string; fullName: string; blob(): Promise<Blob> }[]> }).queryLocalFonts;
  if (!query) return null;
  try {
    const state = await navigator.permissions.query({ name: "local-fonts" as PermissionName });
    if (state.state !== "granted") return null;
    const [found] = await query({ postscriptNames: [req.name] });
    if (!found) return null;
    const bytes = new Uint8Array(await (await found.blob()).arrayBuffer());
    const font = await parse(bytes, found.postscriptName);
    return font ? { key: `local:${found.postscriptName}`, label: `${found.fullName} (installed)`, bytes, font } : null;
  } catch {
    return null;
  }
}

/** Asks the browser for the installed fonts (needs a click). True when granted. */
export async function allowLocalFonts(): Promise<boolean> {
  const query = (window as unknown as { queryLocalFonts?: () => Promise<unknown[]> }).queryLocalFonts;
  if (!query) return false;
  try { return (await query()).length > 0; } catch { return false; }
}

export const localFontsSupported = () => typeof window !== "undefined" && "queryLocalFonts" in window;

/**
 * Faces that together show every character of `text` (best first), or fewer
 * when nothing reachable covers some character.
 */
export async function facesFor(req: FaceRequest, text: string): Promise<FullFace[]> {
  const faces: FullFace[] = [];
  const covered = (cp: number) => faces.some((f) => f.font.hasGlyphForCodePoint(cp));
  const need = () => [...text].map((ch) => ch.codePointAt(0)!).filter((cp) => cp > 32 && !covered(cp));

  const local = await localFace(req);
  if (local) faces.push(local);

  const weight = weightOf(req);
  const style = req.italic ? "italic" : "normal";
  const twin = webTwin(req);
  const ids = twin.metric ? [twin.id] : [twin.id, CLASS_TWIN[req.family][0]];
  for (const id of ids) {
    for (const subset of SUBSETS) {
      if (!need().length) return faces;
      for (const w of [...new Set([weight, req.bold ? 700 : 400, 400])]) {
        const path = `fonts/${id}/${subset}-${w}-${style}.ttf`;
        const bytes = await fetchBytes(path);
        if (!bytes) continue;
        const font = await parse(bytes);
        if (!font) continue;
        // A subset that adds nothing still costs an embed; skip it.
        if (need().some((cp) => font.hasGlyphForCodePoint(cp))) {
          const label = id !== twin.id ? CLASS_TWIN[req.family][1] : twin.metric ? `${twin.label} (same widths)` : twin.label;
          faces.push({ key: path, label, bytes, font });
        }
        break;
      }
    }
  }
  return faces;
}
