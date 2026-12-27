import {check,digest,type Tx,type Scope} from './store.js';
import {enqueue} from './queue.js';
import {catalogue,type Card} from './projection.js';
import type {HostExtension,ShopExtension} from './connector.js';

const base=['id','name','category','unit','ratio','increment','maximum','price','available','revision','image','sha'];
const columns=[...base,'taxRate','taxInclusive'];
const canonical=(items:Card[])=>JSON.stringify(items,[...columns,'brand_id','brand']);
const hex=/^[0-9a-f]{64}$/;
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const decimal=(v:unknown)=>typeof v==='string'&&/^\d{1,20}(\.\d{1,4})?$/.test(v);
function validate(items:Card[]){
  check(Array.isArray(items),'items');
  const ids=new Set();
  for(const x of items){
    const fields=x.taxRate===undefined?base:columns;
    const keys=x.brand_id===undefined?fields:[...fields,'brand_id','brand'];
    if(keys!==fields)check([x.brand_id,x.brand].every(v=>typeof v==='string'&&v.length&&v.length<=512),'brand');
    check(Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k)),'fields');
    if(fields===columns)check(Number.isFinite(x.taxRate)&&x.taxRate!>0&&typeof x.taxInclusive==='boolean','tax');
    check([x.id,x.name,x.category,x.unit].every(v=>typeof v==='string'&&v.length>0&&v.length<=512)
      &&!ids.has(x.id)&&decimal(x.price)&&Number(x.price)>0&&decimal(x.available)
      &&decimal(x.increment)&&Number(x.increment)>0&&(x.maximum===null||decimal(x.maximum))
      &&Number.isSafeInteger(x.ratio)&&x.ratio>=1&&hex.test(x.revision)
      &&((x.image===null&&x.sha===null)||(uuid.test(x.image!)&&hex.test(x.sha!))),'card');
    ids.add(x.id);
  }
}

// One repeatable-read transaction. A writer committing after the snapshot leaves its own dirty xid.
// Re-scan even without marks to include expiry, idle proofs and missed invalidations.
export const prepare:ShopExtension['prepare']=async(c,s,peer)=>{
  const [prev]=(await c.query('SELECT serial,hash FROM hybrid.export_state')).rows;
  const outstanding=(await c.query("SELECT FROM hybrid.events WHERE direction='out' AND NOT acked AND kind='catalogue' LIMIT 1")).rowCount;
  if(outstanding)return {busy:true};
  await c.query('DELETE FROM hybrid.dirty');
  const items=await catalogue(c,undefined,peer.brands===true);
  validate(items);
  const body=canonical(items);
  const hash=digest(body);
  let serial=Number(prev?.serial??0);
  if(hash!==prev?.hash||peer.hash!==hash||Number(peer.serial)!==serial){
    serial++;
    const encoded=Buffer.from(body).toString('base64');
    const parts=Math.ceil(encoded.length/9000);
    check(parts<=4096,'catalogue too large');
    for(let part=0;part<parts;part++){
      const content=encoded.slice(part*9000,(part+1)*9000);
      await enqueue(c,s,'shop',{kind:'catalogue',operation:'catalogue-'+serial+'-'+part,
        payload:JSON.stringify({serial,hash,part,parts,content})});
    }
    await c.query(`INSERT INTO hybrid.export_state VALUES($1,$2,$3,$4)
      ON CONFLICT(tenant,branch) DO UPDATE SET hash=$3,serial=$4`,[s.tenant,s.branch,hash,serial]);
  }
  return {serial,hash};
};

async function current(c:Tx){
  const [row]=(await c.query('SELECT serial,hash,items FROM hybrid.catalogue')).rows;
  return {brands:true,serial:Number(row?.serial??0),hash:row&&digest(canonical(row.items))===row.hash?row.hash:null};
}
export const receiveCatalogue:HostExtension['apply']=async(c,s,change)=>{
  const {serial,hash,part,parts,content}=JSON.parse(change.payload);
  const before=(await c.query('SELECT serial FROM hybrid.catalogue')).rows[0];
  check(serial===Number(before?.serial??0)+1&&hex.test(hash)&&Number.isInteger(part)&&part>=0
    &&Number.isInteger(parts)&&part<parts&&parts<=4096&&typeof content==='string'
    &&/^[a-zA-Z0-9+/=]{1,9000}$/.test(content),'snapshot sequence');
  await c.query('INSERT INTO hybrid.chunks VALUES($1,$2,$3,$4,$5)',[s.tenant,s.branch,serial,part,content]);
  if(part+1<parts)return;
  const chunks=(await c.query('SELECT content FROM hybrid.chunks WHERE serial=$1 ORDER BY part',[serial])).rows;
  const body=Buffer.from(chunks.map(x=>x.content).join(''),'base64').toString();
  check(chunks.length===parts&&digest(body)===hash,'snapshot digest');
  const items=JSON.parse(body);
  validate(items);
  check(canonical(items)===body,'snapshot encoding');
  await c.query(`INSERT INTO hybrid.catalogue(tenant,branch,serial,hash,items) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(tenant,branch) DO UPDATE SET serial=$3,hash=$4,items=$5,checked=NULL,current_inventory=false`,
    [s.tenant,s.branch,serial,hash,body]);
  await c.query('DELETE FROM hybrid.chunks WHERE serial=$1',[serial]);
  // Revoke on withdrawal or explicit removal. During replacement preserve a verified fallback.
  await c.query(`UPDATE hybrid.asset a SET published=false WHERE class='thumbnail' AND published AND NOT EXISTS
    (SELECT FROM hybrid.catalogue h,jsonb_array_elements(h.items) x WHERE x->>'id'=a.owner_id AND x->>'image' IS NOT NULL)`);
};

export function hostExtension(media?:HostExtension['media']):HostExtension{
  return {probe:current,apply:receiveCatalogue,media,async after(c,s,request,site){
    const state=await current(c);
    const i=request.inventory;
    const head=(await c.query("SELECT max(rev) n FROM hybrid.events WHERE direction='in'")).rows[0];
    const caughtUp=!!i&&!!state.hash&&state.hash===i.hash&&state.serial===i.serial&&Number(head.n)===request.packet.published.rev;
    // The host lease began BEFORE the inventory scan. A delayed ACK cannot rejuvenate old data.
    await c.query(`UPDATE hybrid.catalogue SET current_inventory=$1,
      checked=CASE WHEN $1 THEN $2::timestamptz-interval '30 seconds' ELSE checked END`,[caughtUp,site.deadline]);
    if(!caughtUp||!media)return {};
    const [missing]=(await c.query(`SELECT x->>'image' id,x->>'sha' sha,x->>'id' product
      FROM hybrid.catalogue h,jsonb_array_elements(h.items) x
      WHERE x->>'image' IS NOT NULL AND NOT EXISTS(SELECT FROM hybrid.asset a
        WHERE a.id::text=x->>'image' AND a.owner_id=x->>'id' AND a.sha=x->>'sha' AND a.published)
      ORDER BY md5((x->>'image')||$1) LIMIT 1`,[String(site.fence)])).rows;
    return {missing,serial:state.serial};
  }};
}

export function readiness(row:any,now=Date.now()){
  const elapsed=(time:Date|null)=>time?now-new Date(time).getTime():Infinity;
  const age=elapsed(row.checked),beat=elapsed(row.last_ok);
  const reason=row.status!=='active'?'disabled':row.review?'recovering':row.paused||row.peer_paused?'paused':
    !(beat>=0&&beat<30000)?'disconnected':!row.current_inventory?'reconciling':
    !(age>=0&&age<60000)?'stale':'current';
  return {reason,checked:row.checked,inventoryCurrent:reason==='current',ordering:false};
}
