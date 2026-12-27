import express from 'express';
import type {Pool} from 'pg';
import {editionRouter} from '../api/editionRouter.js';
import {check,scoped,type Scope,type Tx} from './store.js';
import {readiness} from './catalogueSync.js';
import type {Card} from './projection.js';

import {admission,customerRoutes,type Online} from './orderingApi.js';
import {withDeals} from './quote.js';
export type Store={binding:Scope; name:string;online?:Online};
export type ReadImage=(c:Tx,s:Scope,id:string)=>Promise<Buffer>;

// Dedicated hosted origin with a server-owned public shop directory. Never mount native order handlers here.
export function storefront(reader:Pool,directory:ReadonlyMap<string,Store>,image:ReadImage,now=Date.now){
  const app=express();
  const api=editionRouter('store');
  const read=(media:boolean):express.RequestHandler=>async(req,res)=>{
    res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
    try{
      const store=directory.get(String(req.params.slug));
      check(store,'shop');
      const s=store.binding;
      const value=await scoped(reader,s,async c=>{
        const [row]=(await c.query(`SELECT i.status,i.review,i.paused,p.peer_paused,p.last_ok,
            a.serial,a.items,a.checked,a.current_inventory
          FROM hybrid.site i LEFT JOIN hybrid.progress p USING(tenant,branch)
          LEFT JOIN hybrid.catalogue a USING(tenant,branch)
          WHERE i.installation=$1 AND i.status='active'`,[s.installation])).rows;
        check(row,'shop');
        if(media)return image(c,s,String(req.params.id));
        const active=(await c.query("SELECT id,owner_id FROM hybrid.asset WHERE published AND class='thumbnail'")).rows;
        const pictures=new Map(active.map(a=>[a.owner_id,a.id]));
        const online=store.online;
        if(online)row.order_peer=(await c.query('SELECT order_peer FROM hybrid.catalogue')).rows[0]?.order_peer;
        const products=(online?withDeals(row.items??[],online):row.items??[]).map(({sha,image,...p}:Card)=>({
          ...p,image:image?pictures.get(p.id)??null:null,
          ...(p.unit==='bundle'&&p.id.startsWith('deal-')?{
            parts:online?.offers?.find(d=>'deal-'+d.id===p.id)?.components.map(({id,quantity})=>({id,quantity}))
          }:{})
        }));
        return {...(online?.mobileLogin?{mobileLogin:true}:{}),name:store.name,serial:row.serial??'0',products,...readiness(row,now()),ordering:online?await admission(row,s,online):false,checkout:!!online};
      },true);
      if(Buffer.isBuffer(value))res.type('image/webp').send(value);
      else res.json(value);
    }catch(error){
      // Unknown or revoked shops must evict cached data. Temporary service failures preserve the draft.
      if(media||error instanceof Error&&error.message==='shop')res.sendStatus(404);
      else res.sendStatus(503);
    }
  };
  api.get('/:slug/catalogue',read(false));
  api.get('/:slug/media/:id',read(true));
  if([...directory.values()].some(d=>d.online))customerRoutes(api,directory);
  app.use('/api/store',express.json({limit:'32kb'}),api);
  const sizeError:express.ErrorRequestHandler=(error,_req,res,next)=>{
    if(error?.status!==413)return next(error);
    res.status(413).set('Cache-Control','no-store').json({reason:'request size'});
  };
  app.use('/api/store',sizeError);
  app.use('/api',(_req,res)=>{res.status(404).json({ordering:false,error:'Unavailable'})});
  return app;
}
