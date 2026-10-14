import {newReadableCanvas,ctx2d} from '../core/canvas';
import {renderStyle,type FxDraw} from './render';
import type {WireFx} from './styleMessages';
import type {LayerStyle,GlobalLight} from './style';
interface Request {id:number;bitmap:ImageBitmap;style:LayerStyle;scale:number;limit:number;light:GlobalLight}
declare function postMessage(message:unknown,transfer?:Transferable[]):void;
addEventListener('message',(event:MessageEvent<Request>)=>{
  const request=event.data;
  try {
    const source=newReadableCanvas(request.bitmap.width,request.bitmap.height);
    ctx2d(source).drawImage(request.bitmap,0,0);request.bitmap.close();
    const result=renderStyle(source,request.style,request.scale,request.limit,request.light);
    const transferred=new Map<HTMLCanvasElement,Uint8ClampedArray<ArrayBuffer>>();
    const encode=(fx:FxDraw):WireFx=>{
      const canvas=fx.canvas;let data=transferred.get(canvas);
      if(!data){data=ctx2d(canvas).getImageData(0,0,canvas.width,canvas.height).data;transferred.set(canvas,data);}
      return{blend:fx.blend,alpha:fx.alpha,width:canvas.width,height:canvas.height,data};
    };
    const wire=result?{...result,below:result.below.map(encode),inner:result.inner.map(encode),above:result.above.map(encode)}:null;
    postMessage({id:request.id,result:wire},[...transferred.values()].map(data=>data.buffer));
  } catch(error){request.bitmap.close();postMessage({id:request.id,error:String(error)});}
});
