// Observe the production scheduler on synthetic data. No manual exchange or clock changes.
import {setTimeout as wait} from 'node:timers/promises';

export async function startup({mode,variant,host,local,bridge,remote,read,readiness,mark}){
  const original=remote.send.bind(remote), stop=new AbortController();
  const begin=performance.now(), at=()=>Math.round(performance.now()-begin);
  let active,error,done=false,initial,publication,verified;
  const attempts=[],retries=[];
  const state=async()=>{
    const [r]=(await host.query(`select c.serial,c.order_peer,c.current_inventory,c.checked,jsonb_array_length(c.items) n,
      p.last_ok,p.peer_paused,i.status,i.review,i.paused,
      greatest(0,extract(epoch from i.deadline-clock_timestamp())*1000)::int lease_ms
      from hybrid.catalogue c join hybrid.progress p using(tenant,branch) join hybrid.site i using(tenant,branch)
      where c.tenant=$1`,[mode])).rows;
    const [q]=(await local.query(`select failures,retry_at,reason,
      (select count(*)::int from hybrid.events where direction='out' and not acked) queued,
      (select count(*)::int from hybrid.pending) pending from hybrid.progress where tenant=$1`,[mode])).rows;
    return {r,q};
  };
  initial=(await state()).r;
  remote.send=async(op,data,signal)=>{
    if(op==='acquire'){
      active={start:at(),sent:0};
      attempts.push(active);
    }
    try{
      const res=await original(op,data,signal);
      if(op==='acquire')active.acquired=at();
      if(data.body?.packet){
        active.sent=data.body.packet.events.length;
        active.synced=at();
      }
      if(op==='release')active.released=at();
      return res;
    }catch(e){
      active.failed=op;active.end=at();
      throw e;
    }
  };
  const worker=bridge().run(stop.signal).catch(e=>{error=e}).finally(()=>{done=true});
  try{
    while(at()<110000){
      if(error||done)throw error??Error('connector stopped');
      const {r,q}=await state();
      if(active){
        active.queue=q.queued+q.pending;
        active.peak=Math.max(active.peak??0,active.queue);
        if(active.failed&&q.retry_at&&q.failures>retries.length){
          retries.push({observed:at(),due:at()+Math.round(+q.retry_at-Date.now()),failures:q.failures,leaseLeft:r.lease_ms});
        }
      }
      if(r.n===5000&&Number(r.serial)>Number(initial.serial)){
        publication??=at();
        if(r.order_peer&&readiness(r).inventoryCurrent){
          verified??=at();
          if(active?.released&&r.lease_ms===0){
            const result=await read();
            if(result.ordering&&result.products.some(p=>p.name===mark)){
              return {mode,kind:'startup',variant,count:r.n,initialLease:initial.lease_ms,publication,verified,ready:at(),attempts,retries};
            }
          }
        }
      }
      await wait(80);
    }
    throw Error('startup timeout '+JSON.stringify({variant,attempts,retries,publication,verified}));
  }finally{stop.abort();await worker;remote.send=original}
}

// Interrupt a separate real scheduled instance immediately after the remote lease
// commits. The next worker still has to respect its predecessor's deadline.
export async function interruptAfterAcquire(bridge,remote){
  const original=remote.send.bind(remote),stop=new AbortController();
  let got=false;
  remote.send=async(op,data,signal)=>{
    const r=await original(op,data,signal);
    if(op==='acquire'){got=true;stop.abort()}
    return r;
  };
  try{await bridge().run(stop.signal)}
  finally{remote.send=original}
  if(!got)throw Error('test failed to acquire a lease');
}
