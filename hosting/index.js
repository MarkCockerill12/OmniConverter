/**
 * Serves the large files Omni's pages load: FFmpeg and common fonts come straight
 * from the uploaded folder. Less common fonts are fetched here and cached, so a
 * visitor's browser never contacts a third party.
 */
const FONT = /^\/fonts\/([a-z0-9][a-z0-9-]{0,60})\/((?:latin|latin-ext|cyrillic|greek|vietnamese)-[1-9]00-(?:normal|italic)\.ttf)$/;
const YEAR = 31_536_000;

const reply = (body, status, seconds) => new Response(body, {
  status,
  headers: {
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": `public, max-age=${seconds}`,
    "Content-Type": status === 200 ? "font/ttf" : "text/plain",
  },
});

export default {
  async fetch(request) {
    const font = new URL(request.url).pathname.match(FONT);
    if (!font || (request.method !== "GET" && request.method !== "HEAD")) return reply("Not found", 404, 3600);
    const found = await fetch(`https://cdn.jsdelivr.net/fontsource/fonts/${font[1]}@latest/${font[2]}`, {
      cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": YEAR, 404: 86_400, "500-599": 0 } },
    });
    if (found.ok) return reply(found.body, 200, YEAR);
    return found.status === 404 ? reply("Not found", 404, 86_400) : reply("Unavailable", 502, 0);
  },
};
