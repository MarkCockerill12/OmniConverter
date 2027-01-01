# Video encoders for the browser

The encoders behind "Best quality". Both are compiled to WebAssembly with SIMD, run one copy per core and only ever run in the visitor's browser.

| Output | Encoder | Built files | Source |
| --- | --- | --- | --- |
| MP4, MOV, MKV | x264 | `src/workers/x264/x264.{mjs,wasm}` | this folder |
| WEBM | libvpx (VP9) | `src/workers/vp9/vp9.{mjs,wasm}` | `vp9/` |

Both builds need Emscripten (`source emsdk_env.sh` first):

- `build.sh <work folder>` fetches the pinned x264 commit, patches it and compiles it.
- `vp9/build.sh <work folder>` does the same for libvpx. Use a separate work folder.

## Files

- `picture.h` loads and scales pictures for both encoders.
- `shim.c` and `vp9/shim.c` are the small interfaces the workers call.
- `patch.py` swaps x264's slowest C functions for the SIMD versions in `wasm_simd.h`. Their output is identical to the C code.
- `vp9/patch.py` makes libvpx's filter for hidden frames and its motion search quicker, and lets the page steer how many bytes a part takes while it is being written.
- `vp9/simd.py` and `vp9/wasm_simd.c` give libvpx WebAssembly SIMD routines.

## Licences

[x264](https://www.videolan.org/developers/x264.html) is licensed under the GNU General Public License, version 2 or later. That licence also covers the files directly in this folder (except `picture.h`) and the compiled `x264.mjs` and `x264.wasm`. The complete source is the commit named in `build.sh` together with this folder.

[libvpx](https://chromium.googlesource.com/webm/libvpx) is licensed under the BSD 3-Clause licence in `vp9/LICENSE`, which also covers the compiled `vp9.mjs` and `vp9.wasm`.

The rest of the repository, `picture.h` included, is under the licence in the root `LICENSE` file.
