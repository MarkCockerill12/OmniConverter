"use client";

import { useState } from "react";
import {
  AlignHorizontalDistributeCenter, Box, Download, Focus, Grid3x3, Move3d, Proportions,
  Rotate3d, Scale3d, Settings, Sun, Undo2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { MODEL_TARGETS } from "@/lib/formats";
import type { DisplayMode } from "@/lib/3d-materials";
import type { GizmoMode, Projection } from "@/hooks/use-three-scene";

export const VIEWPORT_THEMES = [
  { name: "Light", color: "#d1d5db" },
  { name: "Dark Grey", color: "#1f2228" },
  { name: "Dark Blue", color: "#0f172a" },
  { name: "Black", color: "#000000" },
];
export type ViewportTheme = (typeof VIEWPORT_THEMES)[number];

const DISPLAY_MODES: { id: DisplayMode; label: string; title: string }[] = [
  { id: "shaded", label: "Shaded", title: "Show the model with its colors and textures" },
  { id: "wireframe", label: "Wire", title: "Show only the edges of the mesh" },
  { id: "normals", label: "Normals", title: "Color each surface by the direction it faces" },
  { id: "uv", label: "UV", title: "Show how textures are laid out on the model" },
];

const GIZMO_MODES: { id: GizmoMode; label: string; Icon: typeof Move3d }[] = [
  { id: "translate", label: "Move", Icon: Move3d },
  { id: "rotate", label: "Rotate", Icon: Rotate3d },
  { id: "scale", label: "Scale", Icon: Scale3d },
];

const TEXTURE_CAPS = [
  { value: 0, label: "Original" },
  { value: 2048, label: "2048" },
  { value: 1024, label: "1024" },
  { value: 512, label: "512" },
];

const FORMAT_NOTES: Record<string, string> = {
  GLB: "One file with textures and animations. Works in most 3D apps.",
  GLTF: "Like GLB, but as readable text and larger.",
  OBJ: "Shape only: no textures, colors or animations.",
  STL: "Shape only, for 3D printing.",
};

const GROUP = "flex items-center gap-1 flex-wrap bg-neutral-900/80 px-2 py-2 rounded-xl border border-white/10 w-fit";
const GROUP_LABEL = "text-[10px] text-neutral-400 font-bold uppercase tracking-wide px-1.5";
const SMALL_LABEL = "text-[10px] font-black uppercase tracking-widest text-neutral-500";

function ToolButton({ label, title, active, onClick, Icon }: {
  label: string; title: string; active?: boolean; onClick: () => void; Icon?: typeof Move3d;
}) {
  return (
    <button
      onClick={onClick} title={title} aria-pressed={active}
      className={cn(
        "px-2.5 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-wide transition-all flex items-center gap-1.5",
        active ? "bg-purple-600 text-white" : "text-neutral-400 hover:text-white hover:bg-white/5"
      )}
    >
      {Icon && <Icon className="w-3.5 h-3.5" />}{label}
    </button>
  );
}

function OptionButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick} aria-pressed={active}
      className={cn(
        "py-2 rounded-lg text-[9px] font-black uppercase tracking-wide border transition-all",
        active ? "bg-emerald-600 border-emerald-600 text-white" : "bg-black/40 border-white/10 text-neutral-500 hover:border-white/20"
      )}
    >
      {children}
    </button>
  );
}

interface ForgeToolbarProps {
  theme: ViewportTheme; onTheme: (theme: ViewportTheme) => void;
  displayMode: DisplayMode; onDisplayMode: (mode: DisplayMode) => void;
  projection: Projection; onProjection: (projection: Projection) => void;
  unlit: boolean; onUnlit: (unlit: boolean) => void;
  gizmoMode: GizmoMode; onGizmoMode: (mode: GizmoMode) => void;
  fitScale: boolean; onFitScale: (fit: boolean) => void;
  hasSelection: boolean;
  onFrame: () => void; onArrange: () => void; onReset: () => void;
  format: string; onFormat: (format: string) => void;
  compress: boolean; onCompress: (compress: boolean) => void;
  maxTextureSize: number; onMaxTextureSize: (size: number) => void;
  onDownload: () => void;
}

/** Title, viewing and arranging tools, and the download of the 3D viewer. */
export function ForgeToolbar(props: ForgeToolbarProps) {
  const { theme, projection, unlit, gizmoMode, fitScale, hasSelection, format } = props;
  const [isExportOpen, setIsExportOpen] = useState(false);
  const orthographic = projection === "orthographic";

  return (
    <div className="mb-8 px-4 space-y-5">
      <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-5">
        <div className="flex items-center gap-4">
          <div className="w-12 h-12 bg-purple-600 rounded-2xl flex items-center justify-center shadow-lg shadow-purple-900/30 ring-4 ring-purple-600/10 shrink-0">
            <Box className="w-7 h-7 text-white" />
          </div>
          <h2 className="text-3xl font-black italic tracking-tighter uppercase leading-none text-white">3D Viewer</h2>
        </div>

        <div className="relative shrink-0 space-y-2">
          <div className="flex items-center gap-2 md:justify-end">
            <button
              onClick={() => setIsExportOpen(!isExportOpen)}
              title="Download options" aria-expanded={isExportOpen}
              className={cn(
                "p-3 rounded-xl border transition-all shadow-lg flex items-center gap-2 text-[10px] font-black uppercase tracking-wide",
                isExportOpen ? "bg-emerald-600 border-emerald-600 text-white" : "bg-white/5 border-white/10 text-neutral-400 hover:text-white"
              )}
            >
              <Settings className="w-4 h-4" /> Options
            </button>
            <button
              onClick={props.onDownload} data-omni="viewer-download"
              className="flex items-center gap-3 px-6 py-3 bg-emerald-600 hover:bg-emerald-500 rounded-xl text-sm font-black uppercase tracking-wide transition-all shadow-xl shadow-emerald-900/40 active:scale-95"
            >
              <Download className="w-4 h-4" /> Download view as {format}
            </button>
          </div>
          <p className="text-[11px] text-neutral-400 md:text-right">Saves only the visible models and parts, as one file.</p>

          {isExportOpen && (
            <div className="absolute top-full right-0 mt-3 w-72 bg-[#1f2228]/95 backdrop-blur-2xl border border-white/10 rounded-2xl shadow-2xl p-5 z-[60] space-y-5">
              <div className="space-y-2">
                <p className={SMALL_LABEL}>File format</p>
                <div className="grid grid-cols-4 gap-1.5">
                  {MODEL_TARGETS.map((id) => <OptionButton key={id} active={format === id} onClick={() => props.onFormat(id)}>{id}</OptionButton>)}
                </div>
                <p className="text-[11px] text-neutral-400">{FORMAT_NOTES[format]}</p>
              </div>
              {format === "GLB" && (
                <>
                  <div className="space-y-2">
                    <p className={SMALL_LABEL}>Largest texture (px)</p>
                    <div className="grid grid-cols-4 gap-1.5">
                      {TEXTURE_CAPS.map((cap) => (
                        <OptionButton key={cap.value} active={props.maxTextureSize === cap.value} onClick={() => props.onMaxTextureSize(cap.value)}>{cap.label}</OptionButton>
                      ))}
                    </div>
                  </div>
                  <div className="space-y-2">
                    <label className="flex items-center gap-3 cursor-pointer group">
                      <input type="checkbox" className="w-4 h-4 accent-emerald-500" checked={props.compress} onChange={(e) => props.onCompress(e.target.checked)} />
                      <span className="text-[10px] font-black uppercase tracking-wide text-neutral-400 group-hover:text-white transition-colors">Smaller file (Meshopt)</span>
                    </label>
                    <p className="text-[11px] text-neutral-400">Some 3D apps can&apos;t open Meshopt files.</p>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center gap-3 flex-wrap">
        <div className={GROUP}>
          <span className={GROUP_LABEL}>View</span>
          {DISPLAY_MODES.map((mode) => (
            <ToolButton key={mode.id} label={mode.label} title={mode.title} active={props.displayMode === mode.id} onClick={() => props.onDisplayMode(mode.id)} />
          ))}
          <div className="w-px h-5 bg-white/10 mx-1" />
          <ToolButton
            label="No perspective" Icon={Grid3x3} active={orthographic}
            title={orthographic ? "Switch to perspective" : "Switch to orthographic (distant parts keep their size)"}
            onClick={() => props.onProjection(orthographic ? "perspective" : "orthographic")}
          />
          <ToolButton
            label="Unlit" Icon={Sun} active={unlit}
            title={unlit ? "Use scene lighting" : "Unlit (show the texture's own colors)"}
            onClick={() => props.onUnlit(!unlit)}
          />
          <ToolButton label="Fit view" Icon={Focus} title="Frame all models" onClick={props.onFrame} />
        </div>

        <div className={GROUP}>
          <span className={GROUP_LABEL}>Arrange</span>
          {GIZMO_MODES.map(({ id, label, Icon }) => (
            <ToolButton
              key={id} label={label} Icon={Icon} active={hasSelection && gizmoMode === id}
              title={hasSelection ? `${label} the selected model` : `${label} a model (click one in the viewer first)`}
              onClick={() => props.onGizmoMode(id)}
            />
          ))}
          <div className="w-px h-5 bg-white/10 mx-1" />
          <ToolButton label="Line up" Icon={AlignHorizontalDistributeCenter} title="Row the visible models up side by side" onClick={props.onArrange} />
          <ToolButton
            label="Same size" Icon={Proportions} active={fitScale}
            title={fitScale ? "Go back to each model's original size" : "Scale every model to the same size"}
            onClick={() => props.onFitScale(!fitScale)}
          />
          <ToolButton
            label={hasSelection ? "Reset model" : "Reset all"} Icon={Undo2}
            title={hasSelection ? "Reset the selected model's position, rotation and scale" : "Reset every model's position, rotation and scale"}
            onClick={props.onReset}
          />
        </div>

        <div className={GROUP}>
          <span className={GROUP_LABEL}>Background</span>
          {VIEWPORT_THEMES.map((option) => (
            <button
              key={option.name} onClick={() => props.onTheme(option)} title={option.name} aria-pressed={theme.name === option.name}
              className={cn("w-6 h-6 mx-0.5 rounded-md border-2 transition-all", theme.name === option.name ? "border-purple-500 scale-110" : "border-white/20 hover:border-white/50")}
              style={{ backgroundColor: option.color }}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
