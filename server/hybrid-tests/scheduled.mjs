// Disposable driver only. Run the same Connector.run/expiryLoop as the application.
// No manual .once(), scheduler clock edits or fabricated heartbeat timestamps here.
import {setTimeout as wait} from 'node:timers/promises';

function stats(values){
  const sorted=[...values].sort((a,b)=>a-b);
  const pct=n=>sorted[Math.ceil(sorted.length*n)-1];
  return {n:values.length,p50:pct(.50),p95:pct(.95),p99:pct(.99),max:sorted.at(-1)};
}

export async function scheduledLoad({mode,count,host,local,remote,bridge,read,send,draft,sale,row,stock,readiness,ageOrder}){
  const stop=new AbortController();
  const original=remote.send.bind(remote);
  const sizes=[],out=[],back=[],normal=[];
  let lost=0,cut=0,restored=0,submitted=0,queuedAhead=0,recovered=0,resumed=0,trigger=false;
  let peak=0,age=0,beat=0,lastCheck=0,longestGap=0,unverified=0,attempts=0,active=0;
  let error,done=false;
  const queue=async()=>+(await local.query(`select (select count(*) from hybrid.pending)+
    (select count(*) from hybrid.events where direction='out' and not acked) n`)).rows[0].n;
  const measure=async(bucket)=>{
    const t=performance.now();
    await sale();
    bucket.push(+(performance.now()-t).toFixed(1));
  };
  const begin=Date.now();
  remote.send=async(op,data,signal)=>{
    if(cut&&!restored&&op!=='release'){
      lost++;
      throw Error('synthetic link interruption');
    }
    active++;
    try{
      const request=Buffer.byteLength(JSON.stringify({scope:remote.binding,op,data}));
      const r=await original(op,data,signal);
      sizes.push(request,Buffer.byteLength(JSON.stringify(r)));
      if(r.packet){
        attempts++;
        if(trigger&&!cut&&r.packet.events.some(e=>e.kind==='intent')){
          // The first inventory packet has committed at the host. Local outcome
          // generation follows this reply, behind the remaining catalogue packets.
          cut=Date.now();
        }
      }
      return r;
    }finally{active--}
  };
  const run=bridge().run(stop.signal).catch(e=>{error=e}).finally(()=>{done=true});
  async function health(){
    if(error||done)throw error??Error('scheduler stopped unexpectedly');
    const [r]=(await host.query(`SELECT c.current_inventory,c.checked,c.order_peer,jsonb_array_length(c.items) n,
      p.last_ok,p.peer_paused,i.status,i.review,i.paused
      FROM hybrid.catalogue c JOIN hybrid.progress p USING(tenant,branch) JOIN hybrid.site i USING(tenant,branch)
      WHERE c.tenant=$1`,[mode])).rows;
    const now=Date.now();
    peak=Math.max(peak,await queue());
    if(submitted){
      if(r.checked)lastCheck=+r.checked;
      else unverified++;
      age=Math.max(age,now-lastCheck);
      beat=Math.max(beat,now-Number(r.last_ok));
      if(r.current_inventory)longestGap=Math.max(longestGap,now-Number(r.checked));
    }
    return r.n===count&&r.order_peer&&readiness(r,now).inventoryCurrent?r:null;
  }
  try{
    let current;
    while(!(current=await health())){
      if(Date.now()-begin>100000)throw Error('initial publication timeout');
      await wait(250);
    }
    const warmMs=Date.now()-begin;
    if(!(await read()).ordering)throw Error('not accepting after publication');
    const before=await stock(),d=await draft();
    lastCheck=+current.checked;
    trigger=true;submitted=Date.now();
    await send(d);
    let next=Date.now(),observed=false,held;
    while(!resumed||!recovered){
      const now=Date.now();
      if(now-submitted>155000)throw Error('scheduled catch-up timeout '+JSON.stringify({cut,restored,peak,recovered,resumed,lost}));
      if(cut&&!restored&&now-cut>=33500)restored=now;
      // Continue physical sales through outage and the first six seconds of recovery.
      if(now>=next&&(!restored||now-restored<6000)){
        await measure(!cut?normal:!restored?out:back);next=now+450;
      }
      const ok=await health();
      if(cut&&!observed&&(await row(d.id))?.state==='awaiting'){
        held=await stock();
        queuedAhead=+(await local.query(`select count(*) n from hybrid.events where direction='out' and not acked
          and kind='catalogue' and rev<(select rev from hybrid.events where operation=$1)`,['outcome-'+d.id+'-1'])).rows[0].n;
        observed=true;
      }
      if(cut&&!restored&&now-cut>31000&&ok)throw Error('ordering open after heartbeat loss');
      if(restored){
        const state=(await host.query('select state from hybrid.orders where tenant=$1 and id=$2',[mode,d.id])).rows[0].state;
        if(state==='awaiting'&&!recovered)recovered=Date.now();
        if(ok&&!resumed&&(await read()).ordering)resumed=Date.now();
      }
      await wait(220);
    }
    const reserved=await row(d.id);
    if(!observed||reserved.state!=='awaiting'||held.held!==before.held+1)throw Error('reservation not reconciled');
    // Only the order clock advances. The actual timer task must release the hold,
    // write the expiry and replicate it without an open POS screen.
    ageOrder(+reserved.expires+1);
    const changed=Date.now();
    while((await row(d.id)).state!=='expired'){
      if(Date.now()-changed>8000)throw Error('expiry task timeout');
      await wait(50);
    }
    const expiryMs=Date.now()-changed;
    ageOrder(undefined);
    let received;
    do{
      await wait(200);
      received=(await host.query('select state from hybrid.orders where tenant=$1 and id=$2',[mode,d.id])).rows[0].state;
      if(Date.now()-changed>65000)throw Error('expiry not replicated');
    }while(received!=='expired');
    const final=await stock();
    if(before.physical-final.physical!==normal.length+out.length+back.length||final.held!==before.held)throw Error('stock mismatch');
    while(active)await wait(20);
    await wait(80);
    return {mode,kind:'scheduled',count,warmMs,id:d.id,cart:d.cart,first:stats(normal),outage:stats(out),
      recovery:stats(back),sales:stats([...normal,...out,...back]),peak,queuedAhead,attempts,lost,
      durationMs:restored-cut,receivedMs:recovered-restored,resumedMs:resumed-restored,
      maxPacket:Math.max(...sizes),packets:stats(sizes),age,beat,longestGap,unverified,
      heartbeatMissed:beat>=30000,inventoryMissed:age>=60000,expiryMs,received,before,held,final};
  }finally{
    ageOrder(undefined);
    stop.abort();await run;remote.send=original;
  }
}
