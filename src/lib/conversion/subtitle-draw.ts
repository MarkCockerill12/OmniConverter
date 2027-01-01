import type { EditOptions } from "@/lib/formats";

type Cues = NonNullable<EditOptions["subtitles"]>;

/** Paints the cue showing at `time`, wrapped to the frame. FFmpeg.wasm carries no libass, so burn-in happens on a canvas. */
export function drawSubtitle(ctx: OffscreenCanvasRenderingContext2D, cues: Cues, time: number, width: number, height: number) {
  const cue = cues.find((c) => time >= c.start && time <= c.end);
  if (!cue) return;
  const fontSize = Math.max(14, Math.round(height * 0.055));
  ctx.font = `700 ${fontSize}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "bottom";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(2, fontSize * 0.18);
  ctx.strokeStyle = "rgba(0,0,0,0.85)";
  ctx.fillStyle = "#ffffff";

  // Wrap to ~90% of the frame width.
  const maxWidth = width * 0.9;
  const lines: string[] = [];
  for (const raw of cue.text.split("\n")) {
    let line = "";
    for (const word of raw.split(" ")) {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width > maxWidth && line) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    if (line) lines.push(line);
  }

  let y = height - Math.round(height * 0.06);
  for (const line of lines.reverse()) {
    ctx.strokeText(line, width / 2, y);
    ctx.fillText(line, width / 2, y);
    y -= fontSize * 1.2;
  }
}
