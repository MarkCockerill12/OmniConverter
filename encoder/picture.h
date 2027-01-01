/* Turns decoded frames into the encoder's picture: scaling for YUV, conversion for RGBA.
 * The including file says where the picture lives: pic_width, pic_height, pic_plane[i], pic_stride[i]. */
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wasm_simd128.h>

/* ---- Scaling: Lanczos, 14-bit coefficients, 15-bit intermediate rows. ---- */

typedef struct { int src, dst, taps; double site; int *start; int16_t *coef; } Axis;
static Axis axes[4];
static int16_t *rows;
static int rows_size;

static Axis *axis( int slot, int src, int dst, double site )
{
    Axis *a = &axes[slot];
    if( a->coef && a->src == src && a->dst == dst && a->site == site ) return a;
    free( a->start ); free( a->coef );
    double ratio = (double)src / dst, stretch = ratio > 1 ? ratio : 1, reach = 3 * stretch;
    int taps = ( (int)ceil( reach * 2 ) + 7 ) & ~7;
    a->src = src; a->dst = dst; a->site = site; a->taps = taps;
    a->start = malloc( dst * sizeof(int) );
    a->coef = calloc( dst * taps, sizeof(int16_t) );
    double *w = malloc( taps * sizeof(double) );
    for( int i = 0; i < dst; i++ )
    {
        double centre = ( i + site ) * ratio - site, sum = 0;
        int first = (int)ceil( centre - reach );
        /* A whole number of vectors is read per pixel, so the window stays inside the row where it can. */
        int at = first < 0 ? 0 : first > src - taps ? ( src > taps ? src - taps : 0 ) : first;
        memset( w, 0, taps * sizeof(double) );
        for( int s = first; s <= centre + reach; s++ )
        {
            double x = fabs( s - centre ) / stretch;
            double v = x < 1e-9 ? 1 : x >= 3 ? 0 : 3 * sin( M_PI * x ) * sin( M_PI * x / 3 ) / ( M_PI * M_PI * x * x );
            int c = ( s < 0 ? 0 : s >= src ? src - 1 : s ) - at;
            if( c >= 0 && c < taps ) { w[c] += v; sum += v; }
        }
        int total = 0, peak = 0;
        int16_t *k = a->coef + i * taps;
        for( int t = 0; t < taps; t++ ) { k[t] = (int16_t)lrint( w[t] / sum * 16384 ); total += k[t]; if( k[t] > k[peak] ) peak = t; }
        k[peak] += 16384 - total;
        a->start[i] = at;
    }
    free( w );
    return a;
}

static void scale_plane( int slot, const uint8_t *src, int ss, int sw, int sh, uint8_t *dst, int ds, int dw, int dh, double site )
{
    if( sw == dw && sh == dh )
    {
        for( int y = 0; y < dh; y++ ) memcpy( dst + y*ds, src + y*ss, dw );
        return;
    }
    Axis *ax = axis( slot, sw, dw, site ), *ay = axis( slot + 1, sh, dh, 0.5 );
    int pitch = ( dw + 7 ) & ~7, nx = ax->taps, ny = ay->taps, size = pitch * ( ny + 1 );
    if( size > rows_size ) { free( rows ); rows = malloc( size * sizeof(int16_t) ); rows_size = size; }
    int16_t *blank = rows + pitch * ny; /* stands in for rows past a very small picture */
    const int16_t *near[ny];
    uint8_t edge[256];
    memset( blank, 0, pitch * sizeof(int16_t) );
    int ready = 0;
    for( int y = 0; y < dh; y++ )
    {
        int top = ay->start[y];
        if( ready < top ) ready = top;
        for( ; ready < top + ny && ready < sh; ready++ )
        {
            const uint8_t *s = src + ready * ss;
            int16_t *r = rows + ( ready % ny ) * pitch;
            if( sw < nx && nx <= (int)sizeof(edge) ) { memset( edge, 0, nx ); memcpy( edge, s, sw ); s = edge; }
            /* four pixels at a time; the last group may run into the padding of the row */
            for( int x = 0; x < dw; x += 4 )
            {
                v128_t sum[4];
                for( int i = 0; i < 4; i++ )
                {
                    int at = x + i < dw ? x + i : dw - 1;
                    const uint8_t *p = s + ax->start[at];
                    const int16_t *k = ax->coef + at * nx;
                    sum[i] = wasm_i32x4_dot_i16x8( wasm_u16x8_load8x8( p ), wasm_v128_load( k ) );
                    for( int t = 8; t < nx; t += 8 ) sum[i] = wasm_i32x4_add( sum[i], wasm_i32x4_dot_i16x8( wasm_u16x8_load8x8( p + t ), wasm_v128_load( k + t ) ) );
                }
                v128_t a = wasm_i32x4_add( wasm_i32x4_shuffle( sum[0], sum[1], 0,4,1,5 ), wasm_i32x4_shuffle( sum[0], sum[1], 2,6,3,7 ) );
                v128_t b = wasm_i32x4_add( wasm_i32x4_shuffle( sum[2], sum[3], 0,4,1,5 ), wasm_i32x4_shuffle( sum[2], sum[3], 2,6,3,7 ) );
                v128_t all = wasm_i32x4_add( wasm_i64x2_shuffle( a, b, 0, 2 ), wasm_i64x2_shuffle( a, b, 1, 3 ) );
                all = wasm_i32x4_shr( wasm_i32x4_add( all, wasm_i32x4_const_splat( 64 ) ), 7 );
                wasm_v128_store64_lane( r + x, wasm_i16x8_narrow_i32x4( all, all ), 0 );
            }
        }
        const int16_t *k = ay->coef + y * ny;
        uint8_t *d = dst + y * ds;
        for( int t = 0; t < ny; t++ ) near[t] = top + t < sh ? rows + ( ( top + t ) % ny ) * pitch : blank;
        for( int x = 0; x < dw; x += 8 )
        {
            v128_t lo = wasm_i32x4_const_splat( 1 << 20 ), hi = lo;
            for( int t = 0; t < ny; t += 2 )
            {
                v128_t ra = wasm_v128_load( near[t] + x ), rb = wasm_v128_load( near[t + 1] + x ), c = wasm_v128_load32_splat( k + t );
                lo = wasm_i32x4_add( lo, wasm_i32x4_dot_i16x8( wasm_i16x8_shuffle( ra, rb, 0,8,1,9,2,10,3,11 ), c ) );
                hi = wasm_i32x4_add( hi, wasm_i32x4_dot_i16x8( wasm_i16x8_shuffle( ra, rb, 4,12,5,13,6,14,7,15 ), c ) );
            }
            v128_t v = wasm_i16x8_narrow_i32x4( wasm_i32x4_shr( lo, 21 ), wasm_i32x4_shr( hi, 21 ) );
            v = wasm_u8x16_narrow_i16x8( v, v );
            if( x + 8 <= dw ) wasm_v128_store64_lane( d + x, v, 0 );
            else { uint8_t tail[16]; wasm_v128_store( tail, v ); memcpy( d + x, tail, dw - x ); }
        }
    }
}

/* Loads a decoded 4:2:0 frame, scaled to the encoder's size. nv12: chroma is interleaved at `u`. */
void enc_load_yuv( const uint8_t *y, int sy, uint8_t *u, int su, uint8_t *v, int sv, int width, int height, int nv12 )
{
    int cw = ( width + 1 ) / 2, ch = ( height + 1 ) / 2, ow = pic_width, oh = pic_height;
    uint8_t *split = 0;
    if( nv12 )
    {
        split = malloc( cw * ch * 2 );
        for( int r = 0; r < ch; r++ )
            for( int c = 0; c < cw; c++ ) { split[r*cw + c] = u[r*su + 2*c]; split[( ch + r )*cw + c] = u[r*su + 2*c + 1]; }
        u = split; v = split + cw * ch; su = sv = cw;
    }
    scale_plane( 0, y, sy, width, height, pic_plane[0], pic_stride[0], ow, oh, 0.5 );
    /* H.264 chroma sits on the left luma column of each pair */
    scale_plane( 2, u, su, cw, ch, pic_plane[1], pic_stride[1], ow/2, oh/2, 0.25 );
    scale_plane( 2, v, sv, cw, ch, pic_plane[2], pic_stride[2], ow/2, oh/2, 0.25 );
    free( split );
}

/* Loads an RGBA picture that already has the encoder's size, as limited-range BT.709. */
void enc_load_rgba( const uint8_t *p )
{
    int w = pic_width, ht = pic_height;
    for( int y = 0; y < ht; y++ )
    {
        uint8_t *d = pic_plane[0] + y * pic_stride[0];
        const uint8_t *s = p + y * w * 4;
        for( int x = 0; x < w; x++ ) d[x] = ( 11966*s[4*x] + 40254*s[4*x+1] + 4064*s[4*x+2] + ( 16 << 16 ) + 32768 ) >> 16;
    }
    for( int y = 0; y < ht/2; y++ )
    {
        uint8_t *u = pic_plane[1] + y * pic_stride[1], *v = pic_plane[2] + y * pic_stride[2];
        const uint8_t *a = p + 2*y * w * 4, *b = a + w * 4;
        for( int x = 0; x < w/2; x++ )
        {
            int r = a[8*x] + a[8*x+4] + b[8*x] + b[8*x+4], g = a[8*x+1] + a[8*x+5] + b[8*x+1] + b[8*x+5], l = a[8*x+2] + a[8*x+6] + b[8*x+2] + b[8*x+6];
            u[x] = ( -6596*r - 22189*g + 28785*l + ( 512 << 16 ) + 131072 ) >> 18;
            v[x] = ( 28785*r - 26145*g - 2640*l + ( 512 << 16 ) + 131072 ) >> 18;
        }
    }
}
