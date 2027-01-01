"""Small source changes to libvpx. Usage: patch_vp9.py <libvpx folder>"""
import sys
root = sys.argv[1] + "/vp9/"
def change(name, *pairs):
    text = open(root + name).read()
    for old, new in pairs:
        assert text.count(old) == 1, old
        text = text.replace(old, new)
    open(root + name, "w").write(text)

change("encoder/vp9_temporal_filter.c",
    ("// Copied from vpx_convolve8_c(). Possible", "void vpx_convolve12_wasm(const uint8_t *s, int ss, uint8_t *d, int ds, const int16_t *fx, const int16_t *fy, int w, int h);\n// Copied from vpx_convolve8_c(). Possible"),
    ("  uint8_t temp[BW * (BH + MAX_FILTER_TAP - 1)];\n", "  if (x_step_q4 == 16 && y_step_q4 == 16) {\n    vpx_convolve12_wasm(src, (int)src_stride, dst, (int)dst_stride, filter[x0_q4], filter[y0_q4], w, h);\n    return;\n  }\n  uint8_t temp[BW * (BH + MAX_FILTER_TAP - 1)];\n"))
# Checking every position for the smoothed reference frames costs far more time than it saves bits.
change("encoder/vp9_temporal_filter.c", ("const SEARCH_METHODS search_method = MESH;", "const SEARCH_METHODS search_method = NSTEP;"))
# The page balances the bytes of all parts, so it can hand a running part more or fewer of them.
change("encoder/vp9_firstpass.c",
    ("void vp9_twopass_postencode_update(VP9_COMP *cpi) {", "RATE_CONTROL *enc_rate;\nvoid vp9_twopass_postencode_update(VP9_COMP *cpi) {"),
    ("  rc->vbr_bits_off_target += rc->base_frame_target - rc->projected_frame_size;\n", "  rc->vbr_bits_off_target += rc->base_frame_target - rc->projected_frame_size;\n  enc_rate = rc;\n"))
# One picture per call at the end of a part too, so the worker can report and listen in between.
change("vp9_cx_iface.c", ("          cx_data_sz -= size;\n          if (is_one_pass_svc", "          cx_data_sz -= size;\n          if (!img) break;\n          if (is_one_pass_svc"))
