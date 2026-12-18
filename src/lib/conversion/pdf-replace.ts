import type { PDFDocument, PDFFont, PDFName, PDFPage } from "@cantoo/pdf-lib";
import type { PdfAnnotation } from "@/lib/formats";
import { mul, pageSpace, type Fill, type Glyph, type Matrix } from "./pdf-content";
import { facesFor, type FaceRequest, type FullFace } from "./pdf-faces";
import { standardFontName, type FontFamily, type FontInfo } from "./pdf-fonts";
import { fmt, serialize } from "./pdf-syntax";

/**
 * Replacing a line of a page's own text the way a person editing it expects:
 * only the characters that changed are rewritten. Glyphs before the change are
 * left exactly where they are; glyphs after it are re-emitted in their own
 * fonts and positions, shifted by the change in width; the new characters
 * take the style of the text they were typed into. A size, colour or position
 * change is applied as one transform over the whole line, so every glyph keeps
 * its font and spacing. Characters the original subset font lacks come from a
 * complete face (see pdf-faces.ts), drawn with the original text state.
 */

type Lib = typeof import("@cantoo/pdf-lib");

/** Per-page state shared by every edit drawn on it. */
export interface ReplaceContext {
  lib: Lib;
  doc: PDFDocument;
  page: PDFPage;
  names: Map<string, PDFName>;
  embedded: Map<string, Promise<PDFFont>>;
}

type Link =
  | { kind: "orig"; font: FontInfo }
  | { kind: "pdf"; key: string; font: PDFFont; face?: FullFace };

interface Segment { link: Link; text: string; hex: string }

const hexOf = (code: number, bytes: number) => code.toString(16).padStart(bytes * 2, "0");
const dot = (a: [number, number], b: [number, number]) => a[0] * b[0] + a[1] * b[1];
const translate = (x: number, y: number): Matrix => [1, 0, 0, 1, x, y];
const isIdentity = (m: Matrix) => m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && Math.abs(m[4]) < 1e-6 && Math.abs(m[5]) < 1e-6;
const fillOp = (f: Fill) => `${f.comps.map(fmt).join(" ")} ${f.space}`;
const hexFill = (hex: string): Fill => {
  const v = hex.replace("#", "");
  return { space: "rg", comps: [0, 2, 4].map((i) => (parseInt(v.slice(i, i + 2), 16) || 0) / 255) };
};

async function embedded(ctx: ReplaceContext, key: string, make: () => Promise<PDFFont>) {
  if (!ctx.embedded.has(key)) ctx.embedded.set(key, make());
  return ctx.embedded.get(key)!;
}

/** Fonts to try for new characters, best first. */
async function chainFor(ctx: ReplaceContext, req: FaceRequest, text: string, own?: FontInfo): Promise<Link[]> {
  const links: Link[] = [];
  if (own && !own.type3) links.push({ kind: "orig", font: own });
  const missing = own ? [...text].filter((ch) => { const c = own.codeFor(ch); return c === undefined || !own.canShow(c); }).join("") : text;
  if (missing.trim()) {
    const fontkit = (await import("@cantoo/fontkit")).default;
    ctx.doc.registerFontkit(fontkit);
    for (const face of await facesFor(req, missing)) {
      try {
        const font = await embedded(ctx, face.key, () => ctx.doc.embedFont(face.bytes, { subset: true }));
        links.push({ kind: "pdf", key: face.key, font, face });
      } catch { /* a face pdf-lib cannot embed: try the next */ }
    }
  }
  const std = standardFontName(req.family, req.bold, req.italic);
  links.push({ kind: "pdf", key: std, font: await embedded(ctx, std, () => ctx.doc.embedFont(std)) });
  return links;
}

function canShow(link: Link, ch: string) {
  if (link.kind === "orig") {
    const code = link.font.codeFor(ch);
    return code !== undefined && link.font.canShow(code);
  }
  if (link.face) return link.face.font.hasGlyphForCodePoint(ch.codePointAt(0)!);
  return new Set(link.font.getCharacterSet()).has(ch.codePointAt(0)!);
}

function segment(text: string, chain: Link[]): Segment[] {
  const segs: Segment[] = [];
  const add = (link: Link, ch: string) => {
    const last = segs[segs.length - 1];
    if (last && last.link === link) last.text += ch;
    else segs.push({ link, text: ch, hex: "" });
  };
  // Whole words come from one face where possible: mixing faces inside a
  // word shows, and text extraction splits the word at the switch.
  for (const word of text.match(/\s+|\S+/g) ?? []) {
    const whole = chain.find((l) => [...word].every((ch) => canShow(l, ch)));
    if (whole) { add(whole, word); continue; }
    for (const raw of word) {
      const link = chain.find((l) => canShow(l, raw));
      if (link) add(link, raw);
      else add(chain[chain.length - 1], "?");
    }
  }
  for (const seg of segs) {
    if (seg.link.kind === "orig") {
      const font = seg.link.font;
      seg.hex = [...seg.text].map((ch) => hexOf(font.codeFor(ch)!, font.twoByte ? 2 : 1)).join("");
    } else {
      seg.hex = seg.link.font.encodeText(seg.text).toString().replace(/[<>]/g, "");
    }
  }
  return segs;
}

/** Advance of `segs` drawn in `style`'s text state, in user space. */
function advanceOf(segs: Segment[], style: Glyph) {
  let tx = 0;
  for (const seg of segs) {
    for (const ch of seg.text) {
      const singleByte = seg.link.kind === "orig" ? !seg.link.font.twoByte : !seg.link.face;
      const w = seg.link.kind === "orig" ? seg.link.font.width(seg.link.font.codeFor(ch)!) : seg.link.font.widthOfTextAtSize(ch, 1);
      tx += (w * style.tfs + style.tc + (singleByte && ch === " " ? style.tw : 0)) * style.th;
    }
  }
  const m = mul(style.tm, style.ctm);
  return tx * Math.hypot(m[0], m[1]);
}

async function nameFor(ctx: ReplaceContext, link: Link | FontInfo): Promise<string> {
  const key = "kind" in link ? (link.kind === "orig" ? link.font.id : link.key) : link.id;
  if (!ctx.names.has(key)) {
    const ref = "kind" in link
      ? (link.kind === "orig" ? link.font.ref ?? ctx.doc.context.register(link.font.dict) : link.font.ref)
      : link.ref ?? ctx.doc.context.register(link.dict);
    ctx.names.set(key, ctx.page.node.newFontDictionary("OmniEdit", ref));
  }
  return serialize({ t: "name", v: ctx.names.get(key)!.decodeText() });
}

const cms = (...ms: Matrix[]) => ms.filter((m) => !isIdentity(m)).map((m) => `${m.map(fmt).join(" ")} cm`);
const state = (g: Glyph, fill: Fill) => `${fmt(g.tc)} Tc ${fmt(g.tw)} Tw ${fmt(g.th * 100)} Tz ${fmt(g.ts)} Ts ${g.tr} Tr ${fillOp(fill)}`;

/** Re-emits original glyphs, each in its own font and place, moved by `shift` then `T`. */
async function reemit(ctx: ReplaceContext, glyphs: Glyph[], shift: Matrix, T: Matrix, fill: Fill | null, out: string[]) {
  let i = 0;
  while (i < glyphs.length) {
    const g = glyphs[i];
    const same = (h: Glyph) => h.font === g.font && h.tfs === g.tfs && h.tc === g.tc && h.tw === g.tw && h.th === g.th
      && h.ts === g.ts && h.tr === g.tr && h.fill === g.fill && h.ctm.every((v, k) => v === g.ctm[k]);
    let j = i;
    while (j < glyphs.length && same(glyphs[j])) j++;
    out.push("q", ...cms(T, shift, g.ctm), "BT", `${await nameFor(ctx, g.font)} ${fmt(g.tfs)} Tf`, state(g, fill ?? g.fill));
    for (const h of glyphs.slice(i, j)) out.push(`${h.tm.map(fmt).join(" ")} Tm <${hexOf(h.code, h.codeBytes)}> Tj`);
    out.push("ET", "Q");
    i = j;
  }
}

/** Where every character of the original line sits along its baseline. */
function items(text: string, map: number[], glyphs: Glyph[], origin: [number, number], dir: [number, number]) {
  const along = (g: Glyph) => dot([g.origin[0] - origin[0], g.origin[1] - origin[1]], dir);
  const perChar: { glyph: Glyph | null; start: number; end: number }[] = [];
  const byGlyph = new Map<number, (typeof perChar)[number]>();
  for (let i = 0; i < text.length; i++) {
    const gi = map[i] ?? -1;
    if (gi >= 0 && glyphs[gi]) {
      if (!byGlyph.has(gi)) {
        const g = glyphs[gi];
        byGlyph.set(gi, { glyph: g, start: along(g), end: along(g) + g.advance });
      }
      perChar.push(byGlyph.get(gi)!);
    } else {
      perChar.push({ glyph: null, start: NaN, end: NaN });
    }
  }
  // Gaps (spaces implied by positioning) run from the glyph before to the one after.
  perChar.forEach((item, i) => {
    if (item.glyph) return;
    const before = perChar.slice(0, i).reverse().find((x) => x.glyph);
    const after = perChar.slice(i + 1).find((x) => x.glyph);
    item.start = before ? before.end : after ? after.start : 0;
    item.end = after ? after.start : item.start;
  });
  return perChar;
}

const unique = <T,>(xs: T[]) => [...new Set(xs)];

export interface LinePlan {
  /** Original glyphs to cut out of the content. */
  remove: Glyph[];
  /** The line's last glyph in drawing order: the new text is spliced in after it. */
  anchor: Glyph;
  /** Content-stream operators for the new line, in default user space. */
  render: () => Promise<string>;
}

/** Plans one "edit" annotation against the line's glyphs as they are now. */
export async function planLineEdit(ctx: ReplaceContext, ann: PdfAnnotation, glyphs: Glyph[]): Promise<LinePlan | null> {
  const src = ann.source;
  if (!src || !glyphs.length) return null;
  const space = pageSpace(ctx.page);
  const first = glyphs[0];
  const origin = first.origin;
  const dir = first.dir;
  const next = (ann.text ?? "").replace(/\n/g, " ");

  // Size and moves: one transform for the whole line, about its start.
  const k = (ann.size ?? src.size) / (src.size || 1);
  const base = space.toUser(0, 0);
  const moved = space.toUser(ann.x - src.x, ann.y - src.y);
  const T = mul(mul(translate(-origin[0], -origin[1]), [k, 0, 0, k, 0, 0]), translate(origin[0] + moved.x - base.x, origin[1] + moved.y - base.y));
  const recolor = (ann.color ?? src.color).toLowerCase() !== src.color.toLowerCase();
  const fill = recolor ? hexFill(ann.color!) : null;
  const restyle = ann.font && ann.font !== "match";

  const request = (font: FontInfo): FaceRequest => ({ name: font.name, family: font.family, bold: font.bold, italic: font.italic });

  if (restyle || !src.map || src.map.length !== src.text.length) {
    // A new family (or an old edit without a character map): set the whole line again.
    const family = (restyle ? ann.font : first.font.family) as FontFamily;
    const req: FaceRequest = restyle
      ? { name: { sans: "Arimo", serif: "Tinos", mono: "Cousine" }[family], family, bold: !!ann.bold, italic: !!ann.italic }
      : request(first.font);
    const segs = segment(next, await chainFor(ctx, req, next, restyle ? undefined : first.font));
    return {
      remove: glyphs,
      anchor: glyphs[glyphs.length - 1],
      render: async () => {
        if (!next) return "";
        const out = ["q", ...cms(T, first.ctm), "BT", state(first, fill ?? first.fill), `${first.tm.map(fmt).join(" ")} Tm`];
        for (const seg of segs) out.push(`${await nameFor(ctx, seg.link)} ${fmt(first.tfs)} Tf <${seg.hex}> Tj`);
        out.push("ET", "Q");
        return out.join("\n");
      },
    };
  }

  // Common prefix and suffix, widened to whole glyphs (a ligature is one glyph for two letters).
  const old = src.text;
  const map = src.map;
  let p = 0;
  while (p < old.length && p < next.length && old[p] === next[p]) p++;
  let s = 0;
  while (s < old.length - p && s < next.length - p && old[old.length - 1 - s] === next[next.length - 1 - s]) s++;
  while (p > 0 && p < old.length && map[p] >= 0 && map[p] === map[p - 1]) p--;
  while (s > 0 && old.length - s > p && map[old.length - s] >= 0 && map[old.length - s] === map[old.length - s - 1]) s--;
  const b = old.length - s;
  const inserted = next.slice(p, next.length - s);

  const line = items(old, map, glyphs, origin, dir);
  const prefix = unique(line.slice(0, p));
  const middle = unique(line.slice(p, b));
  const suffix = unique(line.slice(b));
  const real = (xs: typeof line) => xs.map((x) => x.glyph).filter((g): g is Glyph => !!g);
  const style = real(prefix).at(-1) ?? real(middle)[0] ?? real(suffix)[0] ?? first;

  const segs = inserted ? segment(inserted, await chainFor(ctx, request(style.font), inserted, style.font)) : [];
  const anchor = middle.length ? middle[0].start : prefix.length ? prefix[prefix.length - 1].end : suffix[0]?.start ?? 0;
  const removed = middle.length ? middle[middle.length - 1].end - middle[0].start : 0;
  const delta = (segs.length ? advanceOf(segs, style) : 0) - removed;

  const moveAll = !isIdentity(T) || recolor;
  const shiftSuffix = moveAll || Math.abs(delta) > 0.01;
  const remove = [...real(middle), ...(moveAll ? real(prefix) : []), ...(shiftSuffix ? real(suffix) : [])];
  const at: [number, number] = [origin[0] + dir[0] * anchor, origin[1] + dir[1] * anchor];
  const shift = translate(dir[0] * delta, dir[1] * delta);

  // Splice in after the last original glyph that comes before what we draw,
  // so the line reads in order (a suffix left in place must stay after it).
  let anchorGlyph = shiftSuffix ? glyphs[glyphs.length - 1] : real(middle).at(-1) ?? real(prefix).at(-1) ?? glyphs[glyphs.length - 1];
  // Kept glyphs drawn by the same operator after the anchor ("2026." in one
  // Tj) would read before the new text: draw them again, unmoved, after it.
  const tail = shiftSuffix ? [] : real(suffix).filter((g) => g.seq === anchorGlyph.seq && g.index > anchorGlyph.index);
  if (tail.length) {
    remove.push(...tail);
    anchorGlyph = tail[tail.length - 1];
  }
  return {
    remove,
    anchor: anchorGlyph,
    render: async () => {
      const out: string[] = [];
      if (moveAll) await reemit(ctx, real(prefix), translate(0, 0), T, fill, out);
      if (segs.length) {
        out.push("q", ...cms(T, translate(at[0] - style.origin[0], at[1] - style.origin[1]), style.ctm), "BT", state(style, fill ?? style.fill), `${style.tm.map(fmt).join(" ")} Tm`);
        for (const seg of segs) out.push(`${await nameFor(ctx, seg.link)} ${fmt(style.tfs)} Tf <${seg.hex}> Tj`);
        out.push("ET", "Q");
      }
      if (shiftSuffix) await reemit(ctx, real(suffix), shift, T, fill, out);
      else if (tail.length) await reemit(ctx, tail, translate(0, 0), T, fill, out);
      return out.join("\n");
    },
  };
}

/** Draws content on top of the page (for text that could not be spliced in place). */
export function appendContent(ctx: ReplaceContext, text: string) {
  ctx.page.node.normalize();
  ctx.page.node.addContentStream(ctx.doc.context.register(ctx.doc.context.flateStream(text)));
}
