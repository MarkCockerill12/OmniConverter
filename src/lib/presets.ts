import { PRESETS, type EditOptions, type Preset } from "./formats";

/** Settings that compete to decide the output size; only one may be in charge. */
export const NO_RATE_CONTROL: Partial<EditOptions> = { targetSizeMB: undefined, videoBitrate: undefined, compression: undefined };

const RATE_KEYS = Object.keys(NO_RATE_CONTROL) as (keyof EditOptions)[];

function matches(preset: Preset, options: EditOptions, target: string) {
  if (preset.target !== target.toUpperCase()) return false;
  const keys = new Set([...RATE_KEYS, ...(Object.keys(preset.options) as (keyof EditOptions)[])]);
  return [...keys].every((key) => options[key] === preset.options[key]);
}

/** The preset the current settings amount to; changing one of them by hand ends it. */
export function findActivePreset(options: EditOptions, target: string): Preset | undefined {
  return PRESETS.find((preset) => matches(preset, options, target));
}

/** Removes what a preset set, keeping unrelated edits such as trims and filters. */
export function withoutPreset(options: EditOptions, preset: Preset | undefined): EditOptions {
  const next = { ...options, ...NO_RATE_CONTROL };
  for (const key of Object.keys(preset?.options ?? {}) as (keyof EditOptions)[]) delete next[key];
  return next;
}
