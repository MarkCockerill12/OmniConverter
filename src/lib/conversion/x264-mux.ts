import type { EncodedPacket, InputAudioTrack } from "mediabunny";
import type { EditOptions } from "@/lib/formats";
import { pcmShapeFor } from "@/lib/compression";
import { buildOutputFormat, OUTPUT_MIME } from "./fast-media";
import type { EncodedPart } from "./x264-types";

/** Puts encoded video parts and their sound into one file. */

export interface Soundtrack {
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
  if (!config) throw new Error("The audio track cannot be read.");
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
  return { packets, config, bytes };
}

/** The sound as AAC packets: untouched when it may stay, re-encoded otherwise. */
export async function prepareAudio(
  file: File,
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
    if (options.copyAudio && track.codec === "aac") return await readPackets(track, range.start, range.end);

    const bitrate = (parseInt(options.audioBitrate || "128k", 10) || 128) * 1000;
    let encoded: Blob;
    if (!needsFilters(options) && (await track.canDecode()) && (await mb.canEncodeAudio("aac", { bitrate }))) {
      const output = new mb.Output({ format: new mb.Mp4OutputFormat(), target: new mb.BufferTarget() });
      const { sampleRate } = options.compression ? pcmShapeFor("m4a", options.compression) : { sampleRate: undefined };
      const conversion = await mb.Conversion.init({
        input, output, video: { discard: true }, trim: range, showWarnings: false,
        audio: {
          codec: "aac", quality: new mb.Quality({ bitrate }), forceTranscode: true,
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
  const sps = parts[0].sps.slice();
  for (const part of parts) {
    const same = part.sps.length === sps.length && part.sps.every((byte, i) => i === 3 || byte === sps[i]) &&
      part.pps.length === parts[0].pps.length && part.pps.every((byte, i) => byte === parts[0].pps[i]);
    if (!same) throw new Error("The encoded parts do not match.");
    sps[3] = Math.max(sps[3], part.sps[3]);
  }
  return { sps, pps: parts[0].pps };
}

function avcConfig(sps: Uint8Array, pps: Uint8Array) {
  return new Uint8Array([
    1, sps[1], sps[2], sps[3], 0xff, 0xe1, sps.length >> 8, sps.length & 255, ...sps,
    1, pps.length >> 8, pps.length & 255, ...pps,
    // High profile: 4:2:0, 8 bits, no extensions.
    0xfd, 0xf8, 0xf8, 0,
  ]);
}

export async function muxParts(target: string, parts: EncodedPart[], audio: Soundtrack | null, clip: { width: number; height: number; end: number }) {
  const mb = await import("mediabunny");
  const output = new mb.Output({ format: await buildOutputFormat(target), target: new mb.BufferTarget() });
  const video = new mb.EncodedVideoPacketSource("avc");
  output.addVideoTrack(video);
  const sound = audio ? new mb.EncodedAudioPacketSource("aac") : null;
  if (sound) output.addAudioTrack(sound);
  await output.start();

  const { sps, pps } = commonHeaders(parts);
  const hex = (byte: number) => byte.toString(16).padStart(2, "0");
  const decoderConfig: VideoDecoderConfig = {
    codec: `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`,
    codedWidth: clip.width, codedHeight: clip.height, description: avcConfig(sps, pps),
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
