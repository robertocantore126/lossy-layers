import {spawn} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
const runs=[['drag'],['view'],['gpu-tile','--level=0'],['gpu-tile','--level=3'],['gpu-tile','--level=6']],results=[];
for(const [name,...args]of runs){
 console.error('Benchmark: '+[name,...args].join(' '));
 const output=await new Promise((r,j)=>{const child=spawn(process.execPath,[`scripts/bench/${name}.mjs`,...args],{windowsHide:true,stdio:['ignore','pipe','inherit']});let text='';child.stdout.on('data',b=>text+=b);child.on('error',j);child.on('close',code=>code===0?r(text):j(Error(name+' exited '+code)));});
 const data=JSON.parse(output.trim().split('\n').at(-1));results.push({name,args,...data});
}
mkdirSync('stress-output',{recursive:true});const output=resolve('stress-output',`bench-${new Date().toISOString().replace(/[:.]/g,'-')}.json`);writeFileSync(output,JSON.stringify({recordedAt:new Date().toISOString(),results},null,2)+'\n');console.log(JSON.stringify({output,results}));
