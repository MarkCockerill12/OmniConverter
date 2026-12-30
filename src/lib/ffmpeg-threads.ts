/**
 * Threads for the H.264 encoder. The core has a fixed pool of 32 that decoding,
 * filtering and encoding all draw from; at 8 each it deadlocks or crashes, and
 * beyond 4 the gain is marginal.
 */
export const FFMPEG_THREADS = 4;

/**
 * Threads need shared memory, which browsers only grant to cross-origin
 * isolated pages (see the headers in next.config.mjs). The core also reserves
 * 1 GB up front, so small devices stay on the single-threaded one.
 */
export function canUseThreads() {
  const scope = globalThis as typeof globalThis & { crossOriginIsolated?: boolean };
  if (!scope.crossOriginIsolated || typeof SharedArrayBuffer === "undefined" || typeof navigator === "undefined") return false;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
  return (navigator.hardwareConcurrency || 1) >= FFMPEG_THREADS && memory >= 4;
}
