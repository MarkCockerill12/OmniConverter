"""Switches a generic libvpx build to libvpx's own SSE and AVX2 routines, which
Emscripten translates to WebAssembly SIMD. Usage: simd.py <source> <build>"""
import glob, os, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

src, build = map(os.path.abspath, sys.argv[1:3])
out = build + "/simd"
os.makedirs(out, exist_ok=True)
emcc = subprocess.check_output(["which", "emcc"], text=True).strip()
nm = os.path.join(os.path.dirname(emcc), "../bin/llvm-nm")
# Best first, `wasm` being our own; AVX2 is emulated with pairs of 128-bit vectors.
LEVELS = ["wasm", "sse4_1", "ssse3", "sse2", "avx2"]
HEADERS = ["vpx_dsp_rtcd", "vp9_rtcd"]
files = [os.path.join(os.path.dirname(os.path.abspath(__file__)), 'wasm_simd.c')] + [f for p in ("vpx_dsp/x86", "vp9/common/x86", "vp9/encoder/x86") for f in sorted(glob.glob(f"{src}/{p}/*.c"))
         if not re.search(r"highbd|avx512|post_proc|denoiser|quantize_avx\.c", f)]

names = {}
for header in HEADERS:
    path = f"{build}/{header}.h"
    if not os.path.exists(path + ".orig"): open(path + ".orig", "w").write(open(path).read())
    text = open(path + ".orig").read()
    for proto, name in re.findall(r"^(\w[^;#{}]*?\b(\w+)_c\([^;]*\);)", text, re.M):
        names[name] = header
        text = text.replace(proto, proto + "".join("\n" + proto.replace(f"{name}_c(", f"{name}_{l}(") for l in LEVELS), 1)
    open(path, "w").write(text)

def build_one(f):
    obj = f"{out}/{os.path.basename(f)}.o"
    r = subprocess.run(["emcc", "-O3", "-msimd128", "-mavx2", "-mfma", "-w", f"-I{src}", f"-I{build}", "-c", f, "-o", obj], capture_output=True, text=True)
    if r.returncode: return f, None, r.stderr[:300]
    syms = subprocess.check_output([nm, obj], text=True)
    return f, obj, (set(re.findall(r" [TW] (\w+)", syms)), set(re.findall(r" U (\w+)", syms)))

with ThreadPoolExecutor(12) as pool: made = list(pool.map(build_one, files))
for f, obj, err in made:
    if not obj: print("skipped", os.path.basename(f), err)
good = [(o, d, u) for _, o, (d, u) in [m for m in made if m[1]]]
suffix = re.compile(r"_(wasm|sse2|ssse3|sse4_1|avx2|avx|sse|mmx)$")
# Files that lean on hand-written assembly cannot be linked.
while True:
    have = set().union(*(d for _, d, _ in good))
    bad = [g for g in good if any(suffix.search(u) and u not in have for u in g[2])]
    if not bad: break
    for o, d, u in bad: print("needs assembly:", os.path.basename(o), sorted(x for x in u if suffix.search(x) and x not in have)[:3])
    good = [g for g in good if g not in bad]

used = 0
for header in HEADERS:
    path = f"{build}/{header}.h"; text = open(path).read()
    for name in [n for n, h in names.items() if h == header]:
        for level in LEVELS:
            if f"{name}_{level}" in have:
                text, n = re.subn(rf"#define {name} {name}_c\b", f"#define {name} {name}_{level}", text); used += n; break
    open(path, "w").write(text)
open(out + "/list", "w").write("\n".join(o for o, _, _ in good))
plain = [n for n, h in names.items() if re.search(rf"#define {n} {n}_c\b", open(f"{build}/{h}.h").read())]
print(f"{used} routines use SIMD; plain C: {' '.join(plain)}")
