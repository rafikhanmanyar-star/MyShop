import { createHash,randomUUID } from 'node:crypto';
import { mkdir,open,readFile,rename,statfs,unlink } from 'node:fs/promises';
import { isAbsolute,join } from 'node:path';
import sharp from 'sharp';
import type { Pool } from 'pg';
import { check,scope,scoped,type Scope,type Tx } from './store.js';
import { prepare } from './catalogueSync.js';
import type { HostExtension, ShopExtension } from './connector.js';

const hash=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const limit=144*1024;
const dimensions={limitInputPixels:16000000,failOn:'warning' as const};
export interface Volume {
  put(s:Scope,id:string,bytes:Buffer):Promise<void>;
  get(s:Scope,id:string):Promise<Buffer>;
}
export class PrivateVolume implements Volume{
  constructor(private root:string,private reserveBytes=64*1024*1024){
    check(isAbsolute(root),'private root');
  }
  private path(s:Scope,id:string){
    scope(s);
    check(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id),'object id');
    const dir=join(this.root,hash(Buffer.from(JSON.stringify([s.tenant,s.branch]))));
    return {dir,file:join(dir,id)};
  }
  async put(s:Scope,id:string,bytes:Buffer){
    const {dir,file}=this.path(s,id);
    await mkdir(dir,{recursive:true,mode:0o700});
    const disk=await statfs(dir);
    check(disk.bavail*disk.bsize>this.reserveBytes+bytes.length,'volume capacity');
    const tmp=join(dir,randomUUID()+'.part');
    try{
      const stream=await open(tmp,'wx',0o600);
      try{await stream.writeFile(bytes);await stream.sync()}finally{await stream.close()}
      check(hash(await readFile(tmp))===hash(bytes),'write integrity');
      await rename(tmp,file);
    }finally{await unlink(tmp).catch(()=>{})}
  }
  get(s:Scope,id:string){return readFile(this.path(s,id).file)}
}
type Asset={id:string;sha:string;bytes:number;owner_id:string;class:string;readers:string[];published:boolean};
async function verified(v:Volume,s:Scope,row:Asset){
  const bytes=await v.get(s,row.id);
  check(bytes.length===row.bytes&&hash(bytes)===row.sha,'media integrity');
  return bytes;
}
async function putAsset(c:Tx,s:Scope,v:Volume,product:string,id:string,version:string,kind:string,mime:string,data:Buffer){
  await v.put(s,id,data);
  await c.query(`INSERT INTO hybrid.asset(tenant,branch,id,version,owner_id,class,mime,bytes,sha)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(tenant,branch,id) DO NOTHING`,
    [s.tenant,s.branch,id,version,product,kind,mime,data.length,hash(data)]);
}

export function localPreview(v:Volume){
  return async(c:Tx,s:Scope,id:string)=>{
    const [asset]=(await c.query(`SELECT a.* FROM hybrid.asset a JOIN hybrid.listing l ON l.image=a.id
      AND l.product=a.owner_id WHERE a.id=$1 AND a.class='thumbnail'`,[id])).rows;
    check(asset,'thumbnail');
    return (await verified(v,s,asset)).toString('base64');
  };
}
// Reuse the existing banner class and private volume for the POS branding editor.
export async function stageBanner(c:Tx,s:Scope,v:Volume,source:unknown){
  check(typeof source==='string'&&source.length<=186000&&/^[A-Za-z0-9+/]+=*$/.test(source),'banner size');
  const data=Buffer.from(source,'base64');
  const image=sharp(data,dimensions);
  const meta=await image.metadata();
  check(['png','webp','jpeg'].includes(meta.format??'')&&(meta.pages??1)===1,'format');
  const bytes=await image.rotate().resize(1280,720,{fit:'inside',withoutEnlargement:true}).webp({quality:82}).toBuffer();
  check(bytes.length<=165000,'banner size');
  const id=randomUUID();
  await putAsset(c,s,v,'branding',id,randomUUID(),'banner','image/webp',bytes);
  return id;
}
export async function previewBanner(c:Tx,s:Scope,v:Volume,id:string){
  const [row]=(await c.query("SELECT * FROM hybrid.asset WHERE class='banner' AND owner_id='branding' AND id=$1",[id])).rows;
  check(row,'banner');
  return (await verified(v,s,row)).toString('base64');
}
export function localUpload(v:Volume){
  return async(c:Tx,s:Scope,product:string,data:Buffer)=>{
    check(data.length>0&&data.length<=4194304,'upload size');
    check((await c.query('SELECT FROM hybrid.items WHERE id=$1',[product])).rowCount,'owner');
    const img=sharp(data,dimensions);
    const meta=await img.metadata();
    check(['png','webp','jpeg'].includes(meta.format??'')&&meta.width&&meta.height
      &&meta.width<=6000&&meta.height<=6000&&(meta.pages??1)===1,'format');
    // Decode fully, auto-orient, strip source profiles, GPS, comments and EXIF.
    const rendered=await img.rotate().resize(480,480,{fit:'inside',withoutEnlargement:true})
      .webp({quality:78}).toBuffer();
    check(rendered.length<=limit,'thumbnail size');
    const [prior]=(await c.query(`SELECT a.*,o.id original_id FROM hybrid.asset a JOIN hybrid.listing l ON l.image=a.id
      JOIN hybrid.asset o ON o.version=a.version AND o.class='original'
      WHERE l.product=$1 AND a.sha=$2 AND o.sha=$3`,[product,hash(rendered),hash(data)])).rows;
    if(prior){
      await v.put(s,prior.original_id,data);
      await v.put(s,prior.id,rendered);
      return prior.id;
    }
    const id=randomUUID(),version=randomUUID();
    await putAsset(c,s,v,product,randomUUID(),version,'original','image/'+meta.format,data);
    await putAsset(c,s,v,product,id,version,'thumbnail','image/webp',rendered);
    return id;
  };
}

export function sender(pool:Pool,s:Scope,v:Volume):ShopExtension{
  return {prepare,async transfer(request,{missing,serial}){
    const bytes=await scoped(pool,s,async c=>{
      const [r]=(await c.query(`SELECT a.* FROM hybrid.asset a JOIN hybrid.listing l ON a.id=l.image
        WHERE l.product=$1 AND a.id=$2 AND a.sha=$3 AND a.class='thumbnail'`,
        [missing.product,missing.id,missing.sha])).rows;
      check(r,'asset changed');
      return verified(v,s,r);
    });
    await request({media:{id:missing.id,serial,data:bytes.toString('base64')}});
  }};
}

export function receiver(v:Volume):NonNullable<HostExtension['media']>{
  return async(c,s,{id,serial,data})=>{
    const [ref]=(await c.query(`SELECT x->>'id' product,x->>'sha' sha FROM hybrid.catalogue h,
      jsonb_array_elements(h.items) x WHERE h.serial=$1 AND x->>'image'=$2`,[serial,id])).rows;
    check(ref,'withdrawn');
    const bytes=Buffer.from(data,'base64');
    check(bytes.length<=limit&&hash(bytes)===ref.sha,'digest');
    const img=sharp(bytes,dimensions);
    const m=await img.metadata();
    check(m.format==='webp'&&m.width&&m.height&&m.width<=480&&m.height<=480&&(m.pages??1)===1
      &&!m.exif&&!m.xmp&&!m.iptc&&!m.icc,'derivative');
    await img.raw().toBuffer();
    const [prior]=(await c.query('SELECT * FROM hybrid.asset WHERE id=$1',[id])).rows;
    check(!prior||prior.sha===ref.sha&&prior.owner_id===ref.product&&prior.class==='thumbnail','version');
    await putAsset(c,s,v,ref.product,id,id,'thumbnail','image/webp',bytes);
    await c.query("UPDATE hybrid.asset SET published=(id=$1) WHERE owner_id=$2 AND class='thumbnail'",[id,ref.product]);
    return {ok:true};
  };
}

export type Principal={tenant:string;branch:string;id:string;role:'staff'|'customer'|'rider'|'reviewer'};
// A principal must come from an authenticated service, never from the public request.
export function gatewayRead(v:Volume){
  return async(c:Tx,s:Scope,id:string,actor?:Principal)=>{
    const [a]=(await c.query('SELECT * FROM hybrid.asset WHERE id=$1',[id])).rows;
    check(a,'missing');
    if(a.class==='thumbnail'){
      check(a.published&&(await c.query(`SELECT FROM hybrid.catalogue h,jsonb_array_elements(h.items) x
        WHERE x->>'id'=$1 AND x->>'image' IS NOT NULL`,[a.owner_id])).rowCount,'private');
    }else if(a.class==='banner')check(a.published,'private');
    else{
      check(actor&&actor.tenant===s.tenant&&actor.branch===s.branch&&a.readers.includes(actor.role+':'+actor.id),'private');
      check((['voice','invoice'].includes(a.class)&&['customer','staff'].includes(actor.role))
        ||(a.class==='proof'&&['rider','customer','reviewer','staff'].includes(actor.role))
        ||(a.class==='original'&&actor.role==='staff'),'private');
    }
    return verified(v,s,a);
  };
}

export async function verifyVolume(c:Tx,s:Scope,v:Volume){
  const damaged:string[]=[];
  const {rows}=await c.query('SELECT * FROM hybrid.asset ORDER BY id');
  for(const row of rows){
    try{await verified(v,s,row)}catch{damaged.push(row.id)}
  }
  return {objects:rows.length,damaged};
}
