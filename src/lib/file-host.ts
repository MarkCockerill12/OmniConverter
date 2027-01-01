/**
 * The app's large files (FFmpeg cores, PDF fonts) live on the project's own
 * Cloudflare Worker, see hosting/. Each is downloaded when first needed and then
 * kept in the browser, so a device fetches it once. Works in pages and workers.
 */
const FILE_HOST = (
  process.env.NEXT_PUBLIC_FILE_HOST || "https://omni-files.omni-convert-proxy.workers.dev"
).replace(/\/+$/, "");

const CACHE_NAME = "omni-files-v1";

/** Private windows and full disks can refuse storage; the app works without it. */
async function openCache(): Promise<Cache | null> {
  try { return await caches.open(CACHE_NAME); } catch { return null; }
}

/** Fetches a hosted file, or null when the host does not have it. */
export async function hostedFile(path: string): Promise<Blob | null> {
  const url = `${FILE_HOST}/${path}`;
  const cache = await openCache();
  const kept = await cache?.match(url).catch(() => undefined);
  if (kept) return kept.blob();

  const response = await fetch(url, { mode: "cors", credentials: "omit" });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${path}: the file host answered ${response.status}`);
  const blob = await response.blob();
  // Stored only after the whole file arrived, so a dropped connection is not kept.
  const type = response.headers.get("Content-Type") ?? "application/octet-stream";
  await cache?.put(url, new Response(blob, { headers: { "Content-Type": type } })).catch(() => {});
  return blob;
}
