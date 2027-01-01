"use client";

import { useState } from "react";
import { Check, Crop as CropIcon, Droplets, Monitor, Pipette } from "lucide-react";
import type { EditOptions } from "@/lib/formats";
import { DEFAULT_BLEND, DEFAULT_SIMILARITY, outputSize } from "@/lib/conversion/native";
import { centredCrop } from "./crop-box";
import { Choice, EditorSection, FIELD_CLASS, GhostButton, HINT_CLASS, LABEL_CLASS, Slider } from "./editor-parts";

type Patch = (next: Partial<EditOptions>) => void;
export type Size = { width: number; height: number };

const LINK_CLASS = "text-[10px] font-black text-[#e11d48] uppercase hover:underline shrink-0";

export const CROP_SHAPES = [
  { id: "free", label: "Free", aspect: undefined },
  { id: "1:1", label: "1:1", aspect: 1 },
  { id: "4:3", label: "4:3", aspect: 4 / 3 },
  { id: "16:9", label: "16:9", aspect: 16 / 9 },
];

export function CropSection({ options, patch, natural, shape, setShape, isCropping, setIsCropping }: {
  options: EditOptions; patch: Patch; natural: Size;
  shape: string; setShape: (shape: string) => void;
  isCropping: boolean; setIsCropping: (cropping: boolean) => void;
}) {
  const crop = options.crop;
  const chooseShape = (id: string) => {
    setShape(id);
    const aspect = CROP_SHAPES.find((s) => s.id === id)?.aspect;
    if (aspect) patch({ crop: centredCrop(natural, aspect) });
  };
  return (
    <EditorSection title="Crop" icon={<CropIcon className="w-4 h-4" />}>
      <div className="space-y-3">
        {isCropping && <Choice columns={4} value={shape} options={CROP_SHAPES} onChange={chooseShape} />}
        <div className="grid">
          <GhostButton active={isCropping} disabled={!natural.width} onClick={() => setIsCropping(!isCropping)}>
            {isCropping ? <><Check className="w-4 h-4" /> Done cropping</> : <><CropIcon className="w-4 h-4" /> {crop ? "Change crop" : "Crop picture"}</>}
          </GhostButton>
        </div>
        {isCropping && <p className={HINT_CLASS}>Drag the frame to move it, or its handles to resize it.</p>}
        {crop && (
          <div className="flex items-center justify-between gap-3">
            <p className="text-[11px] font-mono font-bold text-white" data-omni="crop-size">{crop.width} x {crop.height} px</p>
            <button className={LINK_CLASS} onClick={() => { patch({ crop: undefined }); setShape("free"); }}>Remove crop</button>
          </div>
        )}
      </div>
    </EditorSection>
  );
}

export function RemoveColorSection({ options, patch, isPicking, setIsPicking }: {
  options: EditOptions; patch: Patch; isPicking: boolean; setIsPicking: (picking: boolean) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const color = options.transparencyColor;
  const percent = (value: number) => `${Math.round(value * 100)}%`;
  return (
    <EditorSection title="Remove a color" icon={<Droplets className="w-4 h-4" />}>
      <div className="space-y-4">
        <p className={HINT_CLASS}>Makes one color transparent, such as a plain background.</p>
        <div className="grid">
          <GhostButton active={isPicking} onClick={() => setIsPicking(!isPicking)}>
            <Pipette className="w-4 h-4" /> {isPicking ? "Click the color in the picture" : "Pick from picture"}
          </GhostButton>
        </div>
        <div className="flex items-center gap-3">
          <input
            type="color" aria-label="Color to remove"
            className="w-10 h-10 shrink-0 rounded-lg bg-transparent cursor-pointer"
            value={color || "#ffffff"}
            // Choosing the color already shown fires no change event, so opening the picker counts.
            onClick={() => { if (!color) patch({ transparencyColor: "#ffffff" }); }}
            onChange={(e) => patch({ transparencyColor: e.target.value })}
          />
          <input
            type="text" aria-label="Color code" placeholder="#FFFFFF" className={FIELD_CLASS}
            value={draft ?? color ?? ""}
            onChange={(e) => {
              setDraft(e.target.value);
              const hex = /^#?([0-9a-f]{6})$/i.exec(e.target.value.trim())?.[1];
              if (hex) patch({ transparencyColor: `#${hex.toLowerCase()}` });
              else if (!e.target.value.trim()) patch({ transparencyColor: undefined });
            }}
            onBlur={() => setDraft(null)}
          />
          {color && <button className={LINK_CLASS} onClick={() => patch({ transparencyColor: undefined })}>Clear</button>}
        </div>
        {color && (
          <>
            <Slider label="Match similar colors" min={0.01} max={1} step={0.01} format={percent} value={options.transparencySimilarity ?? DEFAULT_SIMILARITY} onChange={(transparencySimilarity) => patch({ transparencySimilarity })} />
            <Slider label="Soften edges" min={0} max={1} step={0.01} format={percent} value={options.transparencyBlend ?? DEFAULT_BLEND} onChange={(transparencyBlend) => patch({ transparencyBlend })} />
          </>
        )}
      </div>
    </EditorSection>
  );
}

const RESOLUTIONS = [
  ["3840x2160", "2160p (4K)"],
  ["1920x1080", "1080p (FHD)"],
  ["1280x720", "720p (HD)"],
  ["854x480", "480p (SD)"],
  ["1080x1080", "1080x1080 (Square)"],
  ["800x600", "800x600 (SVGA)"],
  ["640x480", "640x480 (VGA)"],
];

/** Output dimensions, by a fixed size or a percentage. */
export function SizeSection({ options, patch, targetFormat, isPicture, natural, automaticSize }: {
  options: EditOptions; patch: Patch; targetFormat: string;
  /** Pictures shrink to fit; video keeps the exact frame and adds bars. */
  isPicture: boolean; natural: Size; automaticSize: string;
}) {
  if (targetFormat.toUpperCase() === "ICO") {
    return (
      <EditorSection title="Size" icon={<Monitor className="w-4 h-4" />}>
        <p className={HINT_CLASS}>Icons are saved in every standard size, from 16 to 256 px. Pictures that are not square get clear margins.</p>
      </EditorSection>
    );
  }
  const size = isPicture && natural.width ? outputSize(natural, options) : null;
  const label = (value: string, text: string) => (isPicture ? `Fit within ${value.replace("x", " x ")}` : text);
  return (
    <EditorSection title="Size" icon={<Monitor className="w-4 h-4" />}>
      <div className="space-y-4">
        <select
          aria-label="Size" className={FIELD_CLASS} value={options.resolution || ""}
          onChange={(e) => patch({ resolution: e.target.value || undefined, scalePercent: undefined, maxShortSide: undefined })}
        >
          <option value="">{automaticSize}</option>
          {RESOLUTIONS.map(([value, text]) => <option key={value} value={value}>{label(value, text)}</option>)}
          {options.resolution && !RESOLUTIONS.some(([value]) => value === options.resolution) && (
            <option value={options.resolution}>{options.resolution.replace("x-2", " px wide")}</option>
          )}
        </select>
        {!options.resolution && (
          <Slider label="Scale" min={10} max={200} step={5} suffix="%" value={options.scalePercent ?? 100} onChange={(value) => patch({ scalePercent: value === 100 ? undefined : value })} />
        )}
        {size ? (
          <div className="flex items-center justify-between gap-3">
            <span className={LABEL_CLASS}>Saved size</span>
            <span className="text-[11px] font-mono font-bold text-white" data-omni="output-size">{size.width} x {size.height} px</span>
          </div>
        ) : options.resolution && !isPicture ? (
          <p className={HINT_CLASS}>The picture is never stretched; black bars fill any gap.</p>
        ) : null}
      </div>
    </EditorSection>
  );
}
