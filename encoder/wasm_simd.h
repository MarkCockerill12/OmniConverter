/* WebAssembly SIMD versions of x264's hottest 8-bit C functions. Results are identical to the C code. */
#ifndef X264_WASM_SIMD_H
#define X264_WASM_SIMD_H
#include <wasm_simd128.h>

static ALWAYS_INLINE int ws_sum16( v128_t v ) /* unsigned 16-bit lanes */
{
    v = wasm_u32x4_extadd_pairwise_u16x8( v );
    v = wasm_i32x4_add( v, wasm_i64x2_shuffle( v, v, 1, 0 ) );
    return wasm_i32x4_extract_lane( v, 0 ) + wasm_i32x4_extract_lane( v, 1 );
}
static ALWAYS_INLINE int ws_sum32( v128_t v )
{
    v = wasm_i32x4_add( v, wasm_i64x2_shuffle( v, v, 1, 0 ) );
    return wasm_i32x4_extract_lane( v, 0 ) + wasm_i32x4_extract_lane( v, 1 );
}
static ALWAYS_INLINE v128_t ws_load( const uint8_t *p, int w )
{
    return w == 16 ? wasm_v128_load( p ) : w == 8 ? wasm_v128_load64_zero( p ) : wasm_v128_load32_zero( p );
}
static ALWAYS_INLINE int ws_sad( uint8_t *a, intptr_t sa, uint8_t *b, intptr_t sb, int w, int h )
{
    v128_t sum = wasm_i16x8_splat( 0 );
    for( int y = 0; y < h; y++, a += sa, b += sb )
    {
        v128_t p = ws_load( a, w ), q = ws_load( b, w );
        v128_t d = wasm_v128_or( wasm_u8x16_sub_sat( p, q ), wasm_u8x16_sub_sat( q, p ) );
        sum = wasm_i16x8_add( sum, wasm_u16x8_extadd_pairwise_u8x16( d ) );
    }
    return ws_sum16( sum );
}
static ALWAYS_INLINE int ws_ssd( uint8_t *a, intptr_t sa, uint8_t *b, intptr_t sb, int w, int h )
{
    v128_t sum = wasm_i32x4_splat( 0 );
    for( int y = 0; y < h; y++, a += sa, b += sb )
    {
        v128_t p = ws_load( a, w ), q = ws_load( b, w );
        v128_t d = wasm_i16x8_sub( wasm_u16x8_extend_low_u8x16( p ), wasm_u16x8_extend_low_u8x16( q ) );
        sum = wasm_i32x4_add( sum, wasm_i32x4_dot_i16x8( d, d ) );
        if( w == 16 )
        {
            d = wasm_i16x8_sub( wasm_u16x8_extend_high_u8x16( p ), wasm_u16x8_extend_high_u8x16( q ) );
            sum = wasm_i32x4_add( sum, wasm_i32x4_dot_i16x8( d, d ) );
        }
    }
    return ws_sum32( sum );
}
/* Transposes the 4x4 blocks in the low and high halves independently. */
#define WS_TRANSPOSE4( a, b, c, d ) do { \
    v128_t ab0 = wasm_i16x8_shuffle( a, b, 0,8,2,10,4,12,6,14 ), ab1 = wasm_i16x8_shuffle( a, b, 1,9,3,11,5,13,7,15 ); \
    v128_t cd0 = wasm_i16x8_shuffle( c, d, 0,8,2,10,4,12,6,14 ), cd1 = wasm_i16x8_shuffle( c, d, 1,9,3,11,5,13,7,15 ); \
    a = wasm_i32x4_shuffle( ab0, cd0, 0,4,2,6 ); c = wasm_i32x4_shuffle( ab0, cd0, 1,5,3,7 ); \
    b = wasm_i32x4_shuffle( ab1, cd1, 0,4,2,6 ); d = wasm_i32x4_shuffle( ab1, cd1, 1,5,3,7 ); } while( 0 )
#define WS_HADAMARD4( a, b, c, d ) do { \
    v128_t s0 = wasm_i16x8_add( a, b ), d0 = wasm_i16x8_sub( a, b ), s1 = wasm_i16x8_add( c, d ), d1 = wasm_i16x8_sub( c, d ); \
    a = wasm_i16x8_add( s0, s1 ); b = wasm_i16x8_add( d0, d1 ); c = wasm_i16x8_sub( s0, s1 ); d = wasm_i16x8_sub( d0, d1 ); } while( 0 )
/* |a+b| + |a-b| == 2*max(|a|,|b|) */
#define WS_MAXABS( a, b ) wasm_i16x8_max( wasm_i16x8_abs( a ), wasm_i16x8_abs( b ) )

static ALWAYS_INLINE v128_t ws_diff( const uint8_t *a, const uint8_t *b, int w )
{
    return wasm_i16x8_sub( wasm_u16x8_extend_low_u8x16( ws_load( a, w ) ), wasm_u16x8_extend_low_u8x16( ws_load( b, w ) ) );
}
static ALWAYS_INLINE int ws_satd( uint8_t *p, intptr_t sp, uint8_t *q, intptr_t sq, int w )
{
    v128_t a = ws_diff( p, q, w ), b = ws_diff( p+sp, q+sq, w ), c = ws_diff( p+2*sp, q+2*sq, w ), d = ws_diff( p+3*sp, q+3*sq, w );
    WS_HADAMARD4( a, b, c, d );
    WS_TRANSPOSE4( a, b, c, d );
    v128_t s0 = wasm_i16x8_add( a, b ), d0 = wasm_i16x8_sub( a, b ), s1 = wasm_i16x8_add( c, d ), d1 = wasm_i16x8_sub( c, d );
    return ws_sum16( wasm_i16x8_add( WS_MAXABS( s0, s1 ), WS_MAXABS( d0, d1 ) ) );
}
static ALWAYS_INLINE int ws_sa8d( uint8_t *p, intptr_t sp, uint8_t *q, intptr_t sq )
{
    v128_t r[8];
    for( int i = 0; i < 8; i++ ) r[i] = ws_diff( p+i*sp, q+i*sq, 8 );
    WS_HADAMARD4( r[0], r[1], r[2], r[3] );
    WS_HADAMARD4( r[4], r[5], r[6], r[7] );
    for( int i = 0; i < 4; i++ )
    {
        v128_t t = r[i];
        r[i] = wasm_i16x8_add( t, r[i+4] ); r[i+4] = wasm_i16x8_sub( t, r[i+4] );
    }
    WS_TRANSPOSE4( r[0], r[1], r[2], r[3] );
    WS_TRANSPOSE4( r[4], r[5], r[6], r[7] );
    WS_HADAMARD4( r[0], r[1], r[2], r[3] );
    WS_HADAMARD4( r[4], r[5], r[6], r[7] );
    v128_t sum = wasm_i32x4_splat( 0 );
    for( int i = 0; i < 8; i++ )
    {
        /* the last butterfly pairs the two halves of each row */
        v128_t t = wasm_i16x8_abs( r[i] );
        sum = wasm_i32x4_add( sum, wasm_u32x4_extend_low_u16x8( wasm_i16x8_max( t, wasm_i64x2_shuffle( t, t, 1, 0 ) ) ) );
    }
    return 2 * ws_sum32( sum );
}
static ALWAYS_INLINE uint64_t ws_hadamard_ac( uint8_t *p, intptr_t s )
{
    v128_t r[8], sum4 = wasm_i32x4_splat( 0 ), sum8 = sum4, dc = wasm_i16x8_splat( 0 );
    for( int i = 0; i < 8; i++ ) { r[i] = wasm_u16x8_load8x8( p+i*s ); dc = wasm_i16x8_add( dc, r[i] ); }
    for( int i = 0; i < 8; i += 4 )
    {
        WS_HADAMARD4( r[i], r[i+1], r[i+2], r[i+3] );
        WS_TRANSPOSE4( r[i], r[i+1], r[i+2], r[i+3] );
        WS_HADAMARD4( r[i], r[i+1], r[i+2], r[i+3] );
        for( int j = i; j < i+4; j++ ) sum4 = wasm_i32x4_add( sum4, wasm_u32x4_extadd_pairwise_u16x8( wasm_i16x8_abs( r[j] ) ) );
    }
    for( int i = 0; i < 4; i++ )
    {
        v128_t a = wasm_i16x8_abs( wasm_i16x8_add( r[i], r[i+4] ) ), b = wasm_i16x8_abs( wasm_i16x8_sub( r[i], r[i+4] ) );
        sum8 = wasm_i32x4_add( sum8, wasm_u32x4_extend_low_u16x8( wasm_i16x8_max( a, wasm_i64x2_shuffle( a, a, 1, 0 ) ) ) );
        sum8 = wasm_i32x4_add( sum8, wasm_u32x4_extend_low_u16x8( wasm_i16x8_max( b, wasm_i64x2_shuffle( b, b, 1, 0 ) ) ) );
    }
    uint32_t d = ws_sum16( dc );
    return ((uint64_t)(uint32_t)(2*ws_sum32( sum8 ) - d) << 32) + (uint32_t)(ws_sum32( sum4 ) - d);
}
static ALWAYS_INLINE void ws_avg( uint8_t *dst, intptr_t sd, uint8_t *a, intptr_t sa, uint8_t *b, intptr_t sb, int w, int h )
{
    for( int y = 0; y < h; y++, dst += sd, a += sa, b += sb )
    {
        int x = 0;
        for( ; x+16 <= w; x += 16 ) wasm_v128_store( dst+x, wasm_u8x16_avgr( wasm_v128_load( a+x ), wasm_v128_load( b+x ) ) );
        if( x+8 <= w ) { wasm_v128_store64_lane( dst+x, wasm_u8x16_avgr( wasm_v128_load64_zero( a+x ), wasm_v128_load64_zero( b+x ) ), 0 ); x += 8; }
        if( x+4 <= w ) { wasm_v128_store32_lane( dst+x, wasm_u8x16_avgr( wasm_v128_load32_zero( a+x ), wasm_v128_load32_zero( b+x ) ), 0 ); x += 4; }
        for( ; x < w; x++ ) dst[x] = ( a[x] + b[x] + 1 ) >> 1;
    }
}
static ALWAYS_INLINE void ws_chroma( uint8_t *u, uint8_t *v, intptr_t sd, uint8_t *src, intptr_t ss, int cA, int cB, int cC, int cD, int w, int h )
{
    v128_t A = wasm_i16x8_splat( cA ), B = wasm_i16x8_splat( cB ), C = wasm_i16x8_splat( cC ), D = wasm_i16x8_splat( cD ), R = wasm_i16x8_splat( 32 );
#define WS_BLEND( off ) wasm_u16x8_shr( wasm_i16x8_add( wasm_i16x8_add( wasm_i16x8_add( \
        wasm_i16x8_mul( wasm_u16x8_load8x8( src+off ), A ), wasm_i16x8_mul( wasm_u16x8_load8x8( src+off+2 ), B ) ), wasm_i16x8_add( \
        wasm_i16x8_mul( wasm_u16x8_load8x8( src+ss+off ), C ), wasm_i16x8_mul( wasm_u16x8_load8x8( src+ss+off+2 ), D ) ) ), R ), 6 )
    for( ; h--; u += sd, v += sd, src += ss )
    {
        v128_t lo = WS_BLEND( 0 ), r = wasm_u8x16_narrow_i16x8( lo, w == 8 ? WS_BLEND( 8 ) : lo );
        r = wasm_i8x16_shuffle( r, r, 0,2,4,6,8,10,12,14,1,3,5,7,9,11,13,15 );
        if( w == 8 ) { wasm_v128_store64_lane( u, r, 0 ); wasm_v128_store64_lane( v, r, 1 ); }
        else if( w == 4 ) { wasm_v128_store32_lane( u, r, 0 ); wasm_v128_store32_lane( v, r, 2 ); }
        else { wasm_v128_store16_lane( u, r, 0 ); wasm_v128_store16_lane( v, r, 4 ); }
    }
#undef WS_BLEND
}
/* Half-pixel planes: 6-tap filter down, across, and both. */
static ALWAYS_INLINE v128_t ws_tap( v128_t a, v128_t b, v128_t c, v128_t d, v128_t e, v128_t f )
{
    return wasm_i16x8_add( wasm_i16x8_sub( wasm_i16x8_add( a, f ), wasm_i16x8_mul( wasm_i16x8_add( b, e ), wasm_i16x8_const_splat( 5 ) ) ),
                           wasm_i16x8_mul( wasm_i16x8_add( c, d ), wasm_i16x8_const_splat( 20 ) ) );
}
#define WS_TAP6( load, p, d ) ws_tap( load( (p)-2*(d) ), load( (p)-(d) ), load( p ), load( (p)+(d) ), load( (p)+2*(d) ), load( (p)+3*(d) ) )
static ALWAYS_INLINE v128_t ws_round5( v128_t v ) { v = wasm_i16x8_shr( wasm_i16x8_add( v, wasm_i16x8_const_splat( 16 ) ), 5 ); return wasm_u8x16_narrow_i16x8( v, v ); }
/* Each returns how many pixels it did; the C loop finishes the row. */
static ALWAYS_INLINE int ws_hpel_v( uint8_t *dst, int16_t *buf, uint8_t *src, intptr_t stride, int from, int to )
{
    int x = from;
    for( ; x+8 <= to; x += 8 )
    {
        v128_t v = WS_TAP6( wasm_u16x8_load8x8, src+x, stride );
        wasm_v128_store( buf+x, v );
        wasm_v128_store64_lane( dst+x, ws_round5( v ), 0 );
    }
    return x;
}
static ALWAYS_INLINE int ws_hpel_h( uint8_t *dst, uint8_t *src, int to )
{
    int x = 0;
    for( ; x+8 <= to; x += 8 ) wasm_v128_store64_lane( dst+x, ws_round5( WS_TAP6( wasm_u16x8_load8x8, src+x, 1 ) ), 0 );
    return x;
}
static ALWAYS_INLINE int ws_hpel_c( uint8_t *dst, int16_t *buf, int to )
{
    int x = 0;
    const v128_t k0 = wasm_i16x8_const( 1,-5,1,-5,1,-5,1,-5 ), k1 = wasm_i16x8_const( 20,512,20,512,20,512,20,512 ), one = wasm_i16x8_const_splat( 1 );
    for( ; x+8 <= to; x += 8 )
    {
        int16_t *p = buf+x;
        v128_t af = wasm_i16x8_add( wasm_v128_load( p-2 ), wasm_v128_load( p+3 ) ), be = wasm_i16x8_add( wasm_v128_load( p-1 ), wasm_v128_load( p+2 ) );
        v128_t cd = wasm_i16x8_add( wasm_v128_load( p ), wasm_v128_load( p+1 ) );
        v128_t lo = wasm_i32x4_add( wasm_i32x4_dot_i16x8( wasm_i16x8_shuffle( af, be, 0,8,1,9,2,10,3,11 ), k0 ), wasm_i32x4_dot_i16x8( wasm_i16x8_shuffle( cd, one, 0,8,1,9,2,10,3,11 ), k1 ) );
        v128_t hi = wasm_i32x4_add( wasm_i32x4_dot_i16x8( wasm_i16x8_shuffle( af, be, 4,12,5,13,6,14,7,15 ), k0 ), wasm_i32x4_dot_i16x8( wasm_i16x8_shuffle( cd, one, 4,12,5,13,6,14,7,15 ), k1 ) );
        v128_t r = wasm_i16x8_narrow_i32x4( wasm_i32x4_shr( lo, 10 ), wasm_i32x4_shr( hi, 10 ) );
        wasm_v128_store64_lane( dst+x, wasm_u8x16_narrow_i16x8( r, r ), 0 );
    }
    return x;
}
static ALWAYS_INLINE int ws_quant( int16_t *dct, uint16_t *mf, uint16_t *bias, int n )
{
    v128_t nz = wasm_i32x4_splat( 0 );
    for( int i = 0; i < n; i += 8 )
    {
        v128_t c = wasm_v128_load( dct+i ), m = wasm_v128_load( mf+i ), s = wasm_i16x8_shr( c, 15 );
        v128_t a = wasm_u16x8_add_sat( wasm_i16x8_abs( c ), wasm_v128_load( bias+i ) );
        a = wasm_i16x8_shuffle( wasm_u32x4_extmul_low_u16x8( a, m ), wasm_u32x4_extmul_high_u16x8( a, m ), 1,3,5,7,9,11,13,15 );
        a = wasm_i16x8_sub( wasm_v128_xor( a, s ), s );
        nz = wasm_v128_or( nz, a );
        wasm_v128_store( dct+i, a );
    }
    return wasm_v128_any_true( nz );
}
static ALWAYS_INLINE void ws_sub4x4_dct( int16_t *dct, uint8_t *p, uint8_t *q )
{
    v128_t a = ws_diff( p, q, 4 ), b = ws_diff( p+FENC_STRIDE, q+FDEC_STRIDE, 4 );
    v128_t c = ws_diff( p+2*FENC_STRIDE, q+2*FDEC_STRIDE, 4 ), d = ws_diff( p+3*FENC_STRIDE, q+3*FDEC_STRIDE, 4 );
#define WS_DCT1 do { \
    v128_t s03 = wasm_i16x8_add( a, d ), s12 = wasm_i16x8_add( b, c ), d03 = wasm_i16x8_sub( a, d ), d12 = wasm_i16x8_sub( b, c ); \
    a = wasm_i16x8_add( s03, s12 ); b = wasm_i16x8_add( wasm_i16x8_add( d03, d03 ), d12 ); \
    c = wasm_i16x8_sub( s03, s12 ); d = wasm_i16x8_sub( d03, wasm_i16x8_add( d12, d12 ) ); } while( 0 )
    /* rows, then columns; the C code stores the result transposed */
    WS_TRANSPOSE4( a, b, c, d );
    WS_DCT1;
    WS_TRANSPOSE4( a, b, c, d );
    WS_DCT1;
    WS_TRANSPOSE4( a, b, c, d );
#undef WS_DCT1
    wasm_v128_store( dct, wasm_i64x2_shuffle( a, b, 0, 2 ) );
    wasm_v128_store( dct+8, wasm_i64x2_shuffle( c, d, 0, 2 ) );
}
#endif
