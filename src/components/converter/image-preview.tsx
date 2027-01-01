"use client";

import { useEffect, useRef, useState } from "react";
import type { EditOptions } from "@/lib/formats";
import { cssFilterFor, quarterTurns, removeColor } from "@/lib/conversion/native";

export interface ImageSource {
  url: string | null;
  element: HTMLImageElement | null;
  width: number;
  height: number;
  failed: boolean;
}

const EMPTY: ImageSource = { url: null, element: null, width: 0, height: 0, failed: false };

function load(url: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

/** Opens a picture for editing; formats the browser cannot show (TIFF) are decoded first. */
export function useImageSource(file: File, enabled: boolean, decode?: (file: File) => Promise<Blob>): ImageSource {
  const [source, setSource] = useState<ImageSource>(EMPTY);
  const decoder = useRef(decode);
  decoder.current = decode;

  useEffect(() => {
    if (!enabled) return;
    let stale = false;
    const urls: string[] = [];
    const open = async (blob: Blob) => {
      const url = URL.createObjectURL(blob);
      urls.push(url);
      const element = await load(url);
      // An SVG without its own size is converted at 1024 px, so it is edited at that size too.
      if (!stale) setSource({ url, element, width: element.naturalWidth || 1024, height: element.naturalHeight || 1024, failed: false });
    };
    setSource(EMPTY);
    open(file)
      .catch(async () => {
        if (!decoder.current) throw new Error("No decoder");
        await open(await decoder.current(file));
      })
      .catch(() => { if (!stale) setSource({ ...EMPTY, failed: true }); });
    return () => {
      stale = true;
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [file, enabled]);

  return source;
}

const CHECKERBOARD = {
  backgroundImage: "repeating-conic-gradient(#3a3f47 0% 25%, #2a2e35 0% 50%)",
  backgroundSize: "20px 20px",
};
const PREVIEW_EDGE = 1000;
const PICTURE_CLASS = "block max-w-full max-h-[55vh]";

/** The edited picture as it will be saved. */
export function ImagePreview({ source, options, onPick }: {
  source: ImageSource; options: EditOptions;
  /** When set, a click on the picture reports the colour under the pointer. */
  onPick?: (hex: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [shownWidth, setShownWidth] = useState(0);
  const { element, width, height } = source;
  const keyed = !!options.transparencyColor && !onPick;

  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(([entry]) => setShownWidth(entry.contentRect.width));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const ctx = canvas.current?.getContext("2d", { willReadFrequently: true });
    if (!keyed || !element || !ctx) return;
    const factor = Math.min(1, PREVIEW_EDGE / Math.max(width, height));
    ctx.canvas.width = Math.max(1, Math.round(width * factor));
    ctx.canvas.height = Math.max(1, Math.round(height * factor));
    ctx.drawImage(element, 0, 0, ctx.canvas.width, ctx.canvas.height);
    removeColor(ctx, options);
    // Only the colour settings change what is drawn here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyed, element, width, height, options.transparencyColor, options.transparencySimilarity, options.transparencyBlend]);

  const pick = (e: React.MouseEvent<HTMLElement>) => {
    if (!onPick || !element) return;
    // offsetX/Y ignore the preview's own rotation and mirroring.
    const { offsetX, offsetY } = e.nativeEvent;
    const target = e.currentTarget;
    const pixel = document.createElement("canvas");
    pixel.width = pixel.height = 1;
    const ctx = pixel.getContext("2d");
    if (!ctx) return;
    const x = Math.min(width - 1, Math.max(0, Math.floor((offsetX / target.clientWidth) * width)));
    const y = Math.min(height - 1, Math.max(0, Math.floor((offsetY / target.clientHeight) * height)));
    ctx.drawImage(element, -x, -y, width, height);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    onPick(`#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`);
  };

  // A CSS rotation does not change the layout box, so a picture turned on its
  // side is shrunk until its long edge fits where the short edge was.
  const turns = quarterTurns(options);
  const fit = turns % 2 === 1 ? Math.min(width / height, height / width) : 1;
  // Blur is measured in the picture's own pixels, not the preview's.
  const blur = options.blur && shownWidth ? (options.blur * shownWidth) / width : options.blur;
  const crop = options.crop;

  return (
    <div
      ref={box}
      className="relative overflow-hidden"
      style={{ ...CHECKERBOARD, transform: `scale(${(options.flipH ? -1 : 1) * fit}, ${(options.flipV ? -1 : 1) * fit}) rotate(${turns * 90}deg)` }}
    >
      {keyed
        ? <canvas ref={canvas} data-omni="keyed-preview" className={PICTURE_CLASS} style={{ filter: cssFilterFor({ ...options, blur }) }} />
        : <img
            src={source.url ?? undefined} alt="Preview" onClick={onPick ? pick : undefined}
            className={`${PICTURE_CLASS} ${onPick ? "cursor-crosshair" : ""}`}
            style={{ filter: onPick ? undefined : cssFilterFor({ ...options, blur }) }}
          />}
      {crop && (
        <div
          className="absolute border-2 border-white/80 pointer-events-none shadow-[0_0_0_9999px_rgba(0,0,0,0.7)]"
          style={{
            left: `${(crop.x / width) * 100}%`, top: `${(crop.y / height) * 100}%`,
            width: `${(crop.width / width) * 100}%`, height: `${(crop.height / height) * 100}%`,
          }}
        />
      )}
    </div>
  );
}
