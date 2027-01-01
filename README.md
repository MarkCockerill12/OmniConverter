# Omni

**The Ultimate Universal Media Downloader, Converter & 3D Viewer**

Omni is a high-performance web suite designed for media manipulation and 3D visualization. It allows users to download and convert social media content while providing a specialized "3D Forge" for inspecting and repairing Wii-era 3D models.

---

## 🌟 Key Features

### 1. 3D Forge (Viewer & Repair)
- **Multi-Format Support:** Inspect DAE (Collada), GLTF, GLB, OBJ, STL, FBX and Wii MDL0 files.
- **Wii Model Optimizer:** Automatically repairs common issues with Wii/GameCube DAE files, including:
  - **The "Cyclops" Fix:** Automatically detects and resolves single-eye texture mapping by preferring double-eye `_fix` textures.
  - **Transparency Restoration:** Surgical `alphaTest` and `renderOrder` tuning to restore missing foreheads, mouths, and translucent accessories.
  - **Archive Discovery:** Drop a ZIP or `.szs` and Omni resolves textures, discovers every model inside, and maps materials.
- **Verified against retail data:** a real Mario Kart Wii `.szs` (Yaz0 → U8 → BRRES → MDL0/TEX0) parses to correct geometry, material names, draw-call links and textures, and exports to GLB with its images embedded.
- **Master GLB Export:** Combine multiple models, textures, and repairs into a single, standard-compliant GLB file — optionally Meshopt-compressed with a texture-size cap.
- **Inspection tools:** shaded / wireframe / normals / UV-checker display modes, orthographic toggle, frame-all camera, and live triangle, vertex and texture counts.
- **Unlit mode:** console textures already have lighting baked in, so models parsed from MDL0 default to unlit rendering and show their authored colours exactly. Toggle it with the sun button.
- **Animation playback:** GLTF and FBX clips play in the viewport with a scrubbable timeline and clip picker.

### 2. Universal Media Downloader
- **1000+ Supported Sites:** Seamlessly download from YouTube, TikTok, Reddit, Twitter, and more.
- **Resilient Extraction:** Uses a distributed 3-tier architecture to bypass rate limits and bot detection.
- **Playlist Support:** Extract full YouTube metadata for easy batch processing.

### 3. Client-Side Converter & Editor
- **Four engines, picked automatically.** Every job is routed to the cheapest one that can do it, and the queue shows which ran:
  | Badge | Engine | Used for |
  | --- | --- | --- |
  | `Instant` | Canvas / WebAudio | image↔image, SVG raster, ICO packing, video frame grabs |
  | `GPU` | WebCodecs (mediabunny) | hardware video/audio transcodes, trimming, resizing, subtitle burn-in |
  | `WASM` | FFmpeg.wasm | GIF palettes, colour keying, speed changes, exotic codecs |
  | `3D` / `DOC` / `PACK` | Three.js, pdf.js, fflate | models, documents, archives |
- **Privacy First:** No files are ever uploaded to a server for processing; your data stays in your browser.
- **Parallel queue:** up to three jobs at once (FFmpeg work is serialised internally), with per-file downloads and a **Download all (.zip)** button.
- **Set all to…:** pick one format for every file in the queue that supports it.
- **The queue survives a refresh** — files, formats and edits are kept in IndexedDB.
- **Conversion matrix:**
  | Source | Targets |
  | --- | --- |
  | Image (PNG/JPG/WEBP/GIF/TIFF/BMP/ICO/AVIF) | PNG, JPG, WEBP, GIF, TIFF, BMP, ICO, PDF |
  | SVG | PNG, JPG, WEBP, ICO, PDF |
  | Video (MP4/WEBM/MKV/MOV/AVI/TS) | video, audio, GIF, or a single frame as an image |
  | Audio (MP3/WAV/FLAC/OGG/M4A/AAC/OPUS) | MP3, WAV, FLAC, OGG, M4A |
  | PDF | PNG, JPG, WEBP (multi-page ⇒ ZIP), TXT |
  | 3D (GLB/GLTF/OBJ/STL/FBX/DAE/MDL0) | GLB, GLTF, OBJ, STL |
  | Archive (ZIP/SZS/TAR/GZ) | ZIP, TAR, GZ — or unpacked and merged into a model |
  | Images inside a ZIP | PNG, JPG, WEBP, GIF, TIFF, BMP, ICO, in a new ZIP with the same folders and all other files kept |

### 4. Editor
Free or fixed-shape crop, rotate and mirror, colour adjustments, removing a colour to make it
transparent, trim, resize without stretching, compression, optional photo details (EXIF), frame rate,
playback speed, target file size (bitrate solved from the clip duration), `.srt`/`.vtt`
burn-in, and one-click presets (Discord 10 MB, WhatsApp 16 MB, Instagram 1:1, Web 720p,
Share GIF, Podcast MP3, Web image, Thumbnail).

---

## 🏗️ Architecture

1.  **The Frontend (Vercel)**
    - Next.js 15, fully static. Every conversion runs in the browser; there are no server routes.
    - Large files (the FFmpeg cores, PDF fonts) come from the project's own Cloudflare Worker, `hosting/`.
      They are downloaded when first needed and then kept in the browser.
2.  **The Download Server (home laptop, `/downloader`)**
    - `downloader/server`: Go service that runs `yt-dlp` + `ffmpeg` (joins YouTube's separate
      video and audio streams), with a job queue, progress and per-visitor limits.
    - `downloader/gateway`: Cloudflare Worker (`omni-dl.*.workers.dev`), the only public entry point.
      It reaches the laptop through **Workers VPC** and a Cloudflare Tunnel, so the laptop has no open
      ports and needs no domain.
    - `downloader/deploy`: hardened systemd units, firewall rule, daily yt-dlp updater, install script.
      The service runs at low priority behind kernel-level network rules so it cannot touch anything
      else on the machine (see `downloader/README.md`).

---

## 🧑‍💻 Development

```bash
pnpm dev          # Next.js dev server
pnpm build        # production build
pnpm lint         # oxlint (fast Rust linter)
pnpm typecheck    # tsc --noEmit
pnpm e2e          # headless-Chrome conversion suite (needs `pnpm start` running)
```

`pnpm e2e` drives a real browser over CDP against `http://localhost:3000`, feeding
generated media through every conversion path and asserting on the produced files.
Binary fixtures placed in `scripts/fixtures/` are injected into the page automatically —
the Wii tests use a retail `.szs` and include a canvas pixel-histogram check that catches
UV and texture-decode regressions that still "look like a model".

### Environment

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_DOWNLOADER_API_URL` | Optional. Download gateway URL; defaults to the deployed `omni-dl` Worker. |

---

## 🚀 Deployment Instructions

### 1. The Download Server
See [`downloader/README.md`](downloader/README.md).

### 2. The Frontend (Vercel)
Connect the GitHub repository to Vercel and deploy. No environment variables are required.
