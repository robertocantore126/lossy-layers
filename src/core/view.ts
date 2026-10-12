/** Camera coordinates are document pixels; viewport coordinates are CSS pixels. */
export interface ViewState {
  readonly centerX: number;
  readonly centerY: number;
  readonly zoom: number;
}

export class ViewCamera {
  private state: ViewState = { centerX: 0.5, centerY: 0.5, zoom: 1 };

  get value(): ViewState { return { ...this.state }; }

  setCenter(x: number, y: number): void {
    if (Number.isFinite(x) && Number.isFinite(y)) this.state = { ...this.state, centerX: x, centerY: y };
  }

  setZoom(zoom: number): void {
    if (Number.isFinite(zoom) && zoom > 0) this.state = { ...this.state, zoom };
  }

  /** Move the artwork by a delta in CSS pixels, without document bounds. */
  pan(dx: number, dy: number): void {
    this.setCenter(this.state.centerX - dx / this.state.zoom, this.state.centerY - dy / this.state.zoom);
  }

  toDocument(x: number, y: number, width: number, height: number): { x: number; y: number } {
    return { x: this.state.centerX + (x - width / 2) / this.state.zoom,
      y: this.state.centerY + (y - height / 2) / this.state.zoom };
  }

  toViewport(x: number, y: number, width: number, height: number): { x: number; y: number } {
    return { x: width / 2 + (x - this.state.centerX) * this.state.zoom,
      y: height / 2 + (y - this.state.centerY) * this.state.zoom };
  }

  /** Keep the document point under the viewport anchor fixed while zooming. */
  zoomAbout(zoom: number, x: number, y: number, width: number, height: number): void {
    const anchor = this.toDocument(x, y, width, height);
    this.setZoom(zoom);
    this.setCenter(anchor.x - (x - width / 2) / this.state.zoom,
      anchor.y - (y - height / 2) / this.state.zoom);
  }
}
