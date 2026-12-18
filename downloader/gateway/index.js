// Public front door for the yt-dlp server on the home laptop.
//
// Browser -> this Worker (workers.dev) -> Workers VPC binding -> Cloudflare
// Tunnel -> 127.0.0.1:8787 on the laptop. The laptop has no open ports and no
// public hostname; this Worker is the only way in. It adds the shared key the
// server requires and the visitor's IP for the per-visitor limits.

const ROUTES = [
  { method: "GET", re: /^\/health$/, name: "health" },
  { method: "POST", re: /^\/extract$/, name: "extract" },
  { method: "POST", re: /^\/jobs$/, name: "create" },
  { method: "GET", re: /^\/jobs\/[a-f0-9]{32}$/, name: "status" },
  { method: "DELETE", re: /^\/jobs\/[a-f0-9]{32}$/, name: "cancel" },
  { method: "GET", re: /^\/jobs\/[a-f0-9]{32}\/file$/, name: "file" },
];

// The laptop side ignores the host: the VPC service config picks the target.
const ORIGIN_BASE = "http://omni-dl.internal";
const MAX_BODY = 16 * 1024;

function allowedOrigin(origin, env) {
  if (!origin) return false;
  const list = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (list.includes(origin)) return true;
  return env.ALLOWED_ORIGIN_PATTERN ? new RegExp(env.ALLOWED_ORIGIN_PATTERN).test(origin) : false;
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers": "Content-Disposition, Content-Length",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(body, status, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const okOrigin = allowedOrigin(origin, env);
    const cors = okOrigin ? corsHeaders(origin) : {};

    if (request.method === "OPTIONS") {
      return new Response(null, { status: okOrigin ? 204 : 403, headers: cors });
    }

    const route = ROUTES.find((r) => r.method === request.method && r.re.test(url.pathname));
    if (!route) return json({ error: "Not found" }, 404, cors);

    // Only our own pages may drive the API from a browser. The file download is
    // a plain navigation (browsers send no Origin), and the 128-bit job id in
    // its URL is what authorises it.
    if (route.name !== "file" && route.name !== "health" && !okOrigin) {
      return json({ error: "Forbidden" }, 403);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if ((route.name === "extract" || route.name === "create") && env.LIMITER) {
      const { success } = await env.LIMITER.limit({ key: `${route.name}:${ip}` });
      if (!success) return json({ error: "Too many requests. Wait a minute and try again." }, 429, cors);
    }

    const headers = new Headers({ "X-Omni-Key": env.OMNI_KEY, "X-Client-IP": ip });
    for (const h of ["Content-Type", "Range", "If-Range"]) {
      const v = request.headers.get(h);
      if (v) headers.set(h, v);
    }

    let body;
    if (request.method === "POST") {
      body = await request.text();
      if (body.length > MAX_BODY) return json({ error: "Request too large" }, 413, cors);
    }

    let upstream;
    try {
      upstream = await env.LAPTOP.fetch(new Request(ORIGIN_BASE + url.pathname, { method: request.method, headers, body }));
    } catch (err) {
      console.error("laptop unreachable", err && err.message);
      return json({ error: "The download server is offline right now. Try again later." }, 503, cors);
    }

    const out = new Headers();
    for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Content-Disposition", "Last-Modified", "Cache-Control"]) {
      const v = upstream.headers.get(h);
      if (v) out.set(h, v);
    }
    for (const [k, v] of Object.entries(cors)) out.set(k, v);
    out.set("X-Content-Type-Options", "nosniff");
    // Streamed straight through; the Worker never buffers the file.
    return new Response(upstream.body, { status: upstream.status, headers: out });
  },
};
