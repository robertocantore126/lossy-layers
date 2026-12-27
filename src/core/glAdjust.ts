import { ctx2d, newCanvas, resizeCanvas } from './canvas';
import type { Adjustment } from './types';
import type { Filter } from '../filters/types';
import { CUBE, cubeOf } from '../filters/cube';

const vertex = `#version 300 es
precision highp float;
out vec2 uv;
void main(){ vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2); uv=p; gl_Position=vec4(p*2.-1.,0.,1.); }`;
const fragment = `#version 300 es
precision highp float;
uniform sampler2D image, maskImage, lut;
uniform highp sampler3D cube;
uniform float opacity, threshold;
uniform int kind, masked, colorize;
uniform vec3 hslChange, gradientFrom, gradientTo;
uniform vec4 nativeValues;
uniform float gradientMix;
in vec2 uv; out vec4 result;
float hue(float p,float q,float t){ t=fract(t); if(t<1./6.)return p+(q-p)*6.*t; if(t<.5)return q; if(t<2./3.)return p+(q-p)*(2./3.-t)*6.; return p; }
vec3 cubeColor(vec3 c){
 vec3 at=c*32., lo=min(floor(at),vec3(31.)), f=at-lo, s; ivec3 o=ivec3(lo), m, n;
 if(f.r>=f.g){if(f.g>=f.b){m=ivec3(1,0,0);n=ivec3(1,1,0);s=f.rgb;}else if(f.r>=f.b){m=ivec3(1,0,0);n=ivec3(1,0,1);s=f.rbg;}else{m=ivec3(0,0,1);n=ivec3(1,0,1);s=f.brg;}}
 else{if(f.b>=f.g){m=ivec3(0,0,1);n=ivec3(0,1,1);s=f.bgr;}else if(f.b>=f.r){m=ivec3(0,1,0);n=ivec3(0,1,1);s=f.gbr;}else{m=ivec3(0,1,0);n=ivec3(1,1,0);s=f.grb;}}
 return texelFetch(cube,o,0).rgb*(1.-s.x)+texelFetch(cube,o+m,0).rgb*(s.x-s.y)+texelFetch(cube,o+n,0).rgb*(s.y-s.z)+texelFetch(cube,o+ivec3(1),0).rgb*s.z;
}
vec3 adjust(vec3 c){
 if(kind==5) return cubeColor(c);
 if(kind==4){c=clamp(c*nativeValues.x,0.,1.);c=clamp((c-.5)*nativeValues.y+.5,0.,1.);float sat=nativeValues.z;vec3 l=vec3(dot(c,vec3(.213,.715,.072)));c=clamp(l+(c-l)*sat,0.,1.);float co=cos(nativeValues.w),si=sin(nativeValues.w);return vec3(dot(c,vec3(.213+.787*co-.213*si,.715-.715*co-.715*si,.072-.072*co+.928*si)),dot(c,vec3(.213-.213*co+.143*si,.715+.285*co+.140*si,.072-.072*co-.283*si)),dot(c,vec3(.213-.213*co-.787*si,.715-.715*co+.715*si,.072+.928*co+.072*si)));}

 if(kind==0) return vec3(texelFetch(lut,ivec2(int(round(c.r*255.)),0),0).r,texelFetch(lut,ivec2(int(round(c.g*255.)),0),0).g,texelFetch(lut,ivec2(int(round(c.b*255.)),0),0).b);
 if(kind==1) return vec3(dot(c,vec3(.299,.587,.114))*255.>=threshold?1.:0.);
 if(kind==3) return mix(c,mix(gradientFrom,gradientTo,dot(c,vec3(.299,.587,.114))),gradientMix);
 float mx=max(c.r,max(c.g,c.b)), mn=min(c.r,min(c.g,c.b)), d=mx-mn, l=(mx+mn)*.5, s=0.,h=0.;
 if(d>0.){s=l>.5?d/(2.-mx-mn):d/(mx+mn); if(mx==c.r)h=(c.g-c.b)/d+(c.g<c.b?6.:0.);else if(mx==c.g)h=(c.b-c.r)/d+2.;else h=(c.r-c.g)/d+4.;h/=6.;}
 if(colorize==1){h=fract(hslChange.x);s=clamp(.25+hslChange.y*.75,0.,1.);}else{h=fract(h+hslChange.x);s=hslChange.y>=0.?s+(1.-s)*hslChange.y*s:s*(1.+hslChange.y);}
 l=hslChange.z>=0.?l+(1.-l)*hslChange.z:l*(1.+hslChange.z);s=clamp(s,0.,1.);l=clamp(l,0.,1.);
 float q=l<.5?l*(1.+s):l+s-l*s,p=2.*l-q; return s<=0.?vec3(l):vec3(hue(p,q,h+1./3.),hue(p,q,h),hue(p,q,h-1./3.));
}
void main(){vec2 v=vec2(uv.x,1.-uv.y);vec4 b=texture(image,v);vec3 a=round(clamp(adjust(b.rgb),0.,1.)*255.)/255.;float k=opacity*(masked==1?texture(maskImage,v).a:1.);result=vec4(mix(b.rgb,a,k),b.a);}`;

class GLAdjust {
  readonly canvas = newCanvas(1, 1);
  private gl: WebGL2RenderingContext | null;
  private program: WebGLProgram | null = null;
  private textures: WebGLTexture[] = [];
  private key = '';
  private cubeKey = '';
  constructor() {
    this.gl = this.canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true, alpha: true });
    this.canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); this.program = null; });
    this.canvas.addEventListener('webglcontextrestored', () => { this.key = ''; this.cubeKey = ''; this.initialize(); });
    this.initialize();
  }
  private initialize(): void {
    const g = this.gl;
    if (!g || g.isContextLost()) return;
    const compile = (type: number, text: string): WebGLShader | null => {
      const s = g.createShader(type); if (!s) return null; g.shaderSource(s, text); g.compileShader(s);
      if (!g.getShaderParameter(s, g.COMPILE_STATUS)) { g.deleteShader(s); return null; } return s;
    };
    const v = compile(g.VERTEX_SHADER, vertex), f = compile(g.FRAGMENT_SHADER, fragment), p = g.createProgram();
    if (!v || !f || !p) return;
    g.attachShader(p, v); g.attachShader(p, f); g.linkProgram(p); g.deleteShader(v); g.deleteShader(f);
    if (!g.getProgramParameter(p, g.LINK_STATUS)) { g.deleteProgram(p); return; }
    this.program = p;
    this.textures = [0, 1, 2, 3].map(() => g.createTexture()!);
  }
  run(source: HTMLCanvasElement, mask: HTMLCanvasElement | null, opacity: number, adjustment: Adjustment, filter: Filter): HTMLCanvasElement | null {
    const modes: Record<string, number> = { 'levels-io': 0, invert: 0, posterize: 0, threshold: 1, 'hue-saturation': 2, 'gradient-map': 3, levels: 4, curves: 0 };
    const kind = modes[adjustment.filterId] ?? (filter.tone ? 0 : filter.colourMap ? 5 : undefined), g = this.gl, p = this.program;
    if (kind === undefined || !g || !p || g.isContextLost() || Math.max(source.width, source.height) > g.getParameter(g.MAX_TEXTURE_SIZE)) return null;
    resizeCanvas(this.canvas, source.width, source.height);
    g.useProgram(p); g.viewport(0, 0, source.width, source.height); g.disable(g.BLEND);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    const upload = (unit: number, src: HTMLCanvasElement): void => {
      g.activeTexture(g.TEXTURE0 + unit); g.bindTexture(g.TEXTURE_2D, this.textures[unit]!);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.NEAREST); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.NEAREST);
      g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE); g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
      g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, src);
    };
    upload(0, source); if (mask) upload(1, mask);
    const key = JSON.stringify(adjustment);
    if (kind === 0 && key !== this.key) {
      const ramp = newCanvas(256, 1), c = ctx2d(ramp), data = c.createImageData(256, 1);
      for (let i = 0; i < 256; i++) { data.data.set([i, i, i, 255], i * 4); }
      c.putImageData(data, 0, 0); upload(2, filter.apply(ramp, adjustment.values)); this.key = key;
    }
    if (kind === 5 && key !== this.cubeKey) {
      g.activeTexture(g.TEXTURE3); g.bindTexture(g.TEXTURE_3D, this.textures[3]!);
      g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MIN_FILTER, g.NEAREST); g.texParameteri(g.TEXTURE_3D, g.TEXTURE_MAG_FILTER, g.NEAREST);
      g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, false);
      g.texImage3D(g.TEXTURE_3D, 0, g.RGBA16F, CUBE, CUBE, CUBE, 0, g.RGBA, g.FLOAT, cubeOf(filter, adjustment.values)!); this.cubeKey = key;
    }
    // Bound for every kind: two sampler types may not share a unit in one draw.
    for (const [name, unit] of [['image', 0], ['maskImage', 1], ['lut', 2], ['cube', 3]] as const) g.uniform1i(g.getUniformLocation(p, name), unit);
    g.uniform1i(g.getUniformLocation(p, 'kind'), kind); g.uniform1i(g.getUniformLocation(p, 'masked'), mask ? 1 : 0);
    g.uniform1f(g.getUniformLocation(p, 'opacity'), opacity);
    const v = adjustment.values, number = (key: string, fallback: number) => typeof v[key] === 'number' ? v[key] as number : fallback;
    g.uniform4f(g.getUniformLocation(p, 'nativeValues'), number('brightness',100)/100, number('contrast',100)/100, number('saturate',100)/100, number('hue',0)*Math.PI/180);
    g.uniform1f(g.getUniformLocation(p, 'threshold'), number('level', 128));
    g.uniform3f(g.getUniformLocation(p, 'hslChange'), number('hue', 0) / 360, number('sat', 0) / 100, number('light', 0) / 100);
    g.uniform1i(g.getUniformLocation(p, 'colorize'), v['colorize'] ? 1 : 0);
    for (const [param, name, fallback] of [['from', 'gradientFrom', '#000000'], ['to', 'gradientTo', '#ffffff']]) {
      const hex = String(v[param!] ?? fallback).slice(1);
      g.uniform3f(g.getUniformLocation(p, name!), parseInt(hex.slice(0, 2), 16) / 255, parseInt(hex.slice(2, 4), 16) / 255, parseInt(hex.slice(4, 6), 16) / 255);
    }
    g.uniform1f(g.getUniformLocation(p, 'gradientMix'), number('mix', 100) / 100);
    g.drawArrays(g.TRIANGLES, 0, 3);
    return g.getError() === g.NO_ERROR ? this.canvas : null;
  }
}
let shared: GLAdjust | undefined;
export function glAdjust(source: HTMLCanvasElement, mask: HTMLCanvasElement | null, opacity: number, adjustment: Adjustment, filter: Filter): HTMLCanvasElement | null {
  try { return (shared ??= new GLAdjust()).run(source, mask, opacity, adjustment, filter); } catch { return null; }
}
