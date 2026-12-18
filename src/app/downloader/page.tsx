"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Link as LinkIcon, Zap, Music, Video, Loader2, AlertCircle, Download, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { PasswordGate } from "@/components/downloader/password-gate";
import {
  cancelJob, extract, formatBytes, formatDuration, getHealth, jobFileUrl, jobStatus, startJob,
  AccessDeniedError, clearAccessKey,
  type DownloadOption, type ExtractResult, type JobStatus,
} from "@/lib/downloader-api";

const PLATFORM_MAP: Record<string, { label: string, color: string, icon: string }> = {
  youtube:    { label: 'YouTube',    color: '#FF0000', icon: '▶' },
  spotify:    { label: 'Spotify',    color: '#1DB954', icon: '♪' },
  twitter:    { label: 'Twitter/X',  color: '#1DA1F2', icon: '𝕏' },
  reddit:     { label: 'Reddit',     color: '#FF4500', icon: '◉' },
  tiktok:     { label: 'TikTok',     color: '#69C9D0', icon: '♫' },
  instagram:  { label: 'Instagram',  color: '#E1306C', icon: '◈' },
  vimeo:      { label: 'Vimeo',      color: '#1AB7EA', icon: '▷' },
  soundcloud: { label: 'SoundCloud', color: '#FF5500', icon: '☁' },
  generic:    { label: 'Web Video',  color: '#6366F1', icon: '🌐' },
};

function detectPlatformFrontend(url: string) {
  try {
    const h = new URL(url).hostname.replace('www.', '');
    if (h.includes('youtube.com') || h.includes('youtu.be')) return 'youtube';
    if (h.includes('reddit.com') || h.includes('redd.it'))  return 'reddit';
    if (h.includes('twitter.com') || h.includes('x.com'))   return 'twitter';
    if (h.includes('spotify.com'))                           return 'spotify';
    if (h.includes('tiktok.com'))                            return 'tiktok';
    if (h.includes('instagram.com'))                         return 'instagram';
    if (h.includes('vimeo.com'))                             return 'vimeo';
    if (h.includes('soundcloud.com'))                        return 'soundcloud';
    if (h.includes('twitch.tv'))                             return 'twitch';
    return 'generic';
  } catch {
    return 'generic';
  }
}

type ServerState = "checking" | "online" | "busy" | "offline";

const STAGE_LABEL: Record<string, string> = {
  Merger: "Joining video and audio",
  ExtractAudio: "Converting audio",
  FixupM4a: "Finishing",
  FixupM3u8: "Finishing",
  MoveFiles: "Finishing",
};

function jobLabel(job: JobStatus): string {
  switch (job.state) {
    case "queued": return "Starting";
    case "downloading": return job.part && job.part > 1 ? `Downloading (part ${job.part})` : "Downloading";
    case "processing": return STAGE_LABEL[job.stage || ""] || "Processing";
    case "done": return "Saving";
    default: return job.state;
  }
}

function jobPercent(job: JobStatus): number | null {
  if (job.state === "done") return 100;
  if (job.state !== "downloading" || !job.total) return null;
  return Math.min(100, Math.round(((job.downloaded || 0) / job.total) * 100));
}

function triggerFileDownload(href: string) {
  // The server answers with Content-Disposition: attachment, so this saves the
  // file without leaving the page and without holding it in memory.
  const a = document.createElement("a");
  a.href = href;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export default function DownloaderPage() {
  const [isAuthorized, setIsAuthorized] = useState(false);
  const [url, setUrl] = useState("");
  const [analyzedUrl, setAnalyzedUrl] = useState("");
  const [isScraping, setIsScraping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExtractResult | null>(null);
  const [isAudioOnly, setIsAudioOnly] = useState(false);
  const [server, setServer] = useState<ServerState>("checking");
  const [job, setJob] = useState<JobStatus | null>(null);
  const [jobName, setJobName] = useState("");
  const pollRef = useRef<{ id: string; timer?: ReturnType<typeof setTimeout> } | null>(null);

  const platform = detectPlatformFrontend(url);
  const pData = PLATFORM_MAP[platform] || PLATFORM_MAP.generic;

  useEffect(() => {
    if (!isAuthorized) return;
    let alive = true;
    getHealth()
      .then((h) => alive && setServer(h.accepting ? (h.running >= h.maxJobs ? "busy" : "online") : "busy"))
      .catch(() => alive && setServer("offline"));
    return () => { alive = false; };
  }, [isAuthorized]);

  /** A refused key (changed or revoked) sends the visitor back to the gate. */
  const fail = (err: unknown, fallback: string) => {
    if (err instanceof AccessDeniedError) {
      clearAccessKey();
      setIsAuthorized(false);
    } else {
      setError(err instanceof Error ? err.message : fallback);
    }
  };

  const stopPolling = useCallback(() => {
    if (pollRef.current?.timer) clearTimeout(pollRef.current.timer);
    pollRef.current = null;
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const analyze = async (target: string) => {
    if (!target || isScraping) return;
    setIsScraping(true);
    setError(null);
    setResult(null);
    try {
      const res = await extract(target);
      setResult(res);
      setAnalyzedUrl(target);
      setServer("online");
      if (!res.isPlaylist && res.options.length > 0 && res.options.every((o) => o.kind === "audio")) setIsAudioOnly(true);
    } catch (err) {
      fail(err, "Failed to analyze URL.");
    } finally {
      setIsScraping(false);
    }
  };

  const poll = (id: string) => {
    const tick = async () => {
      if (pollRef.current?.id !== id) return;
      try {
        const status = await jobStatus(id);
        if (pollRef.current?.id !== id) return;
        setJob(status);
        if (status.state === "done") {
          stopPolling();
          triggerFileDownload(jobFileUrl(id));
          setTimeout(() => setJob((j) => (j?.id === id ? null : j)), 2500);
          return;
        }
        if (status.state === "error" || status.state === "canceled") {
          stopPolling();
          setJob(null);
          if (status.state === "error") setError(status.error || "The download failed.");
          return;
        }
      } catch (err) {
        stopPolling();
        setJob(null);
        fail(err, "Lost contact with the download server.");
        return;
      }
      if (pollRef.current?.id === id) pollRef.current.timer = setTimeout(tick, 1000);
    };
    pollRef.current = { id };
    tick();
  };

  const handleStart = async (option: DownloadOption) => {
    if (!result || job) return;
    setError(null);
    try {
      const status = await startJob(analyzedUrl, option.id);
      setJob(status);
      setJobName(`${result.title} · ${option.label}`);
      poll(status.id);
    } catch (err) {
      fail(err, "Could not start the download.");
    }
  };

  const handleCancel = async () => {
    const id = job?.id;
    stopPolling();
    setJob(null);
    if (id) await cancelJob(id).catch(() => {});
  };

  const handleDownloadPlaylistVideo = (videoUrl: string) => {
    setUrl(videoUrl);
    analyze(videoUrl);
  };

  if (!isAuthorized) {
    return <PasswordGate onAuthorized={() => setIsAuthorized(true)} />;
  }

  const visibleOptions = (result?.options || []).filter((o) => (isAudioOnly ? o.kind === "audio" : true));
  const percent = job ? jobPercent(job) : null;

  return (
    <main className="max-w-[1200px] mx-auto px-6 py-12">
      <section className="text-center mb-16">
        <h1 className="text-5xl md:text-7xl font-black tracking-tighter mb-6 leading-none uppercase italic">
          Media <span className="text-[#e11d48]">Downloader.</span>
        </h1>
        <p className="text-lg text-neutral-400 max-w-2xl mx-auto">
          Paste a link to download video or audio from almost any site.
          <span className="text-white font-bold block mt-2 tracking-widest uppercase text-xs">Youtube • Twitter • Reddit • TikTok • SoundCloud</span>
        </p>
      </section>

      <section className="max-w-4xl mx-auto">
        <div className="bg-[#1f2228] rounded-[2.5rem] border border-white/10 shadow-2xl p-8 md:p-12">

          {/* Server status + platform badge */}
          <div className="mb-4 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2 text-[10px] font-black uppercase tracking-[0.2em] text-neutral-500">
              <span className={cn(
                "w-2 h-2 rounded-full",
                server === "online" && "bg-emerald-500",
                server === "busy" && "bg-amber-500",
                server === "offline" && "bg-red-500",
                server === "checking" && "bg-neutral-500 animate-pulse",
              )} />
              {server === "online" && "Server online"}
              {server === "busy" && "Server busy"}
              {server === "offline" && "Server offline"}
              {server === "checking" && "Checking server"}
            </div>
            <AnimatePresence>
              {url && (
                <motion.div
                  initial={{ opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.9 }}
                  className="flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold uppercase tracking-wider text-white border"
                  style={{ borderColor: pData.color, backgroundColor: `${pData.color}20` }}
                >
                  <span style={{ color: pData.color }}>{pData.icon}</span> {pData.label}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <form
            className="relative mb-8 group"
            onSubmit={(e) => { e.preventDefault(); analyze(url.trim()); }}
          >
            <div className="absolute left-6 top-1/2 -translate-y-1/2">
              {isScraping ? (
                <Loader2 className="w-6 h-6 text-[#e11d48] animate-spin" />
              ) : (
                <LinkIcon className="w-6 h-6 text-neutral-500 group-focus-within:text-[#e11d48] transition-colors" />
              )}
            </div>
            <input
              type="text"
              placeholder="Paste URL here (e.g. https://youtube.com/watch?v=...)"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              className="w-full h-20 pl-16 pr-40 bg-black/20 border border-white/5 rounded-2xl focus:outline-none focus:ring-4 focus:ring-[#e11d48]/10 focus:border-[#e11d48] transition-all text-xl font-medium"
            />
            <button
              id="analyze-btn"
              type="submit"
              disabled={!url.trim() || isScraping}
              className="absolute right-3 top-3 bottom-3 px-8 bg-[#e11d48] hover:bg-[#be123c] rounded-xl font-black uppercase tracking-widest text-sm disabled:opacity-50 transition-all flex items-center gap-2"
            >
              Analyze <Zap className="w-4 h-4 fill-white" />
            </button>
          </form>

          <div className="flex items-center justify-end mb-12">
            {/* Audio Toggle */}
            <div className="flex items-center gap-3">
              <span className="text-xs font-bold uppercase tracking-wider text-neutral-400">Audio Only</span>
              <button
                onClick={() => setIsAudioOnly(!isAudioOnly)}
                aria-pressed={isAudioOnly}
                className={cn(
                  "w-12 h-6 rounded-full transition-colors relative",
                  isAudioOnly ? "bg-[#e11d48]" : "bg-white/10"
                )}
              >
                <div className={cn(
                  "w-5 h-5 bg-white rounded-full absolute top-0.5 transition-transform",
                  isAudioOnly ? "translate-x-6.5 left-0.5" : "translate-x-0.5"
                )} />
              </button>
            </div>
          </div>

          {/* Download Progress */}
          <AnimatePresence>
            {job && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                className="mb-8 overflow-hidden"
              >
                <div className="bg-white/5 border border-white/10 rounded-xl p-4">
                  <div className="flex items-center justify-between gap-4 text-xs font-bold uppercase tracking-wider mb-2">
                    <span className="text-neutral-300 truncate">{jobLabel(job)} · {jobName}</span>
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-[#e11d48]">
                        {percent !== null ? `${percent}%` : <Loader2 className="w-4 h-4 animate-spin" />}
                      </span>
                      {job.state !== "done" && (
                        <button onClick={handleCancel} aria-label="Cancel download" className="text-neutral-500 hover:text-white">
                          <X className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="w-full bg-black/40 h-2 rounded-full overflow-hidden">
                    <div
                      className={cn("bg-[#e11d48] h-full transition-all duration-300", percent === null && "animate-pulse")}
                      style={{ width: `${percent ?? 100}%`, opacity: percent === null ? 0.4 : 1 }}
                    />
                  </div>
                  {job.state === "downloading" && !!job.speed && (
                    <p className="mt-2 text-[10px] text-neutral-500 font-bold uppercase tracking-wider">
                      {formatBytes(job.downloaded)}{job.total ? ` of ${formatBytes(job.total)}` : ""} · {formatBytes(job.speed)}/s
                    </p>
                  )}
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          <AnimatePresence mode="wait">
            {error && (
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                className="p-6 bg-red-500/10 border border-red-500/20 rounded-2xl flex items-center gap-4 text-red-400 mb-8"
              >
                <AlertCircle className="w-6 h-6 shrink-0" />
                <p className="font-bold">{error}</p>
              </motion.div>
            )}

            {result && (
              <motion.div
                initial={{ opacity: 0, scale: 0.98 }}
                animate={{ opacity: 1, scale: 1 }}
                className="p-8 bg-black/20 rounded-3xl border border-white/5"
              >
                {result.isPlaylist ? (
                  <div className="flex flex-col gap-6">
                    <div className="flex items-center gap-4 border-b border-white/10 pb-6">
                      <div className="w-16 h-16 rounded-xl bg-neutral-800 overflow-hidden shrink-0">
                        {result.thumbnail && <img src={result.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer" className="w-full h-full object-cover" />}
                      </div>
                      <div>
                        <h3 className="text-2xl font-black tracking-tight uppercase italic line-clamp-1">{result.title || "Playlist"}</h3>
                        <p className="text-[#e11d48] font-bold text-sm">{result.entries?.length || 0} Videos</p>
                      </div>
                    </div>

                    <div className="max-h-[400px] overflow-y-auto pr-2 space-y-3 custom-scrollbar">
                      {(result.entries || []).map((vid, idx) => (
                        <div key={vid.url + idx} className="flex gap-4 p-3 bg-white/5 hover:bg-white/10 transition-colors rounded-xl border border-white/5 items-center">
                          {vid.thumbnail
                            ? <img src={vid.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer" className="w-24 aspect-video object-cover rounded-lg" />
                            : <div className="w-24 aspect-video rounded-lg bg-neutral-800" />}
                          <div className="flex-1 min-w-0">
                            <h4 className="font-bold line-clamp-1 text-sm">{vid.title}</h4>
                            <p className="text-xs text-neutral-500 font-medium mt-1">{formatDuration(vid.duration)}</p>
                          </div>
                          <button
                            onClick={() => handleDownloadPlaylistVideo(vid.url)}
                            aria-label={`Open ${vid.title}`}
                            className="p-3 bg-[#e11d48] rounded-xl flex items-center justify-center hover:bg-[#be123c] shrink-0 transition-transform hover:scale-105 active:scale-95"
                          >
                            <Download className="w-4 h-4 text-white" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col md:flex-row gap-8 items-start">
                    <div className="w-full md:w-64 aspect-video rounded-xl bg-neutral-800 overflow-hidden relative border border-white/10 shrink-0">
                      {result.thumbnail ? (
                        <img src={result.thumbnail} className="w-full h-full object-cover opacity-80" alt="" loading="lazy" referrerPolicy="no-referrer" />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center">
                          <Music className="w-12 h-12 text-neutral-600" />
                        </div>
                      )}
                      <div className="absolute inset-0 flex items-center justify-center">
                        <div className="w-12 h-12 bg-[#e11d48] rounded-full flex items-center justify-center shadow-xl">
                          {isAudioOnly ? <Music className="w-6 h-6 text-white fill-white" /> : <Video className="w-6 h-6 text-white fill-white" />}
                        </div>
                      </div>
                    </div>

                    <div className="flex-1 w-full">
                      <h3 className="text-xl font-black tracking-tight mb-2 uppercase italic line-clamp-2">{result.title}</h3>
                      <p className="text-neutral-500 font-bold mb-6 tracking-widest text-xs uppercase">
                        {[result.uploader, formatDuration(result.duration) && `Duration: ${formatDuration(result.duration)}`].filter(Boolean).join(" · ")}
                      </p>

                      {result.isLive ? (
                        <div className="p-4 border border-white/5 border-dashed rounded-xl text-neutral-500 text-sm">
                          Live streams can&apos;t be downloaded. Try again once the stream has ended.
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          {visibleOptions.map((opt) => (
                            <button
                              key={opt.id}
                              onClick={() => handleStart(opt)}
                              disabled={!!job}
                              className="p-4 bg-white/5 hover:bg-[#e11d48] rounded-xl border border-white/5 transition-all text-left group flex items-center justify-between disabled:opacity-40 disabled:hover:bg-white/5"
                            >
                              <div>
                                <p className="text-[10px] font-black uppercase tracking-[0.2em] text-neutral-500 group-hover:text-white/70 mb-1">
                                  {opt.kind === "audio" ? "Audio" : "Video"} · {opt.ext.toUpperCase()}
                                </p>
                                <p className="font-bold group-hover:text-white text-sm">{opt.label}</p>
                                {!!opt.approxBytes && (
                                  <p className="text-[10px] text-neutral-500 group-hover:text-white/70 mt-1">~{formatBytes(opt.approxBytes)}</p>
                                )}
                              </div>
                              <Download className="w-4 h-4 text-neutral-400 group-hover:text-white" />
                            </button>
                          ))}
                          {visibleOptions.length === 0 && (
                            <div className="col-span-2 text-center p-4 border border-white/5 border-dashed rounded-xl text-neutral-500 text-sm">
                              {isAudioOnly ? "No audio found for this link." : "Nothing downloadable found for this link."}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </section>

      <section className="mt-32 grid grid-cols-2 md:grid-cols-4 gap-4 opacity-50 grayscale hover:opacity-100 transition-opacity">
        <PlatformIcon name="YouTube" icon="▶" color="#FF0000" />
        <PlatformIcon name="SoundCloud" icon="☁" color="#FF5500" />
        <PlatformIcon name="Twitter" icon="𝕏" color="#1DA1F2" />
        <PlatformIcon name="TikTok" icon="♫" color="#69C9D0" />
      </section>
    </main>
  );
}

function PlatformIcon({ name, icon, color }: { name: string, icon: string, color: string }) {
  return (
    <div className="p-6 bg-white/5 rounded-2xl border border-white/5 flex flex-col items-center justify-center gap-3 hover:border-white/20 transition-colors">
      <div className="w-12 h-12 bg-neutral-800 rounded-xl flex items-center justify-center text-xl" style={{ color }}>
        {icon}
      </div>
      <span className="text-[10px] font-black uppercase tracking-widest">{name}</span>
    </div>
  );
}
