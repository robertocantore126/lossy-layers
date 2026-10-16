// CPU profiles for the bench scripts over one flat CDP page session: the page
// itself and every dedicated worker, existing or started later.
export function profiler(socket,call,{workers=true,page=true,match=url=>url.includes('.worker')}={}){
  const sessions=[];let started=false;
  const start=async sessionId=>{await call('Profiler.enable',{},sessionId);await call('Profiler.setSamplingInterval',{interval:500},sessionId);await call('Profiler.start',{},sessionId);};
  socket.addEventListener('message',event=>{const msg=JSON.parse(event.data);if(msg.method!=='Target.attachedToTarget')return;const {sessionId,targetInfo}=msg.params;
    void (async()=>{try{if(started&&targetInfo.type==='worker'&&match(targetInfo.url)){sessions.push({sessionId,name:targetInfo.url.split('/').pop().split('?')[0]});await start(sessionId);}}catch{}finally{await call('Runtime.runIfWaitingForDebugger',{},sessionId).catch(()=>{});}})();});
  return {
    async start(){started=true;if(page){sessions.push({sessionId:undefined,name:'main'});await start(undefined);}if(workers)await call('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:true,flatten:true});},
    /** Self and inclusive milliseconds per function, per thread kind. */
    async stop(top=30){
      const out={};
      for(const {sessionId,name}of sessions){let cpu;try{cpu=(await call('Profiler.stop',{},sessionId)).profile;}catch{continue;}
        const kind=name==='main'?'main':'workers',acc=out[kind]??={threads:0,busyMs:0,self:new Map(),inclusive:new Map()};acc.threads++;
        const byId=new Map(cpu.nodes.map(n=>[n.id,n])),parent=new Map(),dt=cpu.timeDeltas;for(const n of cpu.nodes)for(const c of n.children??[])parent.set(c,n.id);
        const label=n=>`${n.callFrame.functionName||'(anon)'} ${n.callFrame.url.split('/').pop().split('?')[0]}:${n.callFrame.lineNumber+1}`;
        cpu.samples.forEach((sid,i)=>{const ms=(dt[i+1]??0)/1000,leaf=byId.get(sid),f=leaf.callFrame.functionName;if(f==='(idle)'||f==='(program)')return;acc.busyMs+=ms;
          acc.self.set(label(leaf),(acc.self.get(label(leaf))??0)+ms);const seen=new Set();for(let n=sid;n!==undefined;n=parent.get(n)){const k=label(byId.get(n));if(!seen.has(k)){seen.add(k);acc.inclusive.set(k,(acc.inclusive.get(k)??0)+ms);}}});}
      const rank=m=>[...m].sort((a,b)=>b[1]-a[1]).slice(0,top).map(([k,v])=>[k,Math.round(v)]);
      for(const v of Object.values(out)){v.busyMs=Math.round(v.busyMs);v.self=rank(v.self);v.inclusive=rank(v.inclusive);}
      return out;
    },
  };
}
