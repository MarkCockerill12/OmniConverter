# x264 for the browser

Builds `src/workers/x264/x264.{mjs,wasm}`, the encoder behind "Best quality".

- `build.sh <work folder>` fetches the pinned x264 commit, patches it and compiles it. Needs Emscripten (`source emsdk_env.sh` first).
- `patch.py` swaps x264's slowest C functions for the WebAssembly SIMD versions in `wasm_simd.h`. Their output is identical to the C code.
- `shim.c` is the small interface the worker calls, plus the picture scaler.

## Licence

[x264](https://www.videolan.org/developers/x264.html) is licensed under the GNU General Public License, version 2 or later. That licence also covers the files in this folder and the compiled `x264.mjs` and `x264.wasm`. The complete source is the commit named in `build.sh` together with this folder. The rest of the repository is under the licence in the root `LICENSE` file.
