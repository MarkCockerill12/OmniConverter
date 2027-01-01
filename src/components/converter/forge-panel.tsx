"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { motion } from "framer-motion";
import { AlertTriangle, ArrowRight, Box, CircleDashed, Crosshair, Eye, EyeOff, Settings2 } from "lucide-react";
import { cn, is3DFile } from "@/lib/utils";
import type { SceneNode, ThreeDViewerHandle } from "@/components/ui/three-viewer";
import type { DisplayMode, SceneStats } from "@/lib/3d-materials";
import type { GizmoMode, Projection } from "@/hooks/use-three-scene";
import type { SelectedFile } from "@/components/converter/file-queue";
import { AnimationBar, StatsBar, type AnimationClipInfo } from "@/components/converter/forge-hud";
import { ForgeToolbar, VIEWPORT_THEMES } from "@/components/converter/forge-toolbar";
import { MODEL_TARGETS } from "@/lib/formats";
import { loadSetting, saveSetting } from "@/lib/storage";

const ThreeDViewer = dynamic(() => import("@/components/ui/three-viewer"), {
  ssr: false,
  loading: () => (
    <div className="flex flex-col items-center justify-center h-full">
      <CircleDashed className="w-10 h-10 text-[#e11d48] animate-spin mb-4" />
      <p className="text-neutral-500 font-bold tracking-widest uppercase text-xs">Waking up WebGL...</p>
    </div>
  )
});

interface ForgePanelProps {
  files: SelectedFile[];
}

export function ForgePanel({ files }: ForgePanelProps) {
  const [sceneNodes, setSceneNodes] = useState<SceneNode[]>([]);
  const [hiddenNodes, setHiddenNodes] = useState<string[]>([]);
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(300);
  const [viewportTheme, setViewportTheme] = useState(VIEWPORT_THEMES[0]);
  const [displayMode, setDisplayMode] = useState<DisplayMode>("shaded");
  const [unlit, setUnlit] = useState(false);
  const [unlitTouched, setUnlitTouched] = useState(false);
  const [projection, setProjection] = useState<Projection>("perspective");
  const [stats, setStats] = useState<SceneStats | null>(null);
  const [clips, setClips] = useState<AnimationClipInfo[]>([]);
  const [activeClip, setActiveClip] = useState<string | null>(null);
  const [animationTime, setAnimationTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(true);
  const [gizmoMode, setGizmoMode] = useState<GizmoMode>("translate");
  const [fitScale, setFitScale] = useState(true);
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [compressExport, setCompressExport] = useState(false);
  const [maxTextureSize, setMaxTextureSize] = useState(0);
  const [chosenFormat, setChosenFormat] = useState<string | null>(null);
  const viewerRef = useRef<ThreeDViewerHandle>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const modelFiles = useMemo(() => files.filter(sf => is3DFile(sf.file.name)), [files]);
  // Keyed on identity, not on array reference: conversion progress updates must
  // not retrigger archive discovery in the viewer.
  const signature = modelFiles.map(sf => `${sf.file.name}:${sf.file.size}`).join("|");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const active3DFiles = useMemo(() => modelFiles.map(sf => sf.file), [signature]);

  // Viewport preferences survive reloads.
  useEffect(() => {
    (async () => {
      const saved = await loadSetting<{ theme?: string; displayMode?: DisplayMode; projection?: Projection; sidebarWidth?: number; unlit?: boolean; fitScale?: boolean }>("forge");
      if (!saved) return;
      const theme = VIEWPORT_THEMES.find(t => t.name === saved.theme);
      if (theme) setViewportTheme(theme);
      if (saved.displayMode) setDisplayMode(saved.displayMode);
      if (typeof saved.unlit === "boolean") { setUnlit(saved.unlit); setUnlitTouched(true); }
      if (saved.projection) setProjection(saved.projection);
      if (typeof saved.fitScale === "boolean") setFitScale(saved.fitScale);
      if (saved.sidebarWidth) setSidebarWidth(saved.sidebarWidth);
    })();
  }, []);

  useEffect(() => {
    // Only an explicit choice is remembered; otherwise each session re-detects
    // whether the loaded model wants unlit shading.
    saveSetting("forge", {
      theme: viewportTheme.name,
      displayMode,
      projection,
      sidebarWidth,
      fitScale,
      ...(unlitTouched ? { unlit } : {}),
    });
  }, [viewportTheme, displayMode, projection, sidebarWidth, fitScale, unlit, unlitTouched]);

  const startResizing = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: PointerEvent) => {
      const newWidth = ev.clientX - container.getBoundingClientRect().left;
      if (newWidth > 150 && newWidth < 600) container.style.setProperty('--sidebar-width', `${newWidth}px`);
    };
    const onUp = () => {
      document.body.style.cursor = 'default';
      document.body.style.userSelect = 'auto';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (sidebarRef.current) setSidebarWidth(sidebarRef.current.offsetWidth);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

  useEffect(() => () => {
    document.body.style.cursor = 'default';
    document.body.style.userSelect = 'auto';
  }, []);

  // Node ids are per-load uuids, so a new set of files invalidates the list.
  useEffect(() => { setHiddenNodes([]); setSelectedModel(null); }, [signature]);

  useEffect(() => {
    if (!exportError) return;
    const timer = setTimeout(() => setExportError(null), 7000);
    return () => clearTimeout(timer);
  }, [exportError]);

  const toggleNodeVisibility = (nodeId: string) => {
    setHiddenNodes(prev => prev.includes(nodeId) ? prev.filter(id => id !== nodeId) : [...prev, nodeId]);
  };

  const renderNodeTree = (nodes: SceneNode[], depth = 0): React.ReactNode => nodes.map((node) => (
    <div key={node.id} className="py-0.5 w-full">
      <div
        style={{ paddingLeft: `${depth * 8}px` }}
        className="flex items-center justify-between group px-2 hover:bg-white/5 rounded transition-colors"
      >
        <div className="flex items-center gap-2 min-w-0 py-1.5 flex-1">
          <div className={cn(
            "w-1.5 h-1.5 rounded-full shrink-0",
            node.type === 'Mesh' ? "bg-purple-400 shadow-[0_0_8px_rgba(192,132,252,0.5)]" : "bg-neutral-600"
          )} />
          <span className="text-[12px] font-bold text-neutral-200 truncate tracking-tight">{node.name}</span>
        </div>
        <button
          onClick={() => toggleNodeVisibility(node.id)}
          title={hiddenNodes.includes(node.id) ? "Show (includes it in the download)" : "Hide (leaves it out of the download)"}
          className="p-1.5 text-neutral-500 hover:text-white transition-colors shrink-0"
        >
          {hiddenNodes.includes(node.id) ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>
      </div>
      {node.children.length > 0 && renderNodeTree(node.children, depth + 1)}
    </div>
  ));

  // Follows the queue until a format is picked here. A ZIP can be set to a
  // picture or archive format, which says nothing about its models.
  const exportFormat = chosenFormat ?? modelFiles.find(sf => MODEL_TARGETS.includes(sf.targetFormat))?.targetFormat ?? "GLB";

  const exportModel = async () => {
    setExportError(null);
    try {
      await viewerRef.current?.exportGLB(exportFormat, undefined, {
        compress: compressExport,
        maxTextureSize: maxTextureSize || undefined,
      });
    } catch (e) {
      // An empty export used to download a 300-byte file with no explanation.
      setExportError(e instanceof Error ? e.message : "Export failed.");
    }
  };

  return (
    <motion.section initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 20 }} className="mt-24 mb-12">
      <div
        ref={containerRef}
        className="forge-container bg-[#1f2228] border border-white/10 rounded-[2.5rem] p-4 lg:p-6 shadow-3xl overflow-hidden"
        style={{ "--sidebar-width": `${sidebarWidth}px` } as React.CSSProperties}
      >
        <ForgeToolbar
          theme={viewportTheme} onTheme={setViewportTheme}
          displayMode={displayMode} onDisplayMode={setDisplayMode}
          projection={projection} onProjection={setProjection}
          unlit={unlit} onUnlit={(on) => { setUnlit(on); setUnlitTouched(true); }}
          gizmoMode={gizmoMode} onGizmoMode={setGizmoMode}
          fitScale={fitScale} onFitScale={setFitScale}
          hasSelection={!!selectedModel}
          onFrame={() => viewerRef.current?.frameCamera()}
          onArrange={() => viewerRef.current?.arrange()}
          onReset={() => viewerRef.current?.resetTransforms(selectedModel ? "selected" : "all")}
          format={exportFormat} onFormat={setChosenFormat}
          compress={compressExport} onCompress={setCompressExport}
          maxTextureSize={maxTextureSize} onMaxTextureSize={setMaxTextureSize}
          onDownload={exportModel}
        />

        <div className="flex bg-black/40 rounded-[1.5rem] border border-white/5 overflow-hidden h-[550px] relative">
          {/* Node Tree Sidebar - Using CSS Variable for zero-lag resize */}
          <motion.div
            ref={sidebarRef}
            initial={false}
            animate={{ width: isSidebarOpen ? 'var(--sidebar-width)' : 0, opacity: isSidebarOpen ? 1 : 0 }}
            transition={{ type: "spring", stiffness: 400, damping: 40 }}
            className="bg-[#1a1d23] border-r border-white/10 flex flex-col z-20 overflow-hidden shrink-0 relative"
            style={{ width: 'var(--sidebar-width)' }}
          >
            <div className="flex items-center justify-between p-4 bg-white/2 border-b border-white/5 shrink-0 whitespace-nowrap">
              <div className="flex items-center gap-2">
                <Settings2 className="w-3.5 h-3.5 text-purple-400" />
                <h3 className="text-[11px] font-black uppercase tracking-[0.15em] text-neutral-200">Parts</h3>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto custom-scrollbar p-3" style={{ width: 'var(--sidebar-width)' }}>
              {sceneNodes.length > 0 ? renderNodeTree(sceneNodes) : (
                <div className="flex flex-col items-center justify-center h-full opacity-30">
                  <CircleDashed className="w-8 h-8 animate-spin mb-4 text-purple-500" />
                  <p className="text-[10px] font-black uppercase tracking-widest text-center text-white">Reading Mesh...</p>
                </div>
              )}
            </div>
            {isSidebarOpen && <div onPointerDown={startResizing} className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize hover:bg-purple-500/50 transition-colors z-30 active:bg-purple-500" />}
          </motion.div>

          {/* Viewport - Flex-1 ensures it always fills space */}
          <div className="flex-1 min-w-0 relative bg-neutral-200 overflow-hidden">
            {active3DFiles.length > 0 ? (
              <ThreeDViewer
                ref={viewerRef}
                files={active3DFiles}
                onNodesLoaded={setSceneNodes}
                onStats={setStats}
                onAnimations={(list) => { setClips(list); setActiveClip(list[0]?.name ?? null); }}
                onAnimationTime={setAnimationTime}
                onConsoleModel={(isConsole) => { if (isConsole && !unlitTouched) setUnlit(true); }}
                onSelection={setSelectedModel}
                hiddenNodes={hiddenNodes}
                backgroundColor={viewportTheme.color}
                displayMode={displayMode}
                unlit={unlit}
                projection={projection}
                gizmoMode={gizmoMode}
                fitScale={fitScale}
                activeClip={activeClip}
                isPlaying={isPlaying}
              />
            ) : (
              <div className="flex flex-col items-center justify-center h-full bg-[#16191d]">
                <Box className="w-32 h-32 text-white/5 animate-pulse" />
                <p className="text-neutral-500 font-bold tracking-widest uppercase text-xs mt-4">Awaiting 3D Input</p>
              </div>
            )}

            <button onClick={() => setIsSidebarOpen(!isSidebarOpen)} title={isSidebarOpen ? "Hide the parts list" : "Show the parts list"} className="absolute top-4 left-4 z-40 bg-[#1f2228]/95 backdrop-blur-xl border border-white/10 p-3 rounded-xl text-neutral-400 hover:text-white transition-all shadow-2xl pointer-events-auto active:scale-95">
              <motion.div animate={{ rotate: isSidebarOpen ? 180 : 0 }}><ArrowRight className="w-4 h-4" /></motion.div>
            </button>

            {selectedModel && (
              <div className="absolute bottom-24 left-8 z-30 flex items-center gap-2 px-4 py-2 rounded-xl bg-purple-600/90 backdrop-blur-xl border border-white/10 shadow-2xl pointer-events-none">
                <Crosshair className="w-3.5 h-3.5 text-white" />
                <span className="text-[10px] font-black uppercase tracking-widest text-white truncate max-w-[240px]">{selectedModel}</span>
                <span className="text-[9px] font-bold uppercase tracking-widest text-white/60">{gizmoMode === "translate" ? "Move" : gizmoMode} · Esc to deselect</span>
              </div>
            )}

            {exportError && (
              <div className="absolute top-20 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 px-5 py-3 rounded-xl bg-[#e11d48] border border-white/10 shadow-2xl max-w-[90%]">
                <AlertTriangle className="w-4 h-4 text-white shrink-0" />
                <span className="text-[10px] font-black uppercase tracking-widest text-white">{exportError}</span>
              </div>
            )}

            <AnimationBar
              clips={clips}
              activeClip={activeClip}
              time={animationTime}
              isPlaying={isPlaying}
              onSelect={setActiveClip}
              onToggle={() => setIsPlaying(p => !p)}
              onSeek={(time) => { setAnimationTime(time); viewerRef.current?.seekAnimation(time); }}
            />

            <StatsBar
              fileCount={active3DFiles.length}
              nodeCount={sceneNodes[0]?.count || 0}
              stats={stats}
            />
          </div>
        </div>
      </div>
    </motion.section>
  );
}
