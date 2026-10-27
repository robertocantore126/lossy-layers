fn lum(c:vec3f)->f32 {return dot(c,vec3f(.3,.59,.11));}
fn sat(c:vec3f)->f32 {return max(c.r,max(c.g,c.b))-min(c.r,min(c.g,c.b));}
fn clipColor(color:vec3f)->vec3f {
 var c=color;let l=lum(c);let n=min(c.r,min(c.g,c.b));let x=max(c.r,max(c.g,c.b));
 if(n<0.){c=vec3f(l)+(c-vec3f(l))*l/(l-n);}if(x>1.){c=vec3f(l)+(c-vec3f(l))*(1.-l)/(x-l);}return c;
}
fn setLum(c:vec3f,l:f32)->vec3f{return clipColor(c+vec3f(l-lum(c)));}
fn setSat(c:vec3f,s:f32)->vec3f {let lo=min(c.r,min(c.g,c.b));let hi=max(c.r,max(c.g,c.b));if(hi<=lo){return vec3f(0.);}return (c-vec3f(lo))*s/(hi-lo);}
fn channel(b:f32,s:f32,mode:u32)->f32 {
 switch mode {
 case 1u:{return b*s;}case 2u:{return b+s-b*s;}case 3u:{return select(2.*b*s,1.-2.*(1.-b)*(1.-s),b>.5);}
 case 4u:{return max(b,s);}case 5u:{return min(b,s);}case 6u:{return abs(b-s);}case 7u:{return b+s-2.*b*s;}
 case 8u:{return select(2.*b*s,1.-2.*(1.-b)*(1.-s),s>.5);}
 case 9u:{let d=select(((16.*b-12.)*b+4.)*b,sqrt(b),b>.25);return select(b-(1.-2.*s)*b*(1.-b),b+(2.*s-1.)*(d-b),s>.5);}
 case 10u:{if(b==0.){return 0.;}if(s==1.){return 1.;}return min(1.,b/(1.-s));}
 case 11u:{if(b==1.){return 1.;}if(s==0.){return 0.;}return 1.-min(1.,(1.-b)/s);}
 default:{return s;}
 }
}
fn blend(b:vec3f,s:vec3f,mode:u32)->vec3f {
 switch mode {case 13u:{return setLum(setSat(s,sat(b)),lum(b));}case 14u:{return setLum(setSat(b,sat(s)),lum(b));}case 15u:{return setLum(s,lum(b));}case 16u:{return setLum(b,lum(s));}default:{return vec3f(channel(b.r,s.r,mode),channel(b.g,s.g,mode),channel(b.b,s.b,mode));}}
}
fn over(b:vec4f,s:vec4f,mode:u32)->vec4f {
 if(mode==12u){return min(vec4f(1.),b+s);}
 // destination-over: the source slides under what is there (outside strokes).
 if(mode==100u){return b+s*(1.-b.a);}
 // Unpremultiplied colour, kept in [0,1] as the CPU's 8-bit channels are. A
 // faint float texel (a blurred inner shadow's edge) divides to above 1; in
 // clipColor that made 0/0 when x==l>1, and the NaN turned every later
 // layer at that pixel black.
 let bc=clamp(b.rgb/max(b.a,.000001),vec3f(0.),vec3f(1.));let sc=clamp(s.rgb/max(s.a,.000001),vec3f(0.),vec3f(1.));
 return vec4f((1.-s.a)*b.rgb+(1.-b.a)*s.rgb+b.a*s.a*blend(bc,sc,mode),s.a+b.a*(1.-s.a));
}
