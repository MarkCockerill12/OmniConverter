/// <reference lib="webworker" />

import { FFmpeg } from '@ffmpeg/ffmpeg';
import { hostedFile } from '../lib/file-host';

/**
 * Loads the FFmpeg.wasm cores from the project's file host. They are only
 * fetched when a job needs one, then kept in the browser.
 *
 * `single` runs anywhere. `threaded` is several times faster at H.264 but needs
 * a cross-origin isolated page.
 */
export type CoreKind = 'single' | 'threaded';

/** Folder on the file host; a new version needs a new folder (see hosting/files.sh). */
const CORE_PATH = 'ffmpeg/0.12.6';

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

async function fileURL(path: string, type: string) {
  const file = await hostedFile(path);
  if (!file) throw new Error(`${path} is missing from the file host`);
  // Stored gzipped: the host takes files up to 25 MB.
  const body = path.endsWith('.gz') ? file.stream().pipeThrough(new DecompressionStream('gzip')) : file;
  return URL.createObjectURL(new Blob([await new Response(body).arrayBuffer()], { type }));
}

async function download(kind: CoreKind): Promise<CoreFiles> {
  const base = `${CORE_PATH}/${kind}`;
  const [coreURL, wasmURL, workerURL] = await Promise.all([
    fileURL(`${base}/ffmpeg-core.js`, 'text/javascript'),
    fileURL(`${base}/ffmpeg-core.wasm.gz`, 'application/wasm'),
    kind === 'threaded' ? fileURL(`${base}/ffmpeg-core.worker.js`, 'text/javascript') : undefined,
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
  let files = downloaded[kind];
  if (!files) {
    self.postMessage({ type: 'LOG', message: `FFmpeg: loading the ${kind} core...` });
    try {
      files = await download(kind).catch(() => download(kind));
    } catch (error) {
      console.warn('FFmpeg download failed', error);
      throw new Error('The video engine could not be downloaded. Check your connection and try again.', { cause: error });
    }
    downloaded[kind] = files;
  }
  return start(files, events);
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
