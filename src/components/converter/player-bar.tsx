"use client";

import { Pause, Play } from "lucide-react";
import { formatTime } from "@/lib/utils";

/** Play button, seek bar and clock shared by the video and audio editors. */
export function PlayerBar({ media, isPlaying, time, duration, step, onSeek }: {
  media: React.RefObject<HTMLMediaElement | null>;
  isPlaying: boolean; time: number; duration: number; step: number;
  onSeek: (seconds: number) => void;
}) {
  const toggle = () => {
    const el = media.current;
    if (el?.paused) el.play().catch(() => undefined);
    else el?.pause();
  };
  return (
    <div className="w-full shrink-0 bg-black/60 backdrop-blur-md rounded-2xl p-4 border border-white/5 flex items-center gap-4">
      <button
        onClick={toggle} disabled={!duration} aria-label={isPlaying ? "Pause" : "Play"}
        className="w-10 h-10 shrink-0 bg-[#e11d48] rounded-full flex items-center justify-center hover:scale-105 active:scale-95 transition-all disabled:opacity-30"
      >
        {isPlaying ? <Pause className="w-5 h-5 fill-white" /> : <Play className="w-5 h-5 fill-white ml-0.5" />}
      </button>
      <input
        type="range" aria-label="Position" min={0} max={duration || 0} step={step} disabled={!duration}
        className="flex-1 min-w-0 accent-[#e11d48]"
        value={Math.min(time, duration || 0)}
        onChange={(e) => onSeek(parseFloat(e.target.value))}
      />
      <span className="text-[10px] font-mono font-bold text-neutral-400 shrink-0 whitespace-nowrap">
        {formatTime(time, 1)} / {formatTime(duration, 1)}
      </span>
    </div>
  );
}
