import {randomUUID} from 'node:crypto';
import {check,digest,policy,type Scope,type Tx} from './store.js';

export const queues=`
 CREATE TABLE hybrid.events(
  tenant text NOT NULL,branch text NOT NULL,direction text NOT NULL CHECK(direction IN ('in','out')),
  rev bigint NOT NULL CHECK(rev>0),id uuid NOT NULL,operation text NOT NULL,kind text NOT NULL,
  payload jsonb NOT NULL,previous text NOT NULL,hash text NOT NULL,acked boolean NOT NULL DEFAULT false,
  PRIMARY KEY(tenant,branch,direction,rev),UNIQUE(tenant,branch,direction,id),
  FOREIGN KEY(tenant,branch) REFERENCES hybrid.site(tenant,branch));
 CREATE TABLE hybrid.effects(
  tenant text NOT NULL,branch text NOT NULL,operation text NOT NULL,kind text NOT NULL,payload jsonb NOT NULL,
  PRIMARY KEY(tenant,branch,operation), FOREIGN KEY(tenant,branch) REFERENCES hybrid.site(tenant,branch));
 CREATE TABLE hybrid.pending(
  tenant text NOT NULL,branch text NOT NULL,id uuid DEFAULT gen_random_uuid(),PRIMARY KEY(tenant,branch,id));
 CREATE TABLE hybrid.progress(
  tenant text NOT NULL,branch text NOT NULL,failures int NOT NULL DEFAULT 0, retry_at timestamptz,
  last_ok timestamptz, reason text,peer_paused boolean NOT NULL DEFAULT true,
  PRIMARY KEY(tenant,branch),FOREIGN KEY(tenant,branch) REFERENCES hybrid.site(tenant,branch));
 ${['events','effects','pending','progress'].map(policy).join('\n')}
 GRANT SELECT,INSERT ON hybrid.events,hybrid.effects TO hybrid_worker;
 GRANT UPDATE(acked) ON hybrid.events TO hybrid_worker;
 GRANT SELECT,DELETE ON hybrid.pending TO hybrid_worker;
 GRANT SELECT,INSERT,UPDATE ON hybrid.progress TO hybrid_worker;
 GRANT SELECT ON hybrid.events,hybrid.progress,hybrid.pending,hybrid.effects TO hybrid_control;`;
export const revision2=`ALTER TABLE hybrid.events ADD COLUMN recorded_version int NOT NULL DEFAULT 1 CHECK(recorded_version IN(1,2));
 ALTER TABLE hybrid.events ALTER COLUMN recorded_version SET DEFAULT 2;
 CREATE INDEX bridge_unacked ON hybrid.events(tenant,branch,rev) WHERE direction='out' AND NOT acked;`;

export type Change={operation:string;kind:'changed'|'rider'|'catalogue'|'intent'|'outcome';payload:string};
type Event=Change & {id:string;rev:number;previous:string;hash:string};
type Tip={rev:number;hash:string};
export type Effect=(c:Tx,s:Scope,change:Change)=>Promise<void>;
const start={rev:0,hash:'0'};
const batch=16;
export const maxIntentBytes=48*1024;
// Reserve 64 KiB for packet metadata, inventory proof and the TLS API envelope.
const eventBudget=192*1024;
const idPattern=/^[A-Za-z0-9_-]{1,96}$/;
function valid(change:Change,side:'shop'|'host'){
  check(typeof change.operation==='string'&&idPattern.test(change.operation),'operation');
  if(change.kind===(side==='shop'?'outcome':'intent')){
    check(typeof change.payload==='string'&&Buffer.byteLength(change.payload)<=(change.kind==='intent'?maxIntentBytes:9000),'order size');
    return;
  }
  if(side==='shop'&&change.kind==='catalogue'){
    check(typeof change.payload==='string'&&change.payload.length<=10000,'catalogue size');
    return;
  }
  check(side==='shop' ? change.kind==='changed'&&change.payload==='refresh'
    : change.kind==='rider'&&['picked','arrived','delivered','failed'].includes(change.payload),'forbidden change');
}
function hash(s:Scope,e:Omit<Event,'hash'>) {
  // An installation can be replaced. The logical history belongs to its tenant and branch.
  return digest(JSON.stringify([s.tenant,s.branch,e.rev,e.id,e.operation,e.kind,e.payload,e.previous]));
}
const columns='rev::int,id,operation,kind,payload,previous,hash';
async function tip(c:Tx,direction:'in'|'out',acked=false):Promise<Tip>{
  return (await c.query(`SELECT rev::int,hash FROM hybrid.events WHERE direction=$1
   AND ($2::boolean=false OR acked) ORDER BY rev DESC LIMIT 1`,[direction,acked])).rows[0]||start;
}
async function save(c:Tx,s:Scope,direction:string,e:Event,acked:boolean) {
  await c.query(`INSERT INTO hybrid.events(tenant,branch,direction,rev,id,operation,kind,payload,previous,hash,acked)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [s.tenant,s.branch,direction,e.rev,e.id,e.operation,e.kind,JSON.stringify(e.payload),e.previous,e.hash,acked]);
}
async function serialize(c:Tx,s:Scope){
  await c.query('SELECT pg_advisory_xact_lock(302,hashtext($1))',[s.tenant+'/'+s.branch]);
}
// Call with the transaction that records the source change. Retries normally keep the same event ID.
export async function enqueue(c:Tx,s:Scope,side:'shop'|'host',change:Change,id:string=randomUUID()){
  valid(change,side);
  await serialize(c,s);
  const existing=(await c.query(`SELECT ${columns} FROM hybrid.events WHERE direction='out' AND id=$1`,[id])).rows[0];
  if(existing){
    check(existing.operation===change.operation&&existing.kind===change.kind&&existing.payload===change.payload,'id conflict');
    return existing as Event;
  }
  const before=await tip(c,'out');
  const e={id,rev:before.rev+1,previous:before.hash,operation:change.operation,kind:change.kind,payload:change.payload};
  const record={...e,hash:hash(s,e)};
  await save(c,s,'out',record,false);
  return record;
}

export async function flushPending(c:Tx,s:Scope) {
  const pending=await c.query('DELETE FROM hybrid.pending WHERE id IN (SELECT id FROM hybrid.pending ORDER BY id LIMIT 64) RETURNING id');
  for(const {id} of pending.rows){
    await enqueue(c,s,'shop',{operation:id,kind:'changed',payload:'refresh'},id);
  }
}

export async function receive(c:Tx,s:Scope,from:'shop'|'host',e:Event,apply?:Effect){
  valid(e,from);
  check(['changed','rider'].includes(e.kind)||apply,'unsupported event');
  check(Number.isSafeInteger(e.rev)&&e.rev>0&&typeof e.id==='string'&&e.hash===hash(s,e),'invalid event');
  await serialize(c,s);
  const prior=(await c.query("SELECT hash FROM hybrid.events WHERE direction='in' AND id=$1",[e.id])).rows[0];
  if(prior){check(prior.hash===e.hash,'id conflict');return 'duplicate'}
  const before=await tip(c,'in');
  check(e.rev===before.rev+1&&e.previous===before.hash,'revision gap');
  const result=await c.query(`INSERT INTO hybrid.effects VALUES($1,$2,$3,$4,$5)
    ON CONFLICT DO NOTHING RETURNING operation`,[s.tenant,s.branch,e.operation,e.kind,JSON.stringify(e.payload)]);
  if(!result.rowCount){
    const [priorEffect]=(await c.query('SELECT kind,payload FROM hybrid.effects WHERE operation=$1',[e.operation])).rows;
    check(priorEffect.kind===e.kind&&priorEffect.payload===e.payload,'business conflict');
  }else if(apply)await apply(c,s,{operation:e.operation,kind:e.kind,payload:e.payload});
  await save(c,s,'in',e,true);
  return result.rowCount?'applied':'repeated operation';
}

// Both versions use the same immutable digest. v1 uses ordered tuples, v2 named fields.
export function decode(v:number,wire:any):Event {
  check(v===1||v===2,'protocol');
  if(v===2){check(wire&&typeof wire==='object'&&!Array.isArray(wire),'event');return wire}
  check(Array.isArray(wire)&&wire.length===7,'tuple');
  const [id,rev,operation,kind,payload,previous,hash]=wire;
  return {id,rev,operation,kind,payload,previous,hash};
}
export async function packet(c:Tx,v:number,paused:boolean,acceptIntents=false) {
  check(v===1||v===2,'protocol');
  const events=(await c.query(`SELECT ${columns} FROM hybrid.events WHERE direction='out' AND NOT acked ORDER BY rev LIMIT $1`,[batch])).rows;
  const wire:any[]=[];
  let bytes=2;
  for(const e of events){
    if(e.kind==='intent'&&!acceptIntents)break;
    const next=v===2?e:[e.id,e.rev,e.operation,e.kind,e.payload,e.previous,e.hash];
    bytes+=Buffer.byteLength(JSON.stringify(next))+(wire.length?1:0);
    if(bytes>eventBudget){check(wire.length,'event budget');break}
    wire.push(next);
  }
  return {v,paused,published:await tip(c,'out'),received:await tip(c,'in'),confirmed:await tip(c,'out',true),events:wire};
}
async function matches(c:Tx,dir:string,t:Tip) {
  if(t.rev===0)return t.hash===start.hash;
  const {rows:[r]}=await c.query('SELECT hash FROM hybrid.events WHERE direction=$1 AND rev=$2',[dir,t.rev]);
  return r?.hash===t.hash;
}
export async function consistent(c:Tx,peer:Awaited<ReturnType<typeof packet>>) {
  for(const t of [peer.received,peer.published,peer.confirmed])
    check(t&&Number.isSafeInteger(t.rev)&&t.rev>=0&&typeof t.hash==='string','bad checkpoint');
  const localIn=await tip(c,'in'),localAck=await tip(c,'out',true);
  return peer.received.rev>=localAck.rev && peer.confirmed.rev<=localIn.rev && peer.published.rev>=localIn.rev
    && (peer.published.rev!==localIn.rev||peer.published.hash===localIn.hash)
    && await matches(c,'in',peer.confirmed) && await matches(c,'out',peer.received);
}
export async function consume(c:Tx,s:Scope,from:'shop'|'host',p:Awaited<ReturnType<typeof packet>>,apply?:Effect){
  check(Array.isArray(p.events)&&p.events.length<=batch&&typeof p.paused==='boolean','batch');
  for(const raw of p.events){
    const event=decode(p.v,raw);
    check(event.rev<=p.published.rev&&(event.rev!==p.published.rev||event.hash===p.published.hash),'publication mismatch');
    await receive(c,s,from,event,apply);
  }
  await c.query("UPDATE hybrid.events SET acked=true WHERE direction='out' AND NOT acked AND rev<=$1",[p.received.rev]);
  await c.query(`INSERT INTO hybrid.progress(tenant,branch,peer_paused,last_ok) VALUES($1,$2,$3,clock_timestamp())
    ON CONFLICT(tenant,branch) DO UPDATE SET peer_paused=$3,last_ok=clock_timestamp(),failures=0,retry_at=NULL,reason=NULL`,
    [s.tenant,s.branch,p.paused]);
}
