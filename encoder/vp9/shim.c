/* One libvpx VP9 encoder behind a handful of plain functions, with the picture loader that feeds it. */
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "vpx/vpx_encoder.h"
#include "vpx/vp8cx.h"
#include "vp9/encoder/vp9_encoder.h"

static vpx_codec_ctx_t codec;
static vpx_codec_enc_cfg_t cfg;
static vpx_image_t img;
static vpx_codec_iter_t iter;
static const vpx_codec_cx_pkt_t *pkt;
static int opened;
/* Full pictures cost about this many times more than the weight of a frame suggests. */
#define KEY_WEIGHT 6
static double quantizers;
static int quantized;
static uint8_t *stats;
static size_t stats_size, stats_room;

/* Room for the other pass's statistics, filled by the caller before pass 2. */
uint8_t *enc_stats( int size )
{
    if( (size_t)size > stats_room ) { free( stats ); stats = malloc( size ); stats_room = size; }
    stats_size = size;
    return stats;
}
uint8_t *enc_stats_data( void ) { return stats; }
int enc_stats_size( void ) { return (int)stats_size; }

/* Bits the running part should spend beyond its plan, or save when below 0. */
extern RATE_CONTROL *enc_rate;
void enc_steer( double bits ) { if( enc_rate ) enc_rate->vbr_bits_off_target += (int64_t)bits; }

/* pass 1 measures the clip, pass 2 writes it at `kbps`. Frames are numbered: one tick is one frame. */
int enc_open( int width, int height, int fps_num, int fps_den, int pass, double kbps, int speed )
{
    if( vpx_codec_enc_config_default( vpx_codec_vp9_cx(), &cfg, 0 ) ) return -1;
    cfg.g_w = width;
    cfg.g_h = height;
    cfg.g_timebase.num = fps_den;
    cfg.g_timebase.den = fps_num;
    cfg.g_threads = 1;
    cfg.g_lag_in_frames = 25;
    cfg.g_pass = pass == 1 ? VPX_RC_FIRST_PASS : VPX_RC_LAST_PASS;
    cfg.rc_end_usage = VPX_VBR;
    cfg.rc_target_bitrate = kbps < 1 ? 1 : (unsigned)( kbps + 0.5 );
    cfg.kf_max_dist = 300;
    cfg.rc_undershoot_pct = cfg.rc_overshoot_pct = 5;
    enc_rate = 0;
    if( pass == 1 ) stats_size = 0;
    else { cfg.rc_twopass_stats_in.buf = stats; cfg.rc_twopass_stats_in.sz = stats_size; }
    if( vpx_codec_enc_init( &codec, vpx_codec_vp9_cx(), &cfg, 0 ) ) return -2;
    opened = 1;
    vpx_codec_control( &codec, VP8E_SET_CPUUSED, speed );
    vpx_codec_control( &codec, VP8E_SET_ENABLEAUTOALTREF, 1 );
    vpx_codec_control( &codec, VP9E_SET_TILE_COLUMNS, 1 );
    vpx_codec_control( &codec, VP9E_SET_FRAME_PARALLEL_DECODING, 0 );
    vpx_codec_control( &codec, VP9E_SET_COLOR_SPACE, VPX_CS_BT_709 );
    vpx_codec_control( &codec, VP9E_SET_COLOR_RANGE, VPX_CR_STUDIO_RANGE );
    quantizers = quantized = 0;
    return vpx_img_alloc( &img, VPX_IMG_FMT_I420, width, height, 32 ) ? 0 : -3;
}
static int feed( const vpx_image_t *picture, int index )
{
    iter = 0;
    if( vpx_codec_encode( &codec, picture, index, 1, 0, VPX_DL_GOOD_QUALITY ) ) return -1;
    return 0;
}
int enc_frame( int index ) { return feed( &img, index ); }
int enc_flush( void ) { return feed( 0, 0 ); }

/* Bytes in the next finished packet, or 0. Statistics are kept here instead. */
int enc_next( void )
{
    while( ( pkt = vpx_codec_get_cx_data( &codec, &iter ) ) )
    {
        if( pkt->kind == VPX_CODEC_CX_FRAME_PKT )
        {
            int q = 0;
            if( !vpx_codec_control( &codec, VP8E_GET_LAST_QUANTIZER_64, &q ) ) { quantizers += q; quantized++; }
            return (int)pkt->data.frame.sz;
        }
        if( pkt->kind != VPX_CODEC_STATS_PKT ) continue;
        size_t size = pkt->data.twopass_stats.sz;
        if( stats_size + size > stats_room )
        {
            stats_room = ( stats_size + size ) * 2;
            stats = realloc( stats, stats_room );
        }
        memcpy( stats + stats_size, pkt->data.twopass_stats.buf, size );
        stats_size += size;
    }
    return 0;
}
const uint8_t *enc_data( void ) { return pkt->data.frame.buf; }
int enc_index( void ) { return (int)pkt->data.frame.pts; }
int enc_key( void ) { return !!( pkt->data.frame.flags & VPX_FRAME_IS_KEY ); }
double enc_quantizer( void ) { return quantized ? quantizers / quantized : 0; }
const char *enc_error( void ) { const char *more = vpx_codec_error_detail( &codec ); return more ? more : vpx_codec_error( &codec ); }

/* How much of a shared budget these frames deserve: libvpx's own rule for weighing frames against each other,
 * plus the full picture that opens every part. */
double enc_weight( void )
{
    const FIRSTPASS_STATS *s = (const FIRSTPASS_STATS *)stats;
    int count = (int)( stats_size / sizeof(*s) ) - 1; /* the last entry is the total */
    double sum = 0;
    for( int i = 0; i < count; i++ ) sum += sqrt( s[i].coded_error * s[i].weight );
    return count > 0 ? sum + KEY_WEIGHT * sqrt( s[0].intra_error ) : 0;
}
void enc_close( void )
{
    if( !opened ) return;
    vpx_codec_destroy( &codec );
    vpx_img_free( &img );
    opened = 0;
}

#define pic_width ( (int)cfg.g_w )
#define pic_height ( (int)cfg.g_h )
#define pic_plane img.planes
#define pic_stride img.stride
#include "../picture.h"
