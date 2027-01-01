"use client";

import { useRef } from "react";

export interface CropArea { x: number; y: number; width: number; height: number }
type Size = { width: number; height: number };

const HANDLES = [
  { id: "nw", className: "-left-2 -top-2 cursor-nwse-resize" },
  { id: "ne", className: "-right-2 -top-2 cursor-nesw-resize" },
  { id: "sw", className: "-left-2 -bottom-2 cursor-nesw-resize" },
  { id: "se", className: "-right-2 -bottom-2 cursor-nwse-resize" },
  { id: "n", className: "left-1/2 -ml-2 -top-2 cursor-ns-resize" },
  { id: "s", className: "left-1/2 -ml-2 -bottom-2 cursor-ns-resize" },
  { id: "w", className: "top-1/2 -mt-2 -left-2 cursor-ew-resize" },
  { id: "e", className: "top-1/2 -mt-2 -right-2 cursor-ew-resize" },
];

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function toWholePixels(area: CropArea, image: Size): CropArea {
  const x = clamp(Math.round(area.x), 0, image.width - 1);
  const y = clamp(Math.round(area.y), 0, image.height - 1);
  return {
    x, y,
    width: clamp(Math.round(area.width), 1, image.width - x),
    height: clamp(Math.round(area.height), 1, image.height - y),
  };
}

/** The largest centred area with the given proportions. */
export function centredCrop(image: Size, aspect: number): CropArea {
  const width = Math.min(image.width, image.height * aspect);
  const height = width / aspect;
  return toWholePixels({ x: (image.width - width) / 2, y: (image.height - height) / 2, width, height }, image);
}

/** Moves or resizes a crop area by a distance in image pixels, keeping it inside the picture. */
function dragged(start: CropArea, handle: string, dx: number, dy: number, image: Size, aspect?: number): CropArea {
  if (handle === "move") {
    return { ...start, x: clamp(start.x + dx, 0, image.width - start.width), y: clamp(start.y + dy, 0, image.height - start.height) };
  }
  const least = Math.min(8, image.width, image.height);
  let left = start.x;
  let top = start.y;
  let right = start.x + start.width;
  let bottom = start.y + start.height;
  if (handle.includes("w")) left = clamp(left + dx, 0, right - least);
  if (handle.includes("e")) right = clamp(right + dx, left + least, image.width);
  if (handle.includes("n")) top = clamp(top + dy, 0, bottom - least);
  if (handle.includes("s")) bottom = clamp(bottom + dy, top + least, image.height);
  if (!aspect) return { x: left, y: top, width: right - left, height: bottom - top };

  // Fixed shape: the opposite corner stays put and the picture's edge is the limit.
  const west = handle.includes("w");
  const north = handle.includes("n");
  const roomX = west ? right : image.width - left;
  const roomY = north ? bottom : image.height - top;
  const width = Math.min(Math.max(right - left, (bottom - top) * aspect), roomX, roomY * aspect);
  const height = width / aspect;
  return { x: west ? right - width : left, y: north ? bottom - height : top, width, height };
}

/** The picture with a crop frame that can be moved and resized from any edge. */
export function CropBox({ url, image, crop, aspect, onChange }: {
  url: string; image: Size; crop?: CropArea; aspect?: number; onChange: (crop: CropArea) => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ handle: string; x: number; y: number; start: CropArea; scale: number } | null>(null);
  const area = crop ?? { x: 0, y: 0, ...image };

  const begin = (handle: string) => (e: React.PointerEvent) => {
    if (!frame.current) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { handle, x: e.clientX, y: e.clientY, start: area, scale: image.width / frame.current.getBoundingClientRect().width };
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    e.stopPropagation();
    onChange(toWholePixels(dragged(d.start, d.handle, (e.clientX - d.x) * d.scale, (e.clientY - d.y) * d.scale, image, aspect), image));
  };
  const end = () => { drag.current = null; };
  const events = (handle: string) => ({ onPointerDown: begin(handle), onPointerMove: move, onPointerUp: end, onPointerCancel: end });
  const percent = (value: number, total: number) => `${(value / total) * 100}%`;

  return (
    <div ref={frame} className="relative select-none">
      <img src={url} alt="Picture being cropped" draggable={false} className="block max-w-full max-h-[55vh]" />
      <div className="absolute inset-0 overflow-hidden pointer-events-none">
        <div
          className="absolute shadow-[0_0_0_9999px_rgba(0,0,0,0.6)]"
          style={{ left: percent(area.x, image.width), top: percent(area.y, image.height), width: percent(area.width, image.width), height: percent(area.height, image.height) }}
        />
      </div>
      <div
        data-omni="crop-frame"
        {...events("move")}
        className="absolute border-2 border-white cursor-move touch-none"
        style={{ left: percent(area.x, image.width), top: percent(area.y, image.height), width: percent(area.width, image.width), height: percent(area.height, image.height) }}
      >
        {HANDLES.filter((h) => !aspect || h.id.length === 2).map((h) => (
          <div
            key={h.id} data-crop-handle={h.id} {...events(h.id)}
            className={`absolute w-4 h-4 rounded-full bg-white border-2 border-[#e11d48] touch-none ${h.className}`}
          />
        ))}
      </div>
    </div>
  );
}
