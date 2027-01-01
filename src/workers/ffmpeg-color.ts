import type { TranscodeOptions } from './ffmpeg-args';

/** Colour edits for FFmpeg, matched to the CSS filters the editor previews with. */

/** How a clip stores its colours, in FFmpeg's own names. */
export interface SourceColor {
  height: number;
  matrix: 'bt601' | 'bt709' | 'bt2020';
  /** Primaries and transfer worth keeping; only wide-gamut and HDR clips have them. */
  primaries?: string;
  transfer?: string;
}

/** Untagged video is read as BT.709 from this height up, as browsers and players do. */
const HD_HEIGHT = 720;

/** Reads the colour layout from the stream line FFmpeg logs, e.g. `yuv420p(tv, bt709), 1280x720`. */
export function parseSourceColor(log: string[]): SourceColor | undefined {
  const line = log.find((entry) => /Stream #.*Video:/.test(entry));
  const size = line?.match(/, (\d{2,5})x(\d{2,5})/);
  // Pictures are always BT.601, which is what FFmpeg assumes by itself.
  if (!line || !size || /Video: (webp|mjpeg|png|bmp|tiff|gif)/.test(line)) return undefined;
  const height = Number(size[2]);
  const tags = line.match(/yuv\w*\(([^)]*)\)/)?.[1] ?? '';
  if (/bt2020/.test(tags)) {
    const [, primaries, transfer] = tags.match(/bt2020\w*\/([\w-]+)\/([\w-]+)/) ?? [];
    return { height, matrix: 'bt2020', primaries: primaries ?? 'bt2020', transfer: transfer ?? 'bt2020-10' };
  }
  if (/bt709/.test(tags.split('/')[0])) return { height, matrix: 'bt709' };
  if (/bt470bg|smpte170m/.test(tags.split('/')[0])) return { height, matrix: 'bt601' };
  return { height, matrix: height >= HD_HEIGHT ? 'bt709' : 'bt601' };
}

/** Brightness, contrast, saturation and greyscale, in the order CSS applies them. */
export function colorFilters(options: TranscodeOptions) {
  const filters: string[] = [];
  const brightness = (options.brightness ?? 100) / 100;
  const contrast = (options.contrast ?? 100) / 100;
  // FFmpeg's `eq` shifts brightness where CSS scales it, so the curve is spelled out.
  if (brightness !== 1 || contrast !== 1) {
    const curve = `'clip((min(val*${brightness},255)-127.5)*${contrast}+127.5,0,255)'`;
    filters.push(`lutrgb=r=${curve}:g=${curve}:b=${curve}`);
  }
  const s = options.grayscale ? 0 : (options.saturation ?? 100) / 100;
  if (s !== 1) {
    const weights = { r: 0.213, g: 0.715, b: 0.072 };
    const rows = (['r', 'g', 'b'] as const).flatMap((out) => (['r', 'g', 'b'] as const).map(
      (from) => `${out}${from}=${(weights[from] * (1 - s) + (out === from ? s : 0)).toFixed(4)}`
    ));
    filters.push(`colorchannelmixer=${rows.join(':')}`);
  }
  return filters;
}

/** Turns the clip into RGB with its own matrix, where the edits above are done. */
export function toRgb(source: SourceColor | undefined) {
  return source ? [`scale=in_color_matrix=${source.matrix}`, 'format=gbrp'] : [];
}

function outputMatrix(options: TranscodeOptions, source: SourceColor | undefined) {
  if (source?.matrix === 'bt2020') return 'bt2020';
  const height = Number(options.resolution?.split('x')[1]) || source?.height || 0;
  return height >= HD_HEIGHT ? 'bt709' : 'bt601';
}

/** Returns edited video to the YUV layout players expect. */
export function fromRgb(options: TranscodeOptions, source: SourceColor | undefined) {
  return [`scale=out_color_matrix=${outputMatrix(options, source)}:out_range=tv`, 'format=yuv420p'];
}

/** Labels edited video, so players do not have to guess its matrix from its size. */
export function colorTags(options: TranscodeOptions, source: SourceColor | undefined) {
  const matrix = outputMatrix(options, source);
  const [space, primaries, transfer] = matrix === 'bt2020'
    ? ['bt2020nc', source?.primaries ?? 'bt2020', source?.transfer ?? 'bt2020-10']
    : matrix === 'bt709' ? ['bt709', 'bt709', 'bt709'] : ['smpte170m', 'smpte170m', 'smpte170m'];
  return ['-colorspace', space, '-color_primaries', primaries, '-color_trc', transfer, '-color_range', 'tv'];
}
