"use client";

import { useState, useRef, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X, Crop as CropIcon, Scissors, Volume2, Box, FileArchive } from "lucide-react";
import { EditorControls } from "./editor-controls";
import { useMediaProbe } from "./editor-output";
import { findActivePreset, withoutPreset } from "@/lib/presets";
import { cn } from "@/lib/utils";
import type { EditOptions, Preset } from "@/lib/formats";
import { cssFilterFor, quarterTurns } from "@/lib/conversion/native";
import { CropBox, type CropArea } from "./crop-box";
import { CROP_SHAPES } from "./editor-image-sections";
import { ImagePreview, useImageSource } from "./image-preview";
import { PlayerBar } from "./player-bar";

export type EditorType = 'image' | 'video' | 'audio' | 'video-to-image' | 'archive' | 'model' | 'pdf';

const TITLES: Partial<Record<EditorType, string>> = {
  'video-to-image': 'Save a Frame',
  archive: 'Archive Settings',
  model: 'Model Export Settings',
};

interface MediaEditorModalProps {
  isOpen: boolean;
  onClose: () => void;
  file: File;
  type: EditorType;
  targetFormat?: string;
  initialOptions?: EditOptions;
  /** Turns a picture the browser cannot show into one it can. */
  decodeImage?: (file: File) => Promise<Blob>;
  onSave: (options: EditOptions, targetFormat?: string) => void;
}

export function MediaEditorModal({ isOpen, onClose, file, type, targetFormat = "", initialOptions, decodeImage, onSave }: MediaEditorModalProps) {
  const [options, setOptions] = useState<EditOptions>(initialOptions || {});
  const [target, setTarget] = useState(targetFormat);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(type === 'video-to-image' ? initialOptions?.frameTimestamp ?? 0 : 0);
  const [duration, setDuration] = useState(0);

  const probe = useMediaProbe(file, isOpen && type === 'video');

  const [cropShape, setCropShape] = useState("free");
  const [isCropping, setIsCropping] = useState(false);
  const [isPicking, setIsPicking] = useState(false);
  const [videoSize, setVideoSize] = useState({ width: 0, height: 0 });
  const image = useImageSource(file, isOpen && type === 'image', decodeImage);

  useEffect(() => {
    if (!isOpen) return;
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [isOpen, file]);

  // Live preview of the adjustments, composed the same way the engines apply them.
  // A CSS rotation does not change the layout box, so a picture turned on its
  // side is shrunk until its long edge fits where the short edge was.
  const sideways = quarterTurns(options) % 2 === 1 && videoSize.width > 0 && videoSize.height > 0;
  const fit = sideways ? Math.min(videoSize.width / videoSize.height, videoSize.height / videoSize.width) : 1;
  const previewStyle = {
    filter: cssFilterFor(options),
    transform: `scale(${(options.flipH ? -1 : 1) * fit}, ${(options.flipV ? -1 : 1) * fit}) rotate(${quarterTurns(options) * 90}deg)`,
  };

  const media = type === 'audio' ? audioRef : videoRef;
  const seek = (seconds: number) => {
    const time = duration ? Math.min(seconds, duration) : seconds;
    setCurrentTime(time);
    if (media.current && duration) media.current.currentTime = time;
  };
  // Clips recorded in a browser do not state their length; jumping past the end
  // makes the player work it out, after which it returns to the start.
  const measuring = useRef(false);
  const measure = (el: HTMLMediaElement) => {
    if (!Number.isFinite(el.duration)) {
      if (!measuring.current) { measuring.current = true; el.currentTime = 1e7; }
      return;
    }
    setDuration(el.duration);
    const start = Math.min(currentTime, el.duration);
    if (measuring.current || start) el.currentTime = start;
    measuring.current = false;
  };
  const playback = {
    onDurationChange: (e: React.SyntheticEvent<HTMLMediaElement>) => measure(e.currentTarget),
    onTimeUpdate: (e: React.SyntheticEvent<HTMLMediaElement>) => { if (!measuring.current) setCurrentTime(e.currentTarget.currentTime); },
    onPlay: () => setIsPlaying(true),
    onPause: () => setIsPlaying(false),
    onEnded: () => setIsPlaying(false),
  };

  const setCrop = (crop: CropArea) => {
    const whole = crop.width === image.width && crop.height === image.height;
    setOptions((prev) => ({ ...prev, crop: whole ? undefined : crop }));
  };

  const handleSave = () => {
    // The frame on screen is the frame that is saved; the last instant of a clip has none.
    const shown = duration ? Math.min(videoRef.current?.currentTime ?? currentTime, Math.max(0, duration - 0.05)) : currentTime;
    onSave(type === 'video-to-image' ? { ...options, frameTimestamp: shown } : options, target !== targetFormat ? target : undefined);
    onClose();
  };

  // Presets set both the encoder options and the output format in one click.
  // They replace one another, and picking the active one again removes it.
  const togglePreset = (preset: Preset) => {
    const active = findActivePreset(options, target);
    const base = withoutPreset(options, active);
    const removing = active?.id === preset.id;
    setOptions(removing ? base : { ...base, ...preset.options });
    setTarget(removing ? targetFormat || target : preset.target);
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 md:p-8">
          <motion.div 
            initial={{ opacity: 0 }} 
            animate={{ opacity: 1 }} 
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="absolute inset-0 bg-black/80 backdrop-blur-xl"
          />
          
          <motion.div 
            initial={{ opacity: 0, scale: 0.95, y: 20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 20 }}
            className="relative w-full max-w-6xl bg-[#1f2228] border border-white/10 rounded-[2.5rem] shadow-3xl overflow-hidden flex flex-col max-h-[90vh]"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-4 p-6 border-b border-white/5 bg-black/20">
              <div className="flex items-center gap-4 min-w-0">
                <div className="w-10 h-10 shrink-0 bg-[#e11d48]/10 rounded-xl flex items-center justify-center border border-[#e11d48]/20">
                  {type === 'image' && <CropIcon className="w-5 h-5 text-[#e11d48]" />}
                  {(type === 'video' || type === 'video-to-image') && <Scissors className="w-5 h-5 text-[#e11d48]" />}
                  {type === 'audio' && <Volume2 className="w-5 h-5 text-[#e11d48]" />}
                  {type === 'archive' && <FileArchive className="w-5 h-5 text-[#e11d48]" />}
                  {type === 'model' && <Box className="w-5 h-5 text-[#e11d48]" />}
                </div>
                <div className="min-w-0">
                  <h3 className="text-xl font-black uppercase tracking-tight italic truncate">
                    {TITLES[type] ?? `${type.charAt(0).toUpperCase() + type.slice(1)} Editor`}
                  </h3>
                  <p className="text-[10px] font-bold text-neutral-500 uppercase tracking-widest truncate">{file.name}</p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button onClick={onClose} title="Close without saving" className="p-2.5 hover:bg-white/5 rounded-full transition-colors"><X className="w-6 h-6" /></button>
              </div>
            </div>

            {/* Content */}
            <div className="flex-1 min-h-0 overflow-y-auto md:overflow-hidden flex flex-col md:flex-row">
              {/* Preview Area */}
              <div className="md:flex-1 min-w-0 shrink-0 md:shrink bg-[#0a0c10] flex flex-col items-center justify-center p-6 md:p-8 relative min-h-[320px] overflow-hidden">
                {type === 'image' && (
                  image.failed ? (
                    <p className="text-sm font-bold text-neutral-400 text-center max-w-xs">This picture can&apos;t be previewed here. Your changes still apply when it converts.</p>
                  ) : !image.url ? (
                    <p className="text-sm font-bold text-neutral-500">Opening picture...</p>
                  ) : isCropping ? (
                    <CropBox url={image.url} image={image} crop={options.crop} aspect={CROP_SHAPES.find((s) => s.id === cropShape)?.aspect} onChange={setCrop} />
                  ) : (
                    <ImagePreview
                      source={image} options={options}
                      onPick={isPicking ? (hex) => { setOptions((prev) => ({ ...prev, transparencyColor: hex })); setIsPicking(false); } : undefined}
                    />
                  )
                )}
                {(type === 'video' || type === 'video-to-image') && previewUrl && (
                  <div className="w-full h-full min-h-0 flex flex-col gap-4">
                    <div className="relative flex-1 min-h-0 flex items-center justify-center">
                      <video 
                        ref={videoRef}
                        src={previewUrl} 
                        className="max-w-full max-h-[55vh] rounded-lg shadow-2xl"
                        style={type === 'video' ? previewStyle : undefined}
                        {...playback}
                        playsInline
                        onLoadedMetadata={(e) => {
                          setVideoSize({ width: e.currentTarget.videoWidth, height: e.currentTarget.videoHeight });
                        }}
                      />
                    </div>
                    <PlayerBar media={videoRef} isPlaying={isPlaying} time={currentTime} duration={duration} step={1 / 30} onSeek={seek} />
                  </div>
                )}
                {type === 'audio' && previewUrl && (
                  <div className="w-full h-full flex flex-col gap-6 items-center justify-center p-6">
                    <div className={cn(
                      "w-32 h-32 bg-[#e11d48]/10 rounded-[2rem] border border-[#e11d48]/20 flex items-center justify-center shadow-lg shadow-[#e11d48]/10 transition-all",
                      isPlaying && "animate-pulse scale-105 shadow-[#e11d48]/20"
                    )}>
                      <Volume2 className="w-12 h-12 text-[#e11d48]" />
                    </div>
                    
                    <audio 
                      ref={audioRef}
                      src={previewUrl}
                      {...playback}
                    />
                    <div className="w-full max-w-lg">
                      <PlayerBar media={audioRef} isPlaying={isPlaying} time={currentTime} duration={duration} step={0.01} onSeek={seek} />
                    </div>
                  </div>
                )}
                {(type === 'archive' || type === 'model') && (
                  <div className="flex flex-col items-center gap-4 text-center min-w-0 max-w-full">
                    <div className="w-32 h-32 bg-[#e11d48]/10 rounded-[2rem] border border-[#e11d48]/20 flex items-center justify-center">
                      {type === 'archive' ? <FileArchive className="w-12 h-12 text-[#e11d48]" /> : <Box className="w-12 h-12 text-[#e11d48]" />}
                    </div>
                    <p className="text-sm font-bold break-all max-w-md">{file.name}</p>
                    <p className="text-[10px] font-black uppercase tracking-widest text-neutral-500">
                      {(file.size / 1024).toFixed(0)} KB{target ? ` -> ${target}` : ""}
                    </p>
                  </div>
                )}
              </div>

              <EditorControls
                type={type}
                fileName={file.name}
                targetFormat={target}
                probe={probe}
                onTogglePreset={togglePreset}
                options={options}
                setOptions={setOptions}
                currentTime={currentTime}
                duration={duration}
                isCropping={isCropping}
                setIsCropping={setIsCropping}
                cropShape={cropShape}
                setCropShape={setCropShape}
                isPicking={isPicking}
                setIsPicking={setIsPicking}
                natural={type === 'image' ? image : videoSize}
                onSeek={seek}
                onClose={onClose}
                onSave={handleSave}
              />
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
