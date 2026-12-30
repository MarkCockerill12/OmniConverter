/// <reference lib="webworker" />

import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';

/**
 * Loads the FFmpeg.wasm cores. They are streamed from a CDN (with fallbacks)
 * so the app bundle stays small; everything then runs locally.
 *
 * `single` runs anywhere and is loaded up front. `threaded` is several times
 * faster at H.264 but needs a cross-origin isolated page, so it is only
 * fetched when a job can use it.
 */
export type CoreKind = 'single' | 'threaded';

const CORE_CDNS: Record<CoreKind, string[]> = {
  single: [
    'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd',
    'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd',
    'https://cdnjs.cloudflare.com/ajax/libs/ffmpeg-core/0.12.6',
  ],
  threaded: [
    'https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.6/dist/umd',
    'https://unpkg.com/@ffmpeg/core-mt@0.12.6/dist/umd',
  ],
};

/** The core has hung if starting it takes longer than this once downloaded. */
const START_TIMEOUT_MS = 60_000;

interface CoreEvents {
  onProgress: (progress: number) => void;
  onLog: (message: string) => void;
}

type CoreFiles = { coreURL: string; wasmURL: string; workerURL?: string };

const loading: Partial<Record<CoreKind, Promise<FFmpeg>>> = {};
/** Downloaded files are kept, so a released core restarts without the network. */
const downloaded: Partial<Record<CoreKind, CoreFiles>> = {};

async function download(kind: CoreKind, baseURL: string): Promise<CoreFiles> {
  const [coreURL, wasmURL, workerURL] = await Promise.all([
    toBlobURL(`${baseURL}/ffmpeg-core.js`, 'text/javascript'),
    toBlobURL(`${baseURL}/ffmpeg-core.wasm`, 'application/wasm'),
    kind === 'threaded' ? toBlobURL(`${baseURL}/ffmpeg-core.worker.js`, 'text/javascript') : undefined,
  ]);
  return { coreURL, wasmURL, workerURL };
}

async function start(files: CoreFiles, events: CoreEvents) {
  const instance = new FFmpeg();
  instance.on('progress', ({ progress }) => events.onProgress(progress));
  instance.on('log', ({ message }) => events.onLog(message));
  const timer = setTimeout(() => instance.terminate(), START_TIMEOUT_MS);
  try {
    await instance.load(files);
    return instance;
  } catch (error) {
    instance.terminate();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function loadCore(kind: CoreKind, events: CoreEvents) {
  const known = downloaded[kind];
  if (known) return start(known, events);
  let lastError: unknown;
  for (const baseURL of CORE_CDNS[kind]) {
    try {
      self.postMessage({ type: 'LOG', message: `FFmpeg: loading ${kind} core from ${baseURL}...` });
      const files = await download(kind, baseURL);
      const instance = await start(files, events);
      downloaded[kind] = files;
      return instance;
    } catch (error) {
      lastError = error;
      console.warn(`Failed to load FFmpeg core from ${baseURL}, trying next...`);
    }
  }
  throw new Error(`All FFmpeg CDNs failed to load. ${lastError ?? ''}`);
}

/** Returns the running core of this kind, starting it if needed. */
export function acquireCore(kind: CoreKind, events: CoreEvents): Promise<FFmpeg> {
  return (loading[kind] ??= loadCore(kind, events).catch((error) => {
    delete loading[kind];
    throw error;
  }));
}

/** Stops a core and frees its memory; the next acquire starts a fresh one. */
export async function releaseCore(kind: CoreKind) {
  const pending = loading[kind];
  delete loading[kind];
  try { (await pending)?.terminate(); } catch { /* never started */ }
}
