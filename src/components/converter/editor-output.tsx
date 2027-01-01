"use client";

import { useEffect, useState } from "react";
import { Check, Ruler, Sparkles, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { PRESETS, type Category, type EditOptions, type Preset } from "@/lib/formats";
import { planVideo, usesBestQuality, wantsBestQuality, type MediaProbe, type VideoPlan } from "@/lib/video-plan";
import { codecFor, type Codec } from "@/lib/conversion/encode-types";
import { encodeSeconds, knownSpeed, measureSpeed } from "@/lib/encode-speed";
import { EditorSection, HINT_CLASS, Slider, Toggle } from "./editor-parts";

type Patch = (next: Partial<EditOptions>) => void;

/** One-click recipes. The active one is marked, and clicking it again turns it off. */
export function PresetSection({ category, active, onToggle }: { category: Category; active?: Preset; onToggle: (preset: Preset) => void }) {
  const presets = PRESETS.filter((p) => p.categories.includes(category));
  if (presets.length === 0) return null;
  return (
    <EditorSection title="Presets" icon={<Sparkles className="w-4 h-4" />}>
      <div className="grid grid-cols-2 gap-2" role="group" aria-label="Presets">
        {presets.map((preset) => {
          const selected = preset.id === active?.id;
          return (
            <button
              key={preset.id}
              data-preset={preset.id}
              aria-pressed={selected}
              onClick={() => onToggle(preset)}
              title={selected ? "Click to remove this preset" : preset.hint}
              className={cn(
                "relative px-3 py-3 min-w-0 rounded-xl border transition-all text-left outline-none focus-visible:ring-2 focus-visible:ring-white/60",
                selected
                  ? "bg-[#e11d48] border-[#e11d48] shadow-lg shadow-[#e11d48]/20"
                  : "bg-black/40 border-white/10 hover:bg-white/10 hover:border-white/20"
              )}
            >
              <p className={cn("text-[10px] font-black uppercase tracking-wide text-white truncate", selected && "pr-5")}>{preset.label}</p>
              <p className={cn("text-[9px] font-bold tracking-tight mt-1 truncate", selected ? "text-white/80" : "text-neutral-500")}>{preset.hint}</p>
              {selected && <Check aria-hidden className="absolute top-2.5 right-2.5 w-4 h-4 text-white" strokeWidth={3} />}
            </button>
          );
        })}
      </div>
    </EditorSection>
  );
}

/** Reads the source once per file, so the estimate describes the real clip. */
export function useMediaProbe(file: File, enabled: boolean): MediaProbe | null {
  const [probe, setProbe] = useState<MediaProbe | null>(null);
  useEffect(() => {
    let stale = false;
    setProbe(null);
    if (enabled) {
      import("@/lib/conversion/fast-media")
        .then(({ probeMedia }) => probeMedia(file))
        .then((result) => { if (!stale) setProbe(result); })
        .catch(() => { /* no estimate, conversion is unaffected */ });
    }
    return () => { stale = true; };
  }, [file, enabled]);
  return probe;
}

function formatBytes(bytes: number) {
  const mb = bytes / (1024 * 1024);
  return mb >= 0.1 ? `${mb.toFixed(mb >= 100 ? 0 : 1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** This computer's encoding speed, measured the first time it is needed. */
function useEncodeSpeed(codec: Codec, enabled: boolean) {
  const [speed, setSpeed] = useState<number>();
  useEffect(() => {
    if (!enabled) return;
    let stale = false;
    setSpeed(knownSpeed(codec));
    measureSpeed(codec).then((value) => { if (!stale) setSpeed(value); }).catch(() => { /* no estimate, conversion is unaffected */ });
    return () => { stale = true; };
  }, [codec, enabled]);
  return speed;
}

function formatWait(seconds: number) {
  if (seconds < 55) return `about ${Math.max(5, Math.ceil(seconds / 5) * 5)} seconds`;
  const minutes = Math.round(seconds / 30) / 2;
  return minutes <= 1 ? "about a minute" : `about ${minutes < 5 ? minutes : Math.round(minutes)} minutes`;
}

/** Size limit plus the higher quality encoder. */
export function OutputSizeSection({ options, patch, targetFormat, plan }: {
  options: EditOptions; patch: Patch; targetFormat: string; plan: VideoPlan | null;
}) {
  const canImprove = usesBestQuality({ ...options, bestQuality: true }, targetFormat);
  const enabled = canImprove && wantsBestQuality(options);
  const codec = codecFor(targetFormat);
  const speed = useEncodeSpeed(codec, enabled && plan?.mode === "encode");
  const wait = !enabled || !plan ? "" : speed ? ` Takes ${formatWait(encodeSeconds(codec, plan, speed))} on this computer.` : " Measuring how fast this computer is...";
  return (
    <EditorSection title="Output Size" icon={<Ruler className="w-4 h-4" />}>
      <div className="space-y-5">
        <Slider
          label="Maximum size" min={0} max={100}
          value={options.targetSizeMB ?? 0}
          format={(value) => (value ? `${value} MB` : "Off")}
          // A size limit and a compression level would fight over the bitrate.
          onChange={(value) => patch(value ? { targetSizeMB: value, videoBitrate: undefined, compression: undefined } : { targetSizeMB: undefined })}
        />
        <p className={HINT_CLASS}>
          {options.fixedResolution ? "Stays at up to 1080p and uses the whole size for quality." : "Resolution and bitrate are picked to look their best under this size."}
        </p>
        {canImprove && (
          <div className="space-y-2">
            <Toggle label="Best quality" checked={wantsBestQuality(options)} onChange={(on) => patch({ bestQuality: on === !!options.targetSizeMB ? undefined : on })} />
            <p className={HINT_CLASS} data-omni="best-quality-hint">
              {plan?.mode === "copy"
                ? "Not needed: this video already fits."
                : `A cleaner picture at the same size.${wait}`}
            </p>
          </div>
        )}
      </div>
    </EditorSection>
  );
}

/** What the current settings will produce, kept in view above the Save button. */
export function EditorFooter({ options, targetFormat, probe, preset, onClose, onSave }: {
  options: EditOptions; targetFormat: string; probe: MediaProbe | null; preset?: Preset;
  onClose: () => void; onSave: () => void;
}) {
  const plan = probe ? planVideo(probe, options, targetFormat) : null;
  return (
    <div className="sticky bottom-0 z-10 border-t border-white/10 bg-[#1a1d23] px-6 py-4 md:px-8 space-y-3">
      {(plan || preset) && (
        <div data-omni="output-summary" aria-live="polite" className="space-y-1">
          <div className="flex items-baseline justify-between gap-3">
            <p className="text-xs font-bold text-white truncate">{preset?.label ?? "Output"}</p>
            {plan && probe && (
              <p className="text-xs font-mono font-bold text-white shrink-0">
                <span className="text-neutral-500">{formatBytes(probe.size)} to </span>
                {plan.mode === "copy" ? formatBytes(plan.estimatedBytes) : `~${formatBytes(plan.estimatedBytes)}`}
              </p>
            )}
          </div>
          <p className="text-[10px] font-medium text-neutral-400">
            {!plan
              ? `Saves as ${targetFormat.toUpperCase()}`
              : plan.mode === "copy"
                ? "Already fits, so the video is kept at full quality."
                : `${targetFormat.toUpperCase()}, ${plan.options.sizeTrial ? "sharpest resolution for this video" : `${plan.width}x${plan.height}`}, ${Math.round(plan.fps)} fps, ${(plan.videoBitrate / 1_000_000).toFixed(plan.videoBitrate < 1_000_000 ? 2 : 1)} Mbps`}
          </p>
          {plan && (!plan.fits || plan.tight) && (
            <p data-omni="quality-warning" className="text-[10px] font-bold text-amber-400">
              {plan.fits ? "Expect visible quality loss at this size. A shorter clip will look better." : "Too long to fit this size. Trim it or raise the limit."}
            </p>
          )}
        </div>
      )}
      <div className="flex gap-3">
        <button onClick={onClose} className="flex-1 py-3.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-2xl text-[10px] font-black uppercase tracking-widest transition-colors flex items-center justify-center gap-2">
          Discard <X className="w-4 h-4" />
        </button>
        <button onClick={onSave} className="flex-[1.5] py-3.5 bg-[#e11d48] hover:bg-[#be123c] rounded-2xl text-[10px] font-black uppercase tracking-widest transition-all shadow-xl shadow-[#e11d48]/20 flex items-center justify-center gap-2">
          Save <Check className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}
