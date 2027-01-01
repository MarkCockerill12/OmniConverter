"""Swaps x264's hottest C functions for the SIMD ones in wasm_simd.h. Usage: patch.py <x264 folder>"""
import re,sys
d=sys.argv[1]+'/common/'
def body(s,sig,new):
    i=s.index(sig); j=s.index('{',i); k=s.index('\n}',j); return s[:j]+'{\n'+new+s[k:]
p=open(d+'pixel.c').read()
def mac(s,name,call):
    i=s.index('#define '+name+'( name, lx, ly )'); j=s.index('\n\n',i)
    return s[:i]+f'#define {name}( name, lx, ly ) \\\nstatic int name( pixel *pix1, intptr_t i_stride_pix1, pixel *pix2, intptr_t i_stride_pix2 ) \\\n{{ return {call}( pix1, i_stride_pix1, pix2, i_stride_pix2, lx, ly ); }}'+s[j:]
p=p.replace('#include "common.h"','#include "common.h"\n#include "wasm_simd.h"',1)
p=mac(p,'PIXEL_SAD_C','ws_sad'); p=mac(p,'PIXEL_SSD_C','ws_ssd')
p=body(p,'int x264_pixel_satd_4x4(','    return ws_satd( pix1, i_pix1, pix2, i_pix2, 4 );')
p=body(p,'int x264_pixel_satd_8x4(','    return ws_satd( pix1, i_pix1, pix2, i_pix2, 8 );')
p=p.replace('static NOINLINE int x264_pixel_satd_','static ALWAYS_INLINE int x264_pixel_satd_')
p=body(p,'int sa8d_8x8(','    return ws_sa8d( pix1, i_pix1, pix2, i_pix2 );')
p=body(p,'uint64_t pixel_hadamard_ac(','    return ws_hadamard_ac( pix, stride );')
open(d+'pixel.c','w').write(p)
m=open(d+'mc.c').read().replace('#include "common.h"','#include "common.h"\n#include "wasm_simd.h"',1)
m=body(m,'static inline void pixel_avg(','    ws_avg( dst, i_dst_stride, src1, i_src1_stride, src2, i_src2_stride, i_width, i_height );')
m=body(m,'static inline void pixel_avg_wxh(','    ws_avg( dst, i_dst, src1, i_src1, src2, i_src2, width, height );')
i=m.index('    srcp = &src[i_src_stride];',m.index('static void mc_chroma(')); k=m.index('\n}',i)
m=m[:i]+'    ws_chroma( dstu, dstv, i_dst_stride, src, i_src_stride, cA, cB, cC, cD, i_width, i_height );'+m[k:]
m=m.replace('    pixel *srcp;\n\n    int d8x','    int d8x',1)
def once(s,a,b):
    assert s.count(a)==1,a
    return s.replace(a,b)
m=once(m,'for( int x = -2; x < width+3; x++ )','for( int x = ws_hpel_v( dstv, buf+2, src, stride, -2, width+3 ); x < width+3; x++ )')
m=once(m,'        for( int x = 0; x < width; x++ )\n            dstc[x]','        for( int x = ws_hpel_c( dstc, buf+2, width ); x < width; x++ )\n            dstc[x]')
m=once(m,'        for( int x = 0; x < width; x++ )\n            dsth[x]','        for( int x = ws_hpel_h( dsth, src, width ); x < width; x++ )\n            dsth[x]')
open(d+'mc.c','w').write(m)
q=open(d+'quant.c').read().replace('#include "common.h"','#include "common.h"\n#include "wasm_simd.h"',1)
q=body(q,'static int quant_8x8(','    return ws_quant( dct, mf, bias, 64 );'); q=body(q,'static int quant_4x4(','    return ws_quant( dct, mf, bias, 16 );')
q=body(q,'static int quant_4x4x4(','    int nza = 0;\n    for( int j = 0; j < 4; j++ ) nza |= ws_quant( dct[j], mf, bias, 16 ) << j;\n    return nza;')
open(d+'quant.c','w').write(q)
t=open(d+'dct.c').read().replace('#include "common.h"','#include "common.h"\n#include "wasm_simd.h"',1)
t=body(t,'static void sub4x4_dct(','    ws_sub4x4_dct( dct, pix1, pix2 );')
open(d+'dct.c','w').write(t)
