/// <reference lib="webworker" />

import type { FFmpeg } from '@ffmpeg/ffmpeg';
import { canUseThreads } from '@/lib/ffmpeg-threads';
import { buildArgs, H264_TARGET, usesTwoPasses, videoFilters, withThreads, type TranscodeOptions } from './ffmpeg-args';
import { colorFilters, parseSourceColor, type SourceColor } from './ffmpeg-color';
import { encodeToSize } from './ffmpeg-size';
import { acquireCore, releaseCore, type CoreKind } from './ffmpeg-core';

/**
 * Media Worker
 * Turns conversion requests into FFmpeg.wasm runs, one at a time.
 *
 * This is the fallback engine: the main thread prefers canvas and WebCodecs and
 * only reaches here for filter-graph work (colour keying, GIF palettes, speed
 * changes) or codecs the platform cannot handle.
 */

const MIME_TYPES: Record<string, string> = {
  mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
  flac: 'audio/flac', m4a: 'audio/mp4', gif: 'image/gif', webp: 'image/webp',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', bmp: 'image/bmp', tiff: 'image/tiff',
};

const isLowRam = (((navigator as any).deviceMemory as number) || 8) < 4;

/** Silence this long means the threads have deadlocked; a working core reports constantly. */
const STALL_MS = 45_000;
/** Fresh starts a job gets after its core crashes. */
const CRASH_RETRIES = 3;
/** The threaded core holds 1 GB, so it is let go when no job needs it. */
const IDLE_RELEASE_MS = 60_000;

/** Cleared for the session once the threaded core has crashed or hung. */
let threadsWork = canUseThreads();
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let lastSign = 0;
let activeFileId: string | null = null;
/** Slice of the progress bar the running pass fills. */
let progressSpan = { from: 0, to: 100 };
let logTail: string[] = [];
/** Jobs are serialised: one FFmpeg instance cannot run two graphs at once. */
let queue: Promise<unknown> = Promise.resolve();

/** Picks the most useful line out of the FFmpeg log tail. */
function describeFailure(fallback: string) {
  const meaningful = [...logTail].reverse().find((line) =>
    /error|invalid|does not contain any stream|unable to find|no such file|unsupported|failed/i.test(line)
  );
  return meaningful ? meaningful.replace(/^\[[^\]]+\]\s*/, '').trim().slice(0, 180) : fallback;
}

const coreEvents = {
  onProgress(progress: number) {
    lastSign = Date.now();
    if (activeFileId === null) return;
    const share = Math.min(1, Math.max(0, progress));
    self.postMessage({ type: 'CONVERSION_PROGRESS', fileId: activeFileId, progress: Math.round(progressSpan.from + share * (progressSpan.to - progressSpan.from)) });
  },
  onLog(message: string) {
    lastSign = Date.now();
    logTail.push(message);
    if (logTail.length > 40) logTail.shift();
  },
};

/** FFmpeg itself reported failure, as opposed to the core breaking down. */
class ConversionError extends Error {}

/** A failed run can still leave a plausible-looking file, so the exit code decides. */
async function run(instance: FFmpeg, args: string[]) {
  if ((await instance.exec(args)) !== 0) throw new ConversionError(describeFailure('Conversion failed'));
}

/** Runs an analysis pass, then the real encode guided by its statistics. */
async function encodeTwoPass(instance: FFmpeg, args: string[], outputName: string, kind: CoreKind) {
  const log = `${outputName}.stats`;
  const common = args.slice(0, -1);
  try {
    progressSpan = { from: 0, to: 35 };
    // Pass 1 goes through the real container: the null muxer drops duplicate
    // frames, and x264 aborts when pass 2 sees more frames than pass 1 did.
    const analysed = await instance.exec([...common, '-an', '-pass', '1', '-passlogfile', log, '-y', outputName]);
    progressSpan = { from: 35, to: 100 };
    if (analysed === 0 && (await instance.exec([...common, '-pass', '2', '-passlogfile', log, '-y', outputName])) === 0) return;
    // The other core gets a go at both passes before quality is given up.
    if (kind === 'threaded') throw new ConversionError(describeFailure('Conversion failed'));
    progressSpan = { from: 0, to: 100 };
    await run(instance, [...common, '-y', outputName]);
  } finally {
    for (const name of [`${log}-0.log`, `${log}-0.log.mbtree`]) {
      try { await instance.deleteFile(name); } catch { /* never written */ }
    }
  }
}

/** Opens the file without converting it; FFmpeg logs the layout, then exits for want of an output. */
async function readSourceColor(instance: FFmpeg, inputName: string) {
  await instance.exec(['-hide_banner', '-i', inputName]);
  const source = parseSourceColor(logTail);
  logTail = [];
  return source;
}

/**
 * GIF encoding in two passes: an optimised 256-colour palette is generated
 * first, then applied with dithering. Single-pass GIF output is visibly worse.
 */
async function encodeGif(instance: FFmpeg, inputName: string, outputName: string, options: TranscodeOptions, source?: SourceColor) {
  const fps = options.fps ?? 15;
  const chain = [...videoFilters(options, 'gif', source), `fps=${fps}`].join(',');
  const paletteName = `${outputName}.palette.png`;

  const seek: string[] = [];
  if (options.trimStart) seek.push('-ss', String(options.trimStart));
  const duration: string[] = [];
  if (options.trimEnd !== undefined) {
    const length = options.trimEnd - (options.trimStart ?? 0);
    if (length > 0) duration.push('-t', String(length));
  }

  await instance.exec([...seek, '-i', inputName, ...duration, '-vf', `${chain},palettegen=stats_mode=diff`, '-y', paletteName]);
  await instance.exec([
    ...seek, '-i', inputName, '-i', paletteName, ...duration,
    '-lavfi', `${chain}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`,
    '-loop', '0', '-y', outputName,
  ]);
  try { await instance.deleteFile(paletteName); } catch { /* already gone */ }
}

interface Job { file: File; targetFormat: string; fileId: string; options?: TranscodeOptions }

/** Runs one job on the given core and returns the finished file's bytes. */
async function encodeOn(kind: CoreKind, { file, targetFormat, fileId, options = {} }: Job, attempt = 0) {
  const target = targetFormat.toLowerCase();
  const inputName = `in_${fileId}.${file.name.split('.').pop() || 'bin'}`;
  const outputName = `out_${fileId}${'_'.repeat(attempt * 7)}.${target}`;
  const instance = await acquireCore(kind, coreEvents);
  activeFileId = fileId;
  logTail = [];
  progressSpan = { from: 0, to: 100 };

  try {
    await instance.writeFile(inputName, new Uint8Array(await file.arrayBuffer()));
    const sized = !!options.targetSizeMB && usesTwoPasses(target, options);
    const source = sized || colorFilters(options).length > 0 ? await readSourceColor(instance, inputName) : undefined;
    if (target === 'gif') {
      self.postMessage({ type: 'LOG', message: 'FFmpeg: GIF palette pass' });
      await encodeGif(instance, inputName, outputName, options, source);
    } else if (sized) {
      return await encodeToSize({
        instance, threaded: kind === 'threaded', inputName, inputBytes: file.size, outputName, targetFormat, options, source,
        span: (from, to) => { progressSpan = { from, to }; },
        run: (args) => { logTail = []; return run(instance, args); },
        log: () => logTail,
        note: (message) => self.postMessage({ type: 'LOG', message }),
      }, (args) => {
        const ready = kind === 'threaded' ? withThreads(args) : args;
        self.postMessage({ type: 'LOG', message: `FFmpeg (${kind}): ffmpeg ${ready.join(' ')}` });
        return ready;
      });
    } else {
      const plain = buildArgs(inputName, outputName, targetFormat, options, source);
      const args = kind === 'threaded' ? withThreads(plain) : plain;
      self.postMessage({ type: 'LOG', message: `FFmpeg (${kind}): ffmpeg ${args.join(' ')}` });
      if (usesTwoPasses(target, options)) await encodeTwoPass(instance, args, outputName, kind);
      else await run(instance, args);
    }
    return await instance.readFile(outputName);
  } finally {
    activeFileId = null;
    // Free the virtual FS so long queues cannot exhaust WASM memory.
    for (const name of [inputName, outputName]) {
      try { await instance.deleteFile(name); } catch { /* never written, or the core is gone */ }
    }
  }
}

/**
 * Runs a job on the single-threaded core. Its VP9 encoder reads outside its
 * memory now and then, depending on where things happen to be allocated. That
 * ruins the core for later jobs too, so it is replaced, and the job tried again
 * with a longer file name to move the allocations.
 */
async function encodeSingle(job: Job) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await encodeOn('single', job, attempt);
    } catch (error) {
      const reason = String(error);
      if (!/RuntimeError|out of bounds/.test(reason)) throw error;
      await releaseCore('single');
      if (attempt >= CRASH_RETRIES || !/out of bounds/.test(reason)) throw error;
      self.postMessage({ type: 'LOG', message: `FFmpeg: restarting after a crash (${reason})` });
    }
  }
}

/** Runs a job on the threaded core, or returns null when it has to be done without threads. */
async function encodeThreaded(job: Job) {
  clearTimeout(idleTimer);
  let stalled = false;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  try {
    await acquireCore('threaded', coreEvents);
    lastSign = Date.now();
    watchdog = setInterval(() => {
      if (Date.now() - lastSign < STALL_MS) return;
      stalled = true;
      clearInterval(watchdog);
      void releaseCore('threaded');
    }, 1000);
    const data = await encodeOn('threaded', job);
    idleTimer = setTimeout(() => { void releaseCore('threaded'); }, IDLE_RELEASE_MS);
    return data;
  } catch (error) {
    // FFmpeg refusing a file says nothing about the core; anything else does.
    if (stalled || !(error instanceof ConversionError)) threadsWork = false;
    self.postMessage({ type: 'LOG', message: `FFmpeg: retrying without threads (${stalled ? 'stalled' : error})` });
    await releaseCore('threaded');
    return null;
  } finally {
    clearInterval(watchdog);
  }
}

async function transcode(job: Job) {
  const { file, targetFormat, fileId } = job;
  const target = targetFormat.toLowerCase();
  try {
    const threaded = threadsWork && H264_TARGET.test(target) ? await encodeThreaded(job) : null;
    const data = threaded ?? (await encodeSingle(job));
    const blob = new Blob([data as any], { type: MIME_TYPES[target] || 'application/octet-stream' });

    self.postMessage({
      type: 'CONVERSION_SUCCESS',
      fileId,
      output: blob,
      fileName: `${file.name.replace(/\.[^/.]+$/, '')}.${target}`,
    });
  } catch (error: any) {
    const raw = error?.message || String(error);
    const message = /FS error|ErrnoError/i.test(raw) ? describeFailure(raw) : raw;
    self.postMessage({ type: 'CONVERSION_ERROR', fileId, error: message });
  }
}

self.onmessage = (e: MessageEvent) => {
  const { type, payload } = e.data;

  if (type === 'INIT') {
    queue = queue.then(async () => {
      try {
        await acquireCore('single', coreEvents);
        self.postMessage({ type: 'INIT_SUCCESS', isLowRam });
      } catch (error: any) {
        self.postMessage({ type: 'INIT_ERROR', error: error.message || String(error) });
      }
    });
    return;
  }

  if (type === 'TRANSCODE') {
    // Queue rather than run: the main thread may dispatch several jobs at once.
    queue = queue.then(() => transcode(payload));
  }
};
