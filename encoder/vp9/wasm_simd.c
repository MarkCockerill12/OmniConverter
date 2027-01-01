/* WebAssembly SIMD versions of the libvpx routines that only exist as x86 assembly. Output matches the C code. */
#include <string.h>
#include <wasm_simd128.h>
#include "./vpx_config.h"
#include "./vpx_dsp_rtcd.h"
#include "vpx_dsp/vpx_filter.h"

#define INLINE_ static inline __attribute__((always_inline))
#define LOAD(p) wasm_v128_load(p)
#define HALF(p) wasm_v128_load64_zero(p)

/* Two 8-pixel rows, or four 4-pixel rows, in one vector. */
INLINE_ v128_t rows8(const uint8_t *p, int s) { return wasm_v128_load64_lane(p + s, HALF(p), 1); }
INLINE_ v128_t rows4(const uint8_t *p, int s) {
  v128_t v = wasm_v128_load32_zero(p);
  v = wasm_v128_load32_lane(p + s, v, 1);
  v = wasm_v128_load32_lane(p + 2 * s, v, 2);
  return wasm_v128_load32_lane(p + 3 * s, v, 3);
}
INLINE_ v128_t sad16(v128_t a, v128_t b) {
  v128_t d = wasm_v128_or(wasm_u8x16_sub_sat(a, b), wasm_u8x16_sub_sat(b, a));
  return wasm_u16x8_extadd_pairwise_u8x16(d);
}
INLINE_ unsigned sum32(v128_t v) {
  v = wasm_i32x4_add(v, wasm_i32x4_shuffle(v, v, 2, 3, 0, 1));
  return wasm_i32x4_extract_lane(v, 0) + wasm_i32x4_extract_lane(v, 1);
}

/* ---- Sums of absolute differences ---- */

INLINE_ unsigned sad(const uint8_t *a, int as, const uint8_t *b, int bs, const uint8_t *second, int w, int h) {
  v128_t total = wasm_i32x4_const_splat(0);
  int step = w >= 16 ? 1 : 16 / w;
  for (int y = 0; y < h; y += step) {
    v128_t row = wasm_i16x8_const_splat(0);
    if (w >= 16) {
      for (int x = 0; x < w; x += 16) {
        v128_t p = LOAD(b + x);
        if (second) p = wasm_u8x16_avgr(p, LOAD(second + x));
        row = wasm_i16x8_add(row, sad16(LOAD(a + x), p));
      }
    } else {
      v128_t p = w == 8 ? rows8(b, bs) : rows4(b, bs);
      if (second) p = wasm_u8x16_avgr(p, LOAD(second));
      row = sad16(w == 8 ? rows8(a, as) : rows4(a, as), p);
    }
    total = wasm_i32x4_add(total, wasm_u32x4_extadd_pairwise_u16x8(row));
    a += as * step; b += bs * step;
    if (second) second += w * step;
  }
  return sum32(total);
}
INLINE_ void sad4(const uint8_t *a, int as, const uint8_t *const r[4], int bs, int w, int h, uint32_t *out) {
  const uint8_t *b[4] = { r[0], r[1], r[2], r[3] };
  v128_t t[4] = { wasm_i32x4_const_splat(0), wasm_i32x4_const_splat(0), wasm_i32x4_const_splat(0), wasm_i32x4_const_splat(0) };
  int step = w >= 16 ? 1 : 16 / w;
  for (int y = 0; y < h; y += step) {
    v128_t s[4];
    for (int x = 0; x < w; x += 16) {
      v128_t p = w >= 16 ? LOAD(a + x) : w == 8 ? rows8(a, as) : rows4(a, as);
      for (int i = 0; i < 4; i++) {
        v128_t d = sad16(p, w >= 16 ? LOAD(b[i] + x) : w == 8 ? rows8(b[i], bs) : rows4(b[i], bs));
        s[i] = x ? wasm_i16x8_add(s[i], d) : d;
      }
    }
    for (int i = 0; i < 4; i++) { t[i] = wasm_i32x4_add(t[i], wasm_u32x4_extadd_pairwise_u16x8(s[i])); b[i] += bs * step; }
    a += as * step;
  }
  for (int i = 0; i < 4; i++) out[i] = sum32(t[i]);
}

/* ---- Variance at quarter and eighth pixels ---- */

INLINE_ v128_t blend(v128_t a, v128_t b, v128_t fa, v128_t fb) {
  v128_t lo = wasm_i16x8_add(wasm_i16x8_mul(wasm_u16x8_extend_low_u8x16(a), fa), wasm_i16x8_mul(wasm_u16x8_extend_low_u8x16(b), fb));
  v128_t hi = wasm_i16x8_add(wasm_i16x8_mul(wasm_u16x8_extend_high_u8x16(a), fa), wasm_i16x8_mul(wasm_u16x8_extend_high_u8x16(b), fb));
  v128_t r = wasm_i16x8_const_splat(64);
  return wasm_u8x16_narrow_i16x8(wasm_u16x8_shr(wasm_i16x8_add(lo, r), 7), wasm_u16x8_shr(wasm_i16x8_add(hi, r), 7));
}
INLINE_ v128_t mix(const uint8_t *p, const uint8_t *q, int offset, v128_t fa, v128_t fb, int w) {
  v128_t a = w >= 16 ? LOAD(p) : w == 8 ? HALF(p) : wasm_v128_load32_zero(p);
  if (!offset) return a;
  v128_t b = w >= 16 ? LOAD(q) : w == 8 ? HALF(q) : wasm_v128_load32_zero(q);
  return offset == 4 ? wasm_u8x16_avgr(a, b) : blend(a, b, fa, fb);
}
INLINE_ void diff(v128_t a, v128_t b, v128_t *sum, v128_t *sse, int wide) {
  v128_t d = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(a), wasm_u16x8_extend_low_u8x16(b));
  *sum = wasm_i16x8_add(*sum, d);
  *sse = wasm_i32x4_add(*sse, wasm_i32x4_dot_i16x8(d, d));
  if (!wide) return;
  d = wasm_i16x8_sub(wasm_u16x8_extend_high_u8x16(a), wasm_u16x8_extend_high_u8x16(b));
  *sum = wasm_i16x8_add(*sum, d);
  *sse = wasm_i32x4_add(*sse, wasm_i32x4_dot_i16x8(d, d));
}
INLINE_ uint32_t subvar(const uint8_t *src, int ss, int xo, int yo, const uint8_t *ref, int rs, uint32_t *sse, const uint8_t *second, int w, int h) {
  v128_t xa = wasm_i16x8_splat(128 - 16 * xo), xb = wasm_i16x8_splat(16 * xo), ya = wasm_i16x8_splat(128 - 16 * yo), yb = wasm_i16x8_splat(16 * yo);
  v128_t squares = wasm_i32x4_const_splat(0), total = squares;
  /* column by column, so the row above stays in a register */
  for (int x = 0; x < w; x += 16) {
    const uint8_t *s = src + x, *r = ref + x, *e = second ? second + x : 0;
    v128_t above = mix(s, s + 1, xo, xa, xb, w), part = wasm_i32x4_const_splat(0);
    for (int y = 0; y < h; y++) {
      v128_t p = above;
      s += ss;
      if (yo) {
        v128_t below = mix(s, s + 1, xo, xa, xb, w);
        p = yo == 4 ? wasm_u8x16_avgr(above, below) : blend(above, below, ya, yb);
        above = below;
      } else if (y + 1 < h) above = mix(s, s + 1, xo, xa, xb, w);
      if (e) { p = wasm_u8x16_avgr(p, w >= 16 ? LOAD(e) : w == 8 ? HALF(e) : wasm_v128_load32_zero(e)); e += w; }
      v128_t q = w >= 16 ? LOAD(r) : w == 8 ? HALF(r) : wasm_v128_load32_zero(r);
      if (w == 4) { p = wasm_i32x4_replace_lane(wasm_i32x4_const_splat(0), 0, wasm_i32x4_extract_lane(p, 0)); }
      diff(p, q, &part, &squares, w >= 16);
      r += rs;
      if ((y & 31) == 31 || y == h - 1) { total = wasm_i32x4_add(total, wasm_i32x4_extadd_pairwise_i16x8(part)); part = wasm_i32x4_const_splat(0); }
    }
  }
  int sum = (int)sum32(total);
  *sse = sum32(squares);
  return *sse - (uint32_t)(((int64_t)sum * sum) / (w * h));
}

#define SIZE(w, h)                                                                                                        \
  unsigned int vpx_sad##w##x##h##_wasm(const uint8_t *a, int as, const uint8_t *b, int bs) { return sad(a, as, b, bs, 0, w, h); } \
  unsigned int vpx_sad##w##x##h##_avg_wasm(const uint8_t *a, int as, const uint8_t *b, int bs, const uint8_t *s) { return sad(a, as, b, bs, s, w, h); } \
  void vpx_sad##w##x##h##x4d_wasm(const uint8_t *a, int as, const uint8_t *const b[4], int bs, uint32_t o[4]) { sad4(a, as, b, bs, w, h, o); } \
  uint32_t vpx_sub_pixel_variance##w##x##h##_wasm(const uint8_t *s, int ss, int x, int y, const uint8_t *r, int rs, uint32_t *e) { return subvar(s, ss, x, y, r, rs, e, 0, w, h); } \
  uint32_t vpx_sub_pixel_avg_variance##w##x##h##_wasm(const uint8_t *s, int ss, int x, int y, const uint8_t *r, int rs, uint32_t *e, const uint8_t *p) { return subvar(s, ss, x, y, r, rs, e, p, w, h); } \
  uint32_t vpx_variance##w##x##h##_wasm(const uint8_t *s, int ss, const uint8_t *r, int rs, uint32_t *e) { return subvar(s, ss, 0, 0, r, rs, e, 0, w, h); }
#define SKIP(w, h)                                                                                                        \
  unsigned int vpx_sad_skip_##w##x##h##_wasm(const uint8_t *a, int as, const uint8_t *b, int bs) { return 2 * sad(a, 2 * as, b, 2 * bs, 0, w, h / 2); } \
  void vpx_sad_skip_##w##x##h##x4d_wasm(const uint8_t *a, int as, const uint8_t *const b[4], int bs, uint32_t o[4]) {       \
    sad4(a, 2 * as, b, 2 * bs, w, h / 2, o);                                                                              \
    for (int i = 0; i < 4; i++) o[i] *= 2;                                                                                \
  }
SIZE(64, 64) SIZE(64, 32) SIZE(32, 64) SIZE(32, 32) SIZE(32, 16) SIZE(16, 32) SIZE(16, 16) SIZE(16, 8) SIZE(8, 16) SIZE(8, 8) SIZE(8, 4) SIZE(4, 8) SIZE(4, 4)
SKIP(64, 64) SKIP(64, 32) SKIP(32, 64) SKIP(32, 32) SKIP(32, 16) SKIP(16, 32) SKIP(16, 16) SKIP(16, 8) SKIP(8, 16) SKIP(8, 8) SKIP(4, 8)

/* ---- Interpolation ---- */

INLINE_ v128_t tap8(const v128_t p[8], const v128_t k[8]) {
  v128_t s = wasm_i16x8_mul(p[0], k[0]);
  s = wasm_i16x8_add(s, wasm_i16x8_mul(p[1], k[1]));
  s = wasm_i16x8_add(s, wasm_i16x8_mul(p[2], k[2]));
  s = wasm_i16x8_add(s, wasm_i16x8_mul(p[5], k[5]));
  s = wasm_i16x8_add(s, wasm_i16x8_mul(p[6], k[6]));
  s = wasm_i16x8_add(s, wasm_i16x8_mul(p[7], k[7]));
  v128_t a = wasm_i16x8_mul(p[3], k[3]), b = wasm_i16x8_mul(p[4], k[4]);
  /* The larger middle product goes last, so only a result that clips anyway can saturate. */
  s = wasm_i16x8_add_sat(s, wasm_i16x8_min(a, b));
  s = wasm_i16x8_add_sat(s, wasm_i16x8_max(a, b));
  return wasm_i16x8_shr(wasm_i16x8_add_sat(s, wasm_i16x8_const_splat(64)), 7);
}
INLINE_ void put(uint8_t *d, v128_t v, int w, int avg) {
  if (w >= 16) wasm_v128_store(d, avg ? wasm_u8x16_avgr(v, LOAD(d)) : v);
  else if (w == 8) wasm_v128_store64_lane(d, avg ? wasm_u8x16_avgr(v, HALF(d)) : v, 0);
  else wasm_v128_store32_lane(d, avg ? wasm_u8x16_avgr(v, wasm_v128_load32_zero(d)) : v, 0);
}
/* `step` is the distance between taps: 1 filters along the row, the stride filters down the column. */
INLINE_ void filter8(const uint8_t *s, int ss, uint8_t *d, int ds, const int16_t *f, int step, int w, int h, int avg) {
  v128_t k[8], lo[8], hi[8];
  for (int i = 0; i < 8; i++) k[i] = wasm_i16x8_splat(f[i]);
  s -= 3 * step;
  for (int x = 0; x < w; x += 16) {
    const uint8_t *p = s + x;
    uint8_t *q = d + x;
    if (step != 1)
      for (int i = 0; i < 7; i++) {
        if (w >= 16) { v128_t v = LOAD(p + i * step); lo[i] = wasm_u16x8_extend_low_u8x16(v); hi[i] = wasm_u16x8_extend_high_u8x16(v); }
        else lo[i] = wasm_u16x8_load8x8(p + i * step);
      }
    for (int y = 0; y < h; y++, p += ss, q += ds) {
      if (step == 1) for (int i = 0; i < 8; i++) { lo[i] = wasm_u16x8_load8x8(p + i); if (w >= 16) hi[i] = wasm_u16x8_load8x8(p + i + 8); }
      else { lo[7] = wasm_u16x8_load8x8(p + 7 * step); if (w >= 16) hi[7] = wasm_u16x8_load8x8(p + 7 * step + 8); }
      v128_t a = tap8(lo, k);
      put(q, wasm_u8x16_narrow_i16x8(a, w >= 16 ? tap8(hi, k) : a), w, avg);
      if (step != 1) for (int i = 0; i < 7; i++) { lo[i] = lo[i + 1]; if (w >= 16) hi[i] = hi[i + 1]; }
    }
  }
}
#define WIDE(call16, call8, call4) if (w >= 16) { call16; } else if (w == 8) { call8; } else { call4; }
static void along(const uint8_t *s, int ss, uint8_t *d, int ds, const int16_t *f, int w, int h) { WIDE(filter8(s, ss, d, ds, f, 1, w, h, 0), filter8(s, ss, d, ds, f, 1, 8, h, 0), filter8(s, ss, d, ds, f, 1, 4, h, 0)) }
static void along_avg(const uint8_t *s, int ss, uint8_t *d, int ds, const int16_t *f, int w, int h) { WIDE(filter8(s, ss, d, ds, f, 1, w, h, 1), filter8(s, ss, d, ds, f, 1, 8, h, 1), filter8(s, ss, d, ds, f, 1, 4, h, 1)) }
static void down(const uint8_t *s, int ss, uint8_t *d, int ds, const int16_t *f, int w, int h) { WIDE(filter8(s, ss, d, ds, f, ss, w, h, 0), filter8(s, ss, d, ds, f, ss, 8, h, 0), filter8(s, ss, d, ds, f, ss, 4, h, 0)) }
static void down_avg(const uint8_t *s, int ss, uint8_t *d, int ds, const int16_t *f, int w, int h) { WIDE(filter8(s, ss, d, ds, f, ss, w, h, 1), filter8(s, ss, d, ds, f, ss, 8, h, 1), filter8(s, ss, d, ds, f, ss, 4, h, 1)) }

#define ARGS const uint8_t *src, ptrdiff_t ss, uint8_t *dst, ptrdiff_t ds, const InterpKernel *filter, int x0_q4, int x_step_q4, int y0_q4, int y_step_q4, int w, int h
#define PASS src, ss, dst, ds, filter, x0_q4, x_step_q4, y0_q4, y_step_q4, w, h
#define PLAIN(name, bad) if ((bad) || w < 4) { name##_c(PASS); return; }
void vpx_convolve8_horiz_wasm(ARGS) { PLAIN(vpx_convolve8_horiz, x_step_q4 != 16) along(src, ss, dst, ds, filter[x0_q4], w, h); }
void vpx_convolve8_avg_horiz_wasm(ARGS) { PLAIN(vpx_convolve8_avg_horiz, x_step_q4 != 16) along_avg(src, ss, dst, ds, filter[x0_q4], w, h); }
void vpx_convolve8_vert_wasm(ARGS) { PLAIN(vpx_convolve8_vert, y_step_q4 != 16) down(src, ss, dst, ds, filter[y0_q4], w, h); }
void vpx_convolve8_avg_vert_wasm(ARGS) { PLAIN(vpx_convolve8_avg_vert, y_step_q4 != 16) down_avg(src, ss, dst, ds, filter[y0_q4], w, h); }
void vpx_convolve8_wasm(ARGS) {
  uint8_t mid[64 * 72];
  PLAIN(vpx_convolve8, x_step_q4 != 16 || y_step_q4 != 16)
  along(src - 3 * ss, ss, mid, 64, filter[x0_q4], w, h + 7);
  down(mid + 3 * 64, 64, dst, ds, filter[y0_q4], w, h);
}
void vpx_convolve8_avg_wasm(ARGS) {
  uint8_t mid[64 * 72];
  PLAIN(vpx_convolve8_avg, x_step_q4 != 16 || y_step_q4 != 16)
  along(src - 3 * ss, ss, mid, 64, filter[x0_q4], w, h + 7);
  down_avg(mid + 3 * 64, 64, dst, ds, filter[y0_q4], w, h);
}
void vpx_convolve_copy_wasm(ARGS) {
  for (int y = 0; y < h; y++, src += ss, dst += ds)
    for (int x = 0; x < w; x += 16) put(dst + x, w >= 16 ? LOAD(src + x) : w == 8 ? HALF(src) : wasm_v128_load32_zero(src), w, 0);
}
void vpx_convolve_avg_wasm(ARGS) {
  for (int y = 0; y < h; y++, src += ss, dst += ds)
    for (int x = 0; x < w; x += 16) put(dst + x, w >= 16 ? LOAD(src + x) : w == 8 ? HALF(src) : wasm_v128_load32_zero(src), w, 1);
}

void vpx_subtract_block_wasm(int rows, int cols, int16_t *d, ptrdiff_t ds, const uint8_t *s, ptrdiff_t ss, const uint8_t *p, ptrdiff_t ps) {
  for (int y = 0; y < rows; y++, d += ds, s += ss, p += ps) {
    if (cols == 4) { wasm_v128_store64_lane(d, wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(s)), wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(p))), 0); continue; }
    for (int x = 0; x < cols; x += 8) wasm_v128_store(d + x, wasm_i16x8_sub(wasm_u16x8_load8x8(s + x), wasm_u16x8_load8x8(p + x)));
  }
}

/* ---- The 12-tap filter behind the smoothed reference frames ---- */

INLINE_ v128_t tap12(const v128_t p[12], const v128_t k[12]) {
  v128_t s = wasm_i16x8_mul(p[0], k[0]);
  for (int i = 1; i < 12; i++) if (i != 5 && i != 6) s = wasm_i16x8_add(s, wasm_i16x8_mul(p[i], k[i]));
  v128_t a = wasm_i16x8_mul(p[5], k[5]), b = wasm_i16x8_mul(p[6], k[6]);
  s = wasm_i16x8_add_sat(wasm_i16x8_add_sat(s, wasm_i16x8_min(a, b)), wasm_i16x8_max(a, b));
  return wasm_i16x8_shr(wasm_i16x8_add_sat(s, wasm_i16x8_const_splat(64)), 7);
}
INLINE_ void filter12(const uint8_t *s, int ss, uint8_t *d, int ds, const int16_t *f, int step, int w, int h) {
  v128_t k[12], p[12];
  for (int i = 0; i < 12; i++) k[i] = wasm_i16x8_splat(f[i]);
  for (int x = 0; x < w; x += 8)
    for (int y = 0; y < h; y++) {
      const uint8_t *at = s + y * ss + x;
      if (f[5] == 128) { wasm_v128_store64_lane(d + y * ds + x, HALF(at), 0); continue; }
      at -= 5 * step;
      for (int i = 0; i < 12; i++) p[i] = wasm_u16x8_load8x8(at + i * step);
      v128_t v = tap12(p, k);
      wasm_v128_store64_lane(d + y * ds + x, wasm_u8x16_narrow_i16x8(v, v), 0);
    }
}
/* Blocks are 8, 16 or 32 wide, and at most 32 high. */
void vpx_convolve12_wasm(const uint8_t *s, int ss, uint8_t *d, int ds, const int16_t *fx, const int16_t *fy, int w, int h) {
  uint8_t mid[32 * 44];
  if (fy[5] == 128) { filter12(s, ss, d, ds, fx, 1, w, h); return; }
  filter12(s - 5 * ss, ss, mid, 32, fx, 1, w, h + 11);
  filter12(mid + 5 * 32, 32, d, ds, fy, 32, w, h);
}
