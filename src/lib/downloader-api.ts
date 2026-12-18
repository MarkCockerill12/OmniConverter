/**
 * Client for the yt-dlp download server (home laptop, reached through the
 * `omni-dl` Cloudflare Worker -> Workers VPC -> tunnel). See downloader/.
 */

export const DOWNLOADER_API = (
  process.env.NEXT_PUBLIC_DOWNLOADER_API_URL || "https://omni-dl.omni-convert-proxy.workers.dev"
).replace(/\/+$/, "");

export interface DownloadOption {
  id: string;
  label: string;
  kind: "video" | "audio";
  ext: string;
  height?: number;
  approxBytes?: number;
}

export interface PlaylistEntry {
  title: string;
  url: string;
  duration?: number;
  thumbnail?: string;
}

export interface ExtractResult {
  title: string;
  thumbnail?: string;
  uploader?: string;
  platform: string;
  duration?: number;
  isLive?: boolean;
  isPlaylist?: boolean;
  entries?: PlaylistEntry[];
  options: DownloadOption[];
}

export type JobState = "queued" | "downloading" | "processing" | "done" | "error" | "canceled";

export interface JobStatus {
  id: string;
  state: JobState;
  stage?: string;
  part?: number;
  downloaded?: number;
  total?: number;
  speed?: number;
  filename?: string;
  size?: number;
  error?: string;
}

export interface ServerHealth {
  ok: boolean;
  running: number;
  maxJobs: number;
  accepting: boolean;
}

const TOKEN_STORAGE = "omni_downloader_token";

export const getAccessToken = () => localStorage.getItem(TOKEN_STORAGE);
export const clearAccessToken = () => localStorage.removeItem(TOKEN_STORAGE);

/** Thrown when the gateway refuses the password or the sign-in has expired. */
export class AccessDeniedError extends Error {}

/** Trades the password for a token and keeps only the token on this device. */
export async function signIn(password: string): Promise<void> {
  const { token } = await call<{ token: string }>("/auth", { method: "POST" }, password);
  localStorage.setItem(TOKEN_STORAGE, token);
}

async function call<T>(path: string, init?: RequestInit, password?: string): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body) headers["Content-Type"] = "application/json";
  const token = getAccessToken();
  if (password) headers["X-Access-Key"] = encodeURIComponent(password);
  else if (token) headers["X-Access-Token"] = token;
  let res: Response;
  try {
    res = await fetch(DOWNLOADER_API + path, {
      ...init,
      headers,
      cache: "no-store",
    });
  } catch {
    throw new Error("Could not reach the download server. Check your connection and try again.");
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok) {
    const msg = (data as { error?: string } | null)?.error;
    const Failure = res.status === 401 ? AccessDeniedError : Error;
    throw new Failure(msg || `The download server returned ${res.status}.`);
  }
  return data as T;
}

export const getHealth = () => call<ServerHealth>("/health");

export const extract = (url: string) =>
  call<ExtractResult>("/extract", { method: "POST", body: JSON.stringify({ url }) });

export const startJob = (url: string, option: string) =>
  call<JobStatus>("/jobs", { method: "POST", body: JSON.stringify({ url, option }) });

export const jobStatus = (id: string) => call<JobStatus>(`/jobs/${id}`);

export const cancelJob = (id: string) => call<JobStatus>(`/jobs/${id}`, { method: "DELETE" });

/** Direct link to the finished file; the server sends Content-Disposition. */
export const jobFileUrl = (id: string) => `${DOWNLOADER_API}/jobs/${id}/file`;

export function formatBytes(n?: number): string {
  if (!n || n <= 0) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
}

export function formatDuration(seconds?: number): string {
  if (!seconds || seconds <= 0) return "";
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}
