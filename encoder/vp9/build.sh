#!/usr/bin/env bash
# Rebuilds src/workers/vp9/vp9.{mjs,wasm}. Needs git, perl, python3 and an active Emscripten (emcc on PATH).
# Usage: encoder/vp9/build.sh <empty work folder>
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "${1:?give an empty work folder}"
work=$(cd "$1" && pwd)
commit=d168454ecd099805c675d4a98c66f4891373302a # v1.15.2
flags="-O3 -msimd128"
src="$work/libvpx" out="$work/build"
[ -d "$src" ] || git clone -q --depth 1 -b v1.15.2 https://chromium.googlesource.com/webm/libvpx "$src"
git -C "$src" checkout -q -f "$commit"
python3 "$here/patch.py" "$src"
rm -rf "$out"; mkdir "$out"; cd "$out"
emconfigure ../libvpx/configure --target=generic-gnu --disable-examples --disable-tools --disable-docs --disable-unit-tests \
  --disable-vp8 --disable-vp9-decoder --enable-vp9-encoder --disable-multithread --disable-runtime-cpu-detect --disable-webm-io \
  --disable-libyuv --disable-postproc --disable-spatial-resampling --extra-cflags="$flags" > configure.log
# The headers that pick a version of each routine come first, so everything is compiled against the SIMD ones.
emmake make vpx_dsp_rtcd.h vp9_rtcd.h vpx_scale_rtcd.h vpx_version.h > headers.log 2>&1 || { tail -20 headers.log; exit 1; }
python3 "$here/simd.py" "$src" "$out"
emmake make -j"$(nproc)" libvpx.a > make.log 2>&1 || { tail -20 make.log; exit 1; }
emar q libvpx.a $(cat simd/list)
emcc $flags "$here/shim.c" -I../libvpx -I. libvpx.a -o "$here/../../src/workers/vp9/vp9.mjs" \
  -sMODULARIZE -sEXPORT_ES6 -sENVIRONMENT=worker -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=64MB -sSTACK_SIZE=2MB -sMAXIMUM_MEMORY=2GB \
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,UTF8ToString \
  -sEXPORTED_FUNCTIONS=_enc_open,_enc_stats,_enc_stats_data,_enc_stats_size,_enc_frame,_enc_flush,_enc_next,_enc_data,_enc_index,_enc_key,_enc_quantizer,_enc_error,_enc_weight,_enc_steer,_enc_close,_enc_load_yuv,_enc_load_rgba,_malloc,_free
