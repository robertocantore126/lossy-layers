#include <stdlib.h>
#include <stdio.h>
#include <setjmp.h>
#include <jpeglib.h>

typedef struct { struct jpeg_error_mgr base; jmp_buf jump; } Error;
typedef struct {
  struct jpeg_compress_struct jpeg;
  Error error;
  unsigned char *output, *row;
  unsigned long size;
  int live;
} Encoder;
static void fail(j_common_ptr jpeg) { longjmp(((Error *)jpeg->err)->jump, 1); }
Encoder *encoder_begin(int width, int height, int quality) {
  if (width < 1 || height < 1 || width > 65500 || height > 65500) return NULL;
  Encoder *e = calloc(1, sizeof(Encoder)); if (!e) return NULL;
  e->jpeg.err = jpeg_std_error(&e->error.base); e->error.base.error_exit = fail;
  if (setjmp(e->error.jump)) { jpeg_destroy_compress(&e->jpeg); free(e); return NULL; }
  jpeg_create_compress(&e->jpeg); e->live = 1;
  jpeg_mem_dest(&e->jpeg, &e->output, &e->size);
  e->jpeg.image_width = width; e->jpeg.image_height = height;
  e->jpeg.input_components = 3; e->jpeg.in_color_space = JCS_RGB;
  jpeg_set_defaults(&e->jpeg); jpeg_set_quality(&e->jpeg, quality, TRUE);
  /* libjpeg-turbo baseline, standard quantization, no mozjpeg trellis. */
  e->jpeg.optimize_coding = FALSE;
  e->jpeg.comp_info[0].h_samp_factor = 2; e->jpeg.comp_info[0].v_samp_factor = 2;
  e->jpeg.comp_info[1].h_samp_factor = e->jpeg.comp_info[1].v_samp_factor = 1;
  e->jpeg.comp_info[2].h_samp_factor = e->jpeg.comp_info[2].v_samp_factor = 1;
  e->row = malloc((size_t)width * 3);
  if (!e->row) { jpeg_destroy_compress(&e->jpeg); free(e); return NULL; }
  jpeg_start_compress(&e->jpeg, TRUE); return e;
}
int encoder_write(Encoder *e, unsigned char *rgba, int rows) {
  if (!e || !e->live || rows < 0 || e->jpeg.next_scanline + rows > e->jpeg.image_height) return 0;
  if (setjmp(e->error.jump)) return 0;
  int width = e->jpeg.image_width;
  for (int y = 0; y < rows; y++) {
    for (int x = 0; x < width; x++) for (int c = 0; c < 3; c++) e->row[x * 3 + c] = rgba[(y * width + x) * 4 + c];
    JSAMPROW row = e->row; if (jpeg_write_scanlines(&e->jpeg, &row, 1) != 1) return 0;
  }
  return 1;
}
int encoder_finish(Encoder *e) {
  if (!e || !e->live || e->jpeg.next_scanline != e->jpeg.image_height) return 0;
  if (setjmp(e->error.jump)) return 0;
  jpeg_finish_compress(&e->jpeg); return 1;
}
unsigned char *encoder_data(Encoder *e) { return e->output; }
unsigned long encoder_size(Encoder *e) { return e->size; }
void encoder_free(Encoder *e) { if (e) { if (e->live) jpeg_destroy_compress(&e->jpeg); free(e->row); free(e->output); free(e); } }
/* Repeat generations without ever allocating the decoded full image. */
Encoder *encoder_transcode(unsigned char *input, int length, int quality) {
  struct jpeg_decompress_struct d = {0}; Error err;
  d.err = jpeg_std_error(&err.base); err.base.error_exit = fail;
  Encoder *e = NULL; unsigned char *rgba = NULL;
  if (setjmp(err.jump)) { jpeg_destroy_decompress(&d); free(rgba); encoder_free(e); return NULL; }
  jpeg_create_decompress(&d); jpeg_mem_src(&d, input, length); jpeg_read_header(&d, TRUE);
  d.out_color_space = JCS_RGB; jpeg_start_decompress(&d);
  e = encoder_begin(d.output_width, d.output_height, quality); if (!e) { jpeg_destroy_decompress(&d); return NULL; }
  rgba = malloc((size_t)d.output_width * 4);
  JSAMPARRAY row = (*d.mem->alloc_sarray)((j_common_ptr)&d, JPOOL_IMAGE, d.output_width * 3, 1);
  while (d.output_scanline < d.output_height) {
    jpeg_read_scanlines(&d, row, 1);
    for (unsigned x = 0; x < d.output_width; x++) { for (int c = 0; c < 3; c++) rgba[x * 4 + c] = row[0][x * 3 + c]; rgba[x * 4 + 3] = 255; }
    if (!encoder_write(e, rgba, 1)) { jpeg_destroy_decompress(&d); free(rgba); encoder_free(e); return NULL; }
  }
  jpeg_finish_decompress(&d); jpeg_destroy_decompress(&d); free(rgba);
  if (!encoder_finish(e)) { encoder_free(e); return NULL; } return e;
}
