"use client";

import { useRef } from "react";
import {
  Scissors, Gauge, Info, Subtitles,
} from "lucide-react";
import { cn, formatTime, getExtension } from "@/lib/utils";
import { ALPHA_TARGETS, parseSubtitles, getFileCategory, type EditOptions, type Preset } from "@/lib/formats";
import { planVideo, type MediaProbe } from "@/lib/video-plan";
import { findActivePreset } from "@/lib/presets";
import { hasCompression } from "@/lib/compression";
import { canKeepExif } from "@/lib/conversion/exif";
import type { EditorType } from "./media-editors";
import { EditorFooter, OutputSizeSection, PresetSection } from "./editor-output";
import { EditorSection, HINT_CLASS, TimeField, Toggle } from "./editor-parts";
import { CropSection, RemoveColorSection, SizeSection, type Size } from "./editor-image-sections";
import { AdjustSection, AudioFxSection, CompressionSection, PackLevelSection } from "./editor-adjustments";

interface EditorControlsProps {
  type: EditorType;
  fileName: string;
  targetFormat: string;
  options: EditOptions;
  setOptions: React.Dispatch<React.SetStateAction<EditOptions>>;
  currentTime: number;
  duration: number;
  isCropping: boolean;
  setIsCropping: (cropping: boolean) => void;
  cropShape: string;
  setCropShape: (shape: string) => void;
  isPicking: boolean;
  setIsPicking: (picking: boolean) => void;
  /** Size of the picture being edited; 0 until it has loaded. */
  natural: Size;
  onSeek: (seconds: number) => void;
  probe: MediaProbe | null;
  onTogglePreset: (preset: Preset) => void;
  onClose: () => void;
  onSave: () => void;
}

const SPEEDS = [0.5, 1, 1.5, 2];

/** Right-hand control rail of the media editor: one panel per editor mode. */
export function EditorControls({
  type, fileName, targetFormat, options, setOptions, currentTime, duration,
  isCropping, setIsCropping, cropShape, setCropShape, isPicking, setIsPicking, natural, onSeek, probe, onTogglePreset, onClose, onSave,
}: EditorControlsProps) {
  const subtitleInput = useRef<HTMLInputElement>(null);
  const category = getFileCategory(fileName);
  const activePreset = findActivePreset(options, targetFormat);
  const plan = probe ? planVideo(probe, options, targetFormat) : null;
  const isVisual = type === "image" || type === "video" || type === "video-to-image";
  const isGif = targetFormat.toUpperCase() === "GIF";

  const automaticSize = options.maxShortSide
    ? `Up to ${options.maxShortSide}p`
    : options.targetSizeMB ? "Automatic (best for the size)" : "Original";

  // Merged into the latest state, so two changes in the same tick both land.
  const patch = (next: Partial<EditOptions>) => setOptions((prev) => ({ ...prev, ...next }));

  const loadSubtitles = async (file: File) => {
    const cues = parseSubtitles(await file.text());
    if (cues.length === 0) return;
    patch({ subtitles: cues, subtitleName: file.name });
  };

  return (
    <div className="w-full md:w-[400px] md:shrink-0 md:overflow-y-auto border-t md:border-t-0 md:border-l border-white/5 bg-[#1a1d23]">
     <div className="p-6 md:p-8 space-y-10">
      {type !== "video-to-image" && <PresetSection category={category} active={activePreset} onToggle={onTogglePreset} />}

      {type === 'archive' ? (
        <PackLevelSection options={options} patch={patch} targetFormat={targetFormat} />
      ) : (!targetFormat || hasCompression(targetFormat)) && (
        <CompressionSection options={options} patch={patch} fileName={fileName} targetFormat={targetFormat} />
      )}

      {(type === 'image' || type === 'video') && <AdjustSection options={options} patch={patch} />}

      {type === 'image' && (
        <>
          <CropSection
            options={options} patch={patch} natural={natural} shape={cropShape} setShape={setCropShape}
            isCropping={isCropping} setIsCropping={(on) => { setIsPicking(false); setIsCropping(on); }}
          />
          {(!targetFormat || ALPHA_TARGETS.includes(targetFormat.toUpperCase())) && (
            <RemoveColorSection
              options={options} patch={patch} isPicking={isPicking}
              setIsPicking={(on) => { setIsCropping(false); setIsPicking(on); }}
            />
          )}
        </>
      )}

      {isVisual && (
        <SizeSection
          options={options} patch={patch} targetFormat={targetFormat} natural={natural} automaticSize={automaticSize}
          isPicture={type !== 'video' || isGif}
        />
      )}

      {type === 'image' && canKeepExif(getExtension(fileName), targetFormat) && (
        <EditorSection title="Photo details" icon={<Info className="w-4 h-4" />}>
          <div className="space-y-3">
            <Toggle label="Keep camera, date and location" checked={!!options.preserveMetadata} onChange={(on) => patch({ preserveMetadata: on || undefined })} />
            <p className={HINT_CLASS}>{options.preserveMetadata ? "Anyone you send the picture to can read these details." : "These details are removed from the saved picture."}</p>
          </div>
        </EditorSection>
      )}

      {(type === 'video' || type === 'video-to-image' || type === 'audio') && (
        <EditorSection title={type === 'video-to-image' ? "Frame to save" : "Trim"} icon={<Scissors className="w-4 h-4" />}>
           {type === 'video-to-image' ? (
              <div className="space-y-3">
                 <TimeField label="Time" value={currentTime} onChange={onSeek} />
                 <p className={HINT_CLASS}>The frame shown in the preview is the one that gets saved. Move the slider below it to choose another.</p>
              </div>
           ) : (
              <div className="space-y-6">
                 <div className="grid grid-cols-2 gap-3">
                    <TimeField label="Start" value={options.trimStart || 0} onChange={(trimStart) => patch({ trimStart })} />
                    <TimeField label="End" value={options.trimEnd || duration} onChange={(trimEnd) => patch({ trimEnd })} />
                 </div>
                 <div className="p-4 bg-white/5 rounded-2xl border border-white/5 flex items-center justify-between gap-3">
                    <p className="text-[10px] font-bold text-neutral-500 uppercase">Duration</p>
                    <p className="text-sm font-black font-mono text-[#e11d48]">
                       {formatTime(Math.max(0, (options.trimEnd || duration) - (options.trimStart || 0)), 2)}
                    </p>
                 </div>
              </div>
           )}
        </EditorSection>
      )}

      {type === 'video' && (
        <>
          <EditorSection title="Motion" icon={<Gauge className="w-4 h-4" />}>
            <div className="space-y-6">
              <div className="space-y-2">
                <label className="text-[10px] font-black uppercase tracking-widest text-neutral-500">Frame Rate</label>
                <select
                  className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 text-xs font-bold outline-none focus:border-[#e11d48] transition-colors"
                  value={options.fps || ""}
                  onChange={(e) => patch({ fps: e.target.value ? Number(e.target.value) : undefined })}
                >
                  <option value="">Original</option>
                  <option value="60">60 fps</option>
                  <option value="30">30 fps</option>
                  <option value="24">24 fps</option>
                  <option value="15">15 fps</option>
                  <option value="10">10 fps</option>
                </select>
              </div>
              <div className="space-y-2">
                <label className="text-[10px] font-black uppercase tracking-widest text-neutral-500">Playback Speed</label>
                <div className="grid grid-cols-4 gap-2">
                  {SPEEDS.map((speed) => (
                    <button
                      key={speed}
                      aria-pressed={(options.speed ?? 1) === speed}
                      onClick={() => patch({ speed: speed === 1 ? undefined : speed })}
                      className={cn(
                        "py-3 rounded-xl text-[10px] font-black uppercase tracking-widest border transition-all",
                        (options.speed ?? 1) === speed
                          ? "bg-[#e11d48] border-[#e11d48] text-white shadow-lg shadow-[#e11d48]/20"
                          : "bg-black/40 border-white/10 text-neutral-500 hover:border-white/20"
                      )}
                    >
                      {speed}x
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </EditorSection>

          {!isGif && <OutputSizeSection options={options} patch={patch} targetFormat={targetFormat} plan={plan} />}

          <EditorSection title="Subtitles" icon={<Subtitles className="w-4 h-4" />}>
            <div className="space-y-3">
              <input
                ref={subtitleInput}
                type="file"
                accept=".srt,.vtt,text/plain"
                className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) loadSubtitles(f); e.target.value = ""; }}
              />
              <button
                onClick={() => subtitleInput.current?.click()}
                className="w-full py-4 bg-white/5 border border-white/10 rounded-2xl text-[10px] font-black uppercase tracking-widest hover:bg-white/10 transition-colors flex items-center justify-center gap-2"
              >
                <Subtitles className="w-4 h-4" /> {options.subtitles?.length ? "Replace .srt / .vtt" : "Burn in .srt / .vtt"}
              </button>
              {options.subtitles?.length ? (
                <div className="p-3 bg-black/40 rounded-xl border border-white/5 flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-[10px] font-bold text-white truncate">{options.subtitleName}</p>
                    <p className="text-[8px] font-black uppercase tracking-widest text-neutral-500">{options.subtitles.length} cues</p>
                  </div>
                  <button
                    onClick={() => patch({ subtitles: undefined, subtitleName: undefined })}
                    className="text-[8px] font-black text-[#e11d48] uppercase hover:underline shrink-0"
                  >
                    Remove
                  </button>
                </div>
              ) : (
                <p className="text-[9px] text-neutral-500 font-medium italic">
                  Cues are drawn onto the frames during encoding.
                </p>
              )}
            </div>
          </EditorSection>
        </>
      )}

      {(type === 'audio' || (type === 'video' && !isGif)) && (
        <AudioFxSection options={options} patch={patch} isVideo={type === 'video'} />
      )}

     </div>
     <EditorFooter options={options} targetFormat={targetFormat} probe={probe} preset={activePreset} onClose={onClose} onSave={onSave} />
    </div>
  );
}
