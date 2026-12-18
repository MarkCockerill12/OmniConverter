// Public front door for the yt-dlp server on the home laptop.
//
// Browser -> this Worker (workers.dev) -> Workers VPC binding -> Cloudflare
// Tunnel -> 127.0.0.1:8787 on the laptop. The laptop has no open ports and no
// public hostname; this Worker is the only way in. It checks the visitor's
// password (secret ACCESS_KEY), then adds the key the server requires (secret
// OMNI_KEY) and the visitor's IP for the per-visitor limits.

const ROUTES = [
  { method: "GET", re: /^\/health$/, name: "health" },
  { method: "POST", re: /^\/auth$/, name: "auth" },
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
    "Access-Control-Allow-Headers": "Content-Type, X-Access-Key, X-Access-Token",
    "Access-Control-Expose-Headers": "Content-Disposition, Content-Length",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

// The password is only ever accepted by /auth, which is rate limited. It returns
// a signed, expiring token that every other call sends instead, so no other route
// can be used to guess. Changing ACCESS_KEY invalidates every token.
const TOKEN_DAYS = 90;
const bytes = (s) => new TextEncoder().encode(s);

async function passwordMatches(sent, env) {
  const digest = (s) => crypto.subtle.digest("SHA-256", bytes(s));
  const [a, b] = await Promise.all([digest(sent), digest(env.ACCESS_KEY)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function sign(expires, env) {
  const key = await crypto.subtle.importKey("raw", bytes(env.ACCESS_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, bytes(`omni-dl:${expires}`));
  return `${expires}.${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function validToken(token, env) {
  const expires = Number(token.split(".")[0]);
  if (!(expires > Date.now())) return false;
  const [a, b] = [bytes(token), bytes(await sign(expires, env))];
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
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

    // Only our own pages may drive the API from a browser. The Origin header is
    // easy to fake outside one, so the access key below is what keeps others out.
    // The file download is a plain navigation (no Origin, no custom headers):
    // the 128-bit job id in its URL, which only a key holder is told, authorises it.
    if (route.name !== "file" && route.name !== "health" && !okOrigin) {
      return json({ error: "Forbidden" }, 403);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const limited = async (name) => env.LIMITER && !(await env.LIMITER.limit({ key: `${name}:${ip}` })).success;
    const tooMany = () => json({ error: "Too many requests. Wait a minute and try again." }, 429, cors);

    const denied = () => json({ error: "Wrong or missing password." }, 401, cors);
    if (route.name === "auth") {
      if (await limited("auth")) return tooMany();
      let sent = "";
      try {
        sent = decodeURIComponent(request.headers.get("X-Access-Key") || "");
      } catch {
        return denied();
      }
      if (!env.ACCESS_KEY || !(await passwordMatches(sent, env))) return denied();
      return json({ token: await sign(Date.now() + TOKEN_DAYS * 86400000, env) }, 200, cors);
    }
    if (route.name !== "file" && route.name !== "health") {
      if (!env.ACCESS_KEY || !(await validToken(request.headers.get("X-Access-Token") || "", env))) return denied();
    }
    if ((route.name === "extract" || route.name === "create") && (await limited(route.name))) return tooMany();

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
