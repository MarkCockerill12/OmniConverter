import type { AudioCodec, EncodedPacket, InputAudioTrack } from "mediabunny";
import type { EditOptions } from "@/lib/formats";
import { pcmShapeFor } from "@/lib/compression";
import { buildOutputFormat, OUTPUT_MIME } from "./fast-media";
import type { Codec, EncodedPart } from "./encode-types";

/** Puts encoded video parts and their sound into one file. */

export interface Soundtrack {
  codec: AudioCodec;
  packets: EncodedPacket[];
  config: AudioDecoderConfig;
  bytes: number;
}

/** Audio work the browser has no encoder settings for. */
function needsFilters(o: EditOptions) {
  return !!((o.speed && o.speed !== 1) || (o.volume ?? 100) !== 100 || o.fadeIn || o.fadeOut || o.normalize);
}

async function readPackets(track: InputAudioTrack, start: number, end: number): Promise<Soundtrack> {
  const mb = await import("mediabunny");
  const config = await track.getDecoderConfig();
  if (!config || !track.codec) throw new Error("The audio track cannot be read.");
  const packets: EncodedPacket[] = [];
  let bytes = 0;
  for await (const packet of new mb.EncodedPacketSink(track).packets()) {
    const time = packet.timestamp - start;
    if (packet.timestamp >= end) break;
    // Packets that end before the start only prime the decoder.
    if (time + packet.duration <= 1e-4) continue;
    packets.push(packet.clone({ timestamp: Math.max(0, time) }));
    bytes += packet.byteLength;
  }
  return { codec: track.codec, packets, config, bytes };
}

/** The sound as AAC packets, or Opus beside VP9: untouched when it may stay, re-encoded otherwise. */
export async function prepareAudio(
  file: File,
  video: Codec,
  options: EditOptions,
  range: { start: number; end: number },
  encodeWithFfmpeg: (options: EditOptions) => Promise<Blob>
): Promise<Soundtrack | null> {
  if (options.mute) return null;
  const mb = await import("mediabunny");
  const open = (blob: Blob) => new mb.Input({ source: new mb.BlobSource(blob), formats: mb.ALL_FORMATS });
  const input = open(file);
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) return null;
    const codec = video === "vp9" ? "opus" : "aac";
    const keeps = video === "vp9" ? ["opus", "vorbis"] : ["aac"];
    if (options.copyAudio && keeps.includes(track.codec ?? "")) return await readPackets(track, range.start, range.end);

    const bitrate = (parseInt(options.audioBitrate || "128k", 10) || 128) * 1000;
    let encoded: Blob;
    if (!needsFilters(options) && (await track.canDecode()) && (await mb.canEncodeAudio(codec, { bitrate }))) {
      const output = new mb.Output({ format: codec === "opus" ? new mb.WebMOutputFormat() : new mb.Mp4OutputFormat(), target: new mb.BufferTarget() });
      const { sampleRate } = codec === "aac" && options.compression ? pcmShapeFor("m4a", options.compression) : { sampleRate: undefined };
      const conversion = await mb.Conversion.init({
        input, output, video: { discard: true }, trim: range, showWarnings: false,
        audio: {
          codec, quality: new mb.Quality({ bitrate }), forceTranscode: true,
          ...(options.mono ? { numberOfChannels: 1 } : {}), ...(sampleRate ? { sampleRate } : {}),
        },
      });
      if (!conversion.isValid) throw new Error("The audio cannot be converted.");
      await conversion.execute();
      encoded = new Blob([(output.target as { buffer: ArrayBuffer | null }).buffer as ArrayBuffer]);
    } else {
      encoded = await encodeWithFfmpeg({
        trimStart: range.start || undefined, trimEnd: range.end, clipDuration: options.clipDuration,
        speed: options.speed, volume: options.volume, fadeIn: options.fadeIn, fadeOut: options.fadeOut,
        normalize: options.normalize, mono: options.mono, audioBitrate: options.audioBitrate || "128k",
      });
    }
    const result = open(encoded);
    try {
      const made = await result.getPrimaryAudioTrack();
      return made ? await readPackets(made, 0, Infinity) : null;
    } finally {
      result.dispose();
    }
  } finally {
    input.dispose();
  }
}

/** Parts may only differ in the level byte, which follows each part's own bitrate. */
function commonHeaders(parts: EncodedPart[]) {
  const headers = parts.map(({ sps, pps }) => {
    if (!sps || !pps) throw new Error("The stream headers are missing.");
    return { sps, pps };
  });
  const sps = headers[0].sps.slice();
  const pps = headers[0].pps;
  for (const part of headers) {
    const same = part.sps.length === sps.length && part.sps.every((byte, i) => i === 3 || byte === sps[i]) &&
      part.pps.length === pps.length && part.pps.every((byte, i) => byte === pps[i]);
    if (!same) throw new Error("The encoded parts do not match.");
    sps[3] = Math.max(sps[3], part.sps[3]);
  }
  return { sps, pps };
}

function avcConfig(sps: Uint8Array, pps: Uint8Array) {
  return new Uint8Array([
    1, sps[1], sps[2], sps[3], 0xff, 0xe1, sps.length >> 8, sps.length & 255, ...sps,
    1, pps.length >> 8, pps.length & 255, ...pps,
    // High profile: 4:2:0, 8 bits, no extensions.
    0xfd, 0xf8, 0xf8, 0,
  ]);
}

interface Clip {
  width: number;
  height: number;
  fps: number;
  end: number;
}

const hex = (byte: number) => byte.toString(16).padStart(2, "0");

/** VP9 levels by the luma samples a second and the picture size they allow. */
const VP9_LEVELS: [level: number, rate: number, size: number][] = [
  [31, 36_864_000, 983_040], [40, 83_558_400, 2_228_224], [41, 160_432_128, 2_228_224],
  [50, 311_951_360, 8_912_896], [51, 588_251_136, 8_912_896], [52, 1_176_502_272, 8_912_896],
];

/** How players are told to set up their decoder. */
function streamConfig(codec: Codec, parts: EncodedPart[], { width, height, fps }: Clip): Pick<VideoDecoderConfig, "codec" | "description"> {
  if (codec === "vp9") {
    const size = width * height;
    const level = VP9_LEVELS.find(([, rate, most]) => size * fps <= rate && size <= most)?.[0] ?? 62;
    return { codec: `vp09.00.${level}.08` };
  }
  const { sps, pps } = commonHeaders(parts);
  return { codec: `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`, description: avcConfig(sps, pps) };
}

export async function muxParts(target: string, codec: Codec, parts: EncodedPart[], audio: Soundtrack | null, clip: Clip) {
  const mb = await import("mediabunny");
  const output = new mb.Output({ format: await buildOutputFormat(target), target: new mb.BufferTarget() });
  const video = new mb.EncodedVideoPacketSource(codec === "vp9" ? "vp9" : "avc");
  output.addVideoTrack(video);
  const sound = audio ? new mb.EncodedAudioPacketSource(audio.codec) : null;
  if (sound) output.addAudioTrack(sound);
  await output.start();

  const decoderConfig: VideoDecoderConfig = {
    ...streamConfig(codec, parts, clip), codedWidth: clip.width, codedHeight: clip.height,
    colorSpace: { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false },
  };

  // A frame stays up until the next one shown, across parts too.
  const order = parts.flatMap((part) => part.times).sort((a, b) => a - b);
  const until = new Map(order.map((time, i) => [time, order[i + 1] ?? Math.max(clip.end, time + 0.001)]));

  const addVideo = async () => {
    let first = true;
    for (const part of parts) {
      let at = 0;
      for (let i = 0; i < part.sizes.length; i++) {
        const time = part.times[i];
        const packet = new mb.EncodedPacket(part.data.subarray(at, at + part.sizes[i]), part.keys[i] ? "key" : "delta", time, (until.get(time) as number) - time);
        await video.add(packet, first ? { decoderConfig } : undefined);
        first = false;
        at += part.sizes[i];
      }
    }
    video.close();
  };
  const addAudio = async () => {
    if (!audio || !sound) return;
    for (const [i, packet] of audio.packets.entries()) await sound.add(packet, i ? undefined : { decoderConfig: audio.config });
    sound.close();
  };
  await Promise.all([addVideo(), addAudio()]);
  await output.finalize();
  const buffer = (output.target as { buffer: ArrayBuffer | null }).buffer;
  if (!buffer) throw new Error("No output was produced.");
  return new Blob([buffer], { type: OUTPUT_MIME[target] });
}
