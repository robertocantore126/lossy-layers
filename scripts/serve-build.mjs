import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const port=Number(process.argv[2]??5176),root=resolve('dist');
const isolationHeaders=process.env.LOSSY_COI==='1'?{'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'credentialless'}:{};
http.createServer(async(req,res)=>{try{const path=req.url?.split('?')[0],name=path==='/scripts/built-isolation-regression.html'?'../scripts/built-isolation-regression.html':path==='/coi-serviceworker.js'?'coi-serviceworker.js':path==='/artifact.html'?'artifact.html':'index.html';const body=await readFile(resolve(root,name));res.writeHead(200,{'Content-Type':name.endsWith('.js')?'application/javascript; charset=utf-8':'text/html; charset=utf-8','Access-Control-Allow-Origin':'*','Cache-Control':'no-store',...isolationHeaders});res.end(body);}catch{res.writeHead(404,isolationHeaders);res.end('Run npm run build first.');}}).listen(port,'127.0.0.1',()=>console.log(`Built HTML: http://127.0.0.1:${port}/ (isolation ${process.env.LOSSY_COI==='1'?'enabled':'disabled'})`));
