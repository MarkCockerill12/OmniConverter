#!/usr/bin/env bash
# Rebuilds src/workers/x264/x264.{mjs,wasm}. Needs git, python3 and an active Emscripten (emcc on PATH).
# Usage: encoder/build.sh <empty work folder>
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
work=${1:?give an empty work folder}
commit=b35605ace3ddf7c1a5d67a2eb553f034aef41d55
flags="-O3 -msimd128 -ffast-math"
mkdir -p "$work"
[ -d "$work/x264" ] || git clone -q https://code.videolan.org/videolan/x264.git "$work/x264"
cd "$work/x264"
git checkout -q -f "$commit"
cp "$here/wasm_simd.h" common/
python3 "$here/patch.py" .
emconfigure ./configure --host=i686-gnu --disable-asm --disable-thread --disable-cli --enable-static --disable-opencl \
  --bit-depth=8 --chroma-format=420 --extra-cflags="$flags" > configure.log
emmake make -j"$(nproc)" libx264.a > make.log 2>&1 || { tail -20 make.log; exit 1; }
emcc $flags "$here/shim.c" -I. libx264.a -o "$here/../src/workers/x264/x264.mjs" \
  -sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=worker -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=64MB -sSTACK_SIZE=1MB -sMAXIMUM_MEMORY=2GB \
  -sEXPORTED_RUNTIME_METHODS=ccall,HEAPU8,FS \
  -sEXPORTED_FUNCTIONS=_enc_open,_enc_headers,_enc_nal_count,_enc_nal_type,_enc_nal_size,_enc_nal_data,_enc_frame,_enc_flush,_enc_pts,_enc_key,_enc_close,_enc_load_yuv,_enc_load_rgba,_malloc,_free
