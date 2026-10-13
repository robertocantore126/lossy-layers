export interface JpegModule {
  HEAPU8: Uint8Array;
  _malloc(size: number): number;
  _free(pointer: number): void;
  _encoder_begin(width: number, height: number, quality: number): number;
  _encoder_write(encoder: number, pixels: number, rows: number): number;
  _encoder_finish(encoder: number): number;
  _encoder_data(encoder: number): number;
  _encoder_size(encoder: number): number;
  _encoder_free(encoder: number): void;
  _encoder_transcode(input: number, length: number, quality: number): number;
}
export default function initialize(options?: object): Promise<JpegModule>;
