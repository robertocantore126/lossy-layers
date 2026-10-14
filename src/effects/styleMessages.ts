import type {FxDraw,StyledLayer} from './render';
export type WireFx=Omit<FxDraw,'canvas'>&{width:number;height:number;data:Uint8ClampedArray<ArrayBuffer>};
export type WireStyle=Omit<StyledLayer,'below'|'inner'|'above'>&{below:WireFx[];inner:WireFx[];above:WireFx[]};
