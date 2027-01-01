import type { FFmpeg } from '@ffmpeg/ffmpeg';
import { buildArgs, videoFilters, type TranscodeOptions } from './ffmpeg-args';
import { FFMPEG_THREADS } from '@/lib/ffmpeg-threads';
import type { SourceColor } from './ffmpeg-color';

/**
 * Encodes H.264 into a size limit at the best quality that fits.
 *
 * The resolution that looks best at a given bitrate depends on the footage: a
 * shooter can look best at 540p where a calm game wants 1080p. So short samples
 * are encoded at a few sizes and the most faithful one (SSIM) wins. The clip is
 * then encoded in two passes, and the second is repeated if the file misses.
 */

/** What the worker lends to this module. */
export interface SizeJob {
  instance: FFmpeg;
  threaded: boolean;
  inputName: string;
  inputBytes: number;
  outputName: string;
  targetFormat: string;
  options: TranscodeOptions;
  source?: SourceColor;
  /** Assigns the next part of the progress bar. */
  span: (from: number, to: number) => void;
  /** Runs FFmpeg and throws when it reports failure. */
  run: (args: string[]) => Promise<void>;
  /** Log lines of the last run. */
  log: () => string[];
  note: (message: string) => void;
}

const MB = 1024 * 1024;
/** Share of the limit to aim for: 9.9 MB out of 10. */
const AIM = 0.99;
/** A result this close to the aim is not worth another pass. */
const CLOSE_ENOUGH = 0.985;
const MAX_CORRECTIONS = 2;
/** More bytes than this multiple of an unmeasured source only inflate it. */
const MAX_GROWTH = 3;

async function remove(instance: FFmpeg, names: string[]) {
  for (const name of names) {
    try { await instance.deleteFile(name); } catch { /* never written */ }
  }
}

const passFiles = (log: string) => [`${log}-0.log`, `${log}-0.log.mbtree`];

/** Tries sizes around the planner's guess and returns the one closest to the source. */
async function pickResolution(job: SizeJob): Promise<string | undefined> {
  const { instance, inputName, outputName, options, source, run } = job;
  const trial = options.sizeTrial;
  if (!trial || trial.sizes.length < 2 || !options.videoBitrate) return undefined;

  const sample = `${outputName}.sample.mp4`;
  const attempt = `${outputName}.trial.mp4`;
  const log = `${outputName}.trial`;
  // Several inputs share the core's fixed thread pool, so each gets few.
  const lean = job.threaded ? ['-threads', '2'] : [];
  const threads = job.threaded ? ['-threads', String(FFMPEG_THREADS)] : [];
  const graph = job.threaded ? ['-filter_complex_threads', '2'] : [];
  const scaleTo = (size: string) => `scale=${size.replace('x', ':')}:flags=lanczos`;

  try {
    job.span(0, 6);
    const edits = videoFilters({ ...options, resolution: undefined, maxShortSide: undefined, scalePercent: undefined, fps: undefined }, 'mp4', source);
    const chain = [...edits, `fps=${trial.fps}`, scaleTo(trial.sizes[0]), 'setsar=1', 'format=yuv420p', 'setpts=PTS-STARTPTS'].join(',');
    const parts = trial.starts.map((_, i) => `[${i}:v:0]${chain}[v${i}]`).join(';');
    const joined = `${trial.starts.map((_, i) => `[v${i}]`).join('')}concat=n=${trial.starts.length}:v=1:a=0[v]`;
    await run([
      ...graph, ...trial.starts.flatMap((at) => [...lean, '-ss', at.toFixed(3), '-t', trial.length.toFixed(3), '-i', inputName]),
      '-filter_complex', `${parts};${joined}`, '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '8', ...threads, '-y', sample,
    ]);

    const scores = new Map<number, number>();
    const score = async (index: number) => {
      const known = scores.get(index);
      if (known !== undefined) return known;
      if (index < 0 || index >= trial.sizes.length) return -1;
      const from = 6 + Math.min(scores.size, 3) * 6;
      job.span(from, from + 6);
      const rate = options.videoBitrate as number;
      for (const pass of ['1', '2']) {
        await run([
          ...lean, '-i', sample, ...(job.threaded ? ['-filter_threads', '2'] : []), '-vf', scaleTo(trial.sizes[index]),
          '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', String(rate), '-maxrate', String(rate * 2), '-bufsize', String(rate * 4),
          ...threads, '-pass', pass, '-passlogfile', log, '-y', attempt,
        ]);
      }
      await run([
        ...graph, ...lean, '-i', attempt, ...lean, '-i', sample,
        '-filter_complex', `[0:v]${scaleTo(trial.sizes[0])}[a];[a][1:v]ssim`, '-f', 'null', '-',
      ]);
      const value = Number([...job.log()].reverse().find((line) => /SSIM Y:/.test(line))?.match(/SSIM Y:([\d.]+)/)?.[1]);
      if (!value) throw new Error('no SSIM score');
      scores.set(index, value);
      return value;
    };

    // Quality has a single peak over size, so walk uphill from the guess.
    let best = Math.max(0, trial.sizes.indexOf(options.resolution ?? trial.sizes[0]));
    await score(best);
    for (const step of [-1, 1]) {
      const start = best;
      while ((await score(best + step)) > (await score(best))) best += step;
      if (best !== start) break;
    }
    job.note(`FFmpeg: size trial ${[...scores].map(([i, v]) => `${trial.sizes[i]}=${v.toFixed(4)}`).join(' ')}, using ${trial.sizes[best]}`);
    return trial.sizes[best];
  } finally {
    await remove(instance, [sample, attempt, ...passFiles(log)]);
  }
}

/** Runs the whole job and returns the bytes of the best file under the limit. */
export async function encodeToSize(job: SizeJob, finalise: (args: string[]) => string[]): Promise<Uint8Array> {
  const { instance, inputName, outputName, targetFormat, source, run } = job;
  let options = job.options;
  // Without a verdict the planner's guess stands. A dead core also fails the next run, which reports it.
  const resolution = await pickResolution(job).catch((error) => {
    job.note(`FFmpeg: size trial skipped (${error})`);
    return undefined;
  });
  // Chosen from the exact source shape, so the size never needs bars.
  if (resolution) options = { ...options, resolution, maxShortSide: undefined };

  const limit = (options.targetSizeMB as number) * MB;
  const aim = Math.min(limit * AIM, options.sizeTarget ?? job.inputBytes * MAX_GROWTH);
  const log = `${outputName}.stats`;
  let rate = options.videoBitrate as number;
  const command = (pass: '1' | '2') => {
    const args = finalise(buildArgs(inputName, outputName, targetFormat, { ...options, videoBitrate: rate }, source));
    return [...args.slice(0, -1), ...(pass === '1' ? ['-an'] : []), '-pass', pass, '-passlogfile', log, '-y', outputName];
  };

  let best: Uint8Array | undefined;
  try {
    // Pass 1 goes through the real container: the null muxer drops duplicate
    // frames, and x264 aborts when pass 2 sees more frames than pass 1 did.
    job.span(30, 50);
    await run(command('1'));
    let previous = 0;
    for (let attempt = 0; ; attempt++) {
      job.span(50 + attempt * 20, attempt ? 70 + attempt * 15 : 95);
      await run(command('2'));
      const data = await instance.readFile(outputName) as Uint8Array;
      const size = data.length;
      job.note(`FFmpeg: ${(size / MB).toFixed(2)} MB at ${Math.round(rate / 1000)} kbps, aiming for ${(aim / MB).toFixed(2)} MB`);
      // An oversized file is only kept while there is nothing better.
      if (!best || (size <= limit ? best.length > limit || size > best.length : size < best.length)) best = data;
      const fits = size <= limit;
      if (attempt >= MAX_CORRECTIONS || (fits && size >= aim * CLOSE_ENOUGH)) break;
      // The picture is as good as it gets when more bits went unused.
      if (fits && previous && previous < size * 1.02 && previous <= size) break;
      const fixed = Math.min(options.fixedBytes ?? 0, size * 0.9);
      rate = Math.max(50_000, Math.round(rate * Math.max(0.2, Math.min(4, (aim - fixed) / (size - fixed)))));
      previous = size;
    }
    return best;
  } finally {
    await remove(instance, passFiles(log));
  }
}
