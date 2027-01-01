/* One x264 encoder behind a handful of plain functions, with the picture loader that feeds it. */
#include <stdint.h>
#include <string.h>
#include "x264.h"

static x264_t *h;
static x264_param_t param;
static x264_picture_t in, out;
static x264_nal_t *nal;
static int nals;

/* Lowest level from 4.0 that allows the clip. Left to itself x264 picks one from each part's own bitrate,
 * and the headers of the parts would differ. */
static void fix_level( double peak_kbps )
{
    int mbs = ( ( param.i_width + 15 ) / 16 ) * ( ( param.i_height + 15 ) / 16 );
    double rate = mbs * ( (double)param.i_fps_num / param.i_fps_den );
    const x264_level_t *l = x264_levels;
    while( l[1].level_idc && ( l->level_idc < 40 || l->frame_size < mbs || l->mbps < rate || l->dpb < mbs * param.i_frame_reference || l->bitrate * 1.25 < peak_kbps ) ) l++;
    param.i_level_idc = l->level_idc;
    param.analyse.i_mv_range = l->mv_range;
}

/* peak_kbps: the highest rate any part of the clip gets.
 * pass 1: constant quality `crf`, writes /stats. pass 2: average `kbps`, reads /stats. */
int enc_open( const char *preset, int width, int height, int fps_num, int fps_den, int pass, double kbps, double crf, double peak_kbps )
{
    if( x264_param_default_preset( &param, preset, 0 ) < 0 ) return -1;
    param.i_log_level = X264_LOG_ERROR;
    param.i_threads = 1;
    param.i_width = width;
    param.i_height = height;
    param.i_csp = X264_CSP_I420;
    param.i_fps_num = fps_num;
    param.i_fps_den = fps_den;
    param.b_vfr_input = 1;
    param.i_timebase_num = 1;
    param.i_timebase_den = 90000;
    param.b_repeat_headers = 0;
    param.b_annexb = 0;
    param.b_stitchable = 1; /* the parts share one set of headers */
    param.rc.f_rate_tolerance = 0.1f; /* land on the byte goal, so no part has to be redone */
    param.i_keyint_max = 250;
    param.vui.i_colorprim = param.vui.i_transfer = param.vui.i_colmatrix = 1;
    param.rc.psz_stat_out = param.rc.psz_stat_in = "/stats";
    if( pass == 1 )
    {
        param.rc.i_rc_method = X264_RC_CRF;
        param.rc.f_rf_constant = crf;
        param.rc.b_stat_write = 1;
        x264_param_apply_fastfirstpass( &param );
    }
    else
    {
        param.rc.i_rc_method = X264_RC_ABR;
        param.rc.i_bitrate = kbps < 1 ? 1 : (int)( kbps + 0.5 );
        param.rc.b_stat_read = 1;
    }
    fix_level( peak_kbps );
    if( x264_param_apply_profile( &param, "high" ) < 0 ) return -1;
    h = x264_encoder_open( &param );
    if( !h ) return -2;
    return x264_picture_alloc( &in, X264_CSP_I420, width, height );
}
int enc_headers( void ) { return x264_encoder_headers( h, &nal, &nals ); }
int enc_nal_count( void ) { return nals; }
int enc_nal_type( int i ) { return nal[i].i_type; }
int enc_nal_size( int i ) { return nal[i].i_payload; }
uint8_t *enc_nal_data( int i ) { return nal[i].p_payload; }
int enc_frame( double pts ) { in.i_pts = (int64_t)pts; in.i_type = X264_TYPE_AUTO; return x264_encoder_encode( h, &nal, &nals, &in, &out ); }
int enc_flush( void ) { return x264_encoder_delayed_frames( h ) ? x264_encoder_encode( h, &nal, &nals, 0, &out ) : -1; }
double enc_pts( void ) { return (double)out.i_pts; }
int enc_key( void ) { return out.b_keyframe; }
void enc_close( void ) { if( h ) { x264_encoder_close( h ); x264_picture_clean( &in ); h = 0; } }

#define pic_width param.i_width
#define pic_height param.i_height
#define pic_plane in.img.plane
#define pic_stride in.img.i_stride
#include "picture.h"
