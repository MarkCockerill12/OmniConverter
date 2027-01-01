# File host

A Cloudflare Worker (`omni-files`) that serves the large files Omni's pages load: the FFmpeg cores and the fonts the PDF editor uses. Conversions still run in the browser; no user file is ever sent here.

```bash
bash hosting/files.sh ~/.cache/omni-files
wrangler deploy --config hosting/wrangler.toml --assets ~/.cache/omni-files
```

Set `NEXT_PUBLIC_FILE_HOST` when building the site to use a different host.

## Licences

The FFmpeg cores are unmodified builds from [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) 0.12.6, where their source and build scripts are. They include x264 and x265 and are under the GNU General Public License, version 2 or later. The fonts are open fonts from [Fontsource](https://fontsource.org), each under its own open font licence.
