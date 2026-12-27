import type { Pool } from 'pg';
import { check, connectorEnabled, scoped, type Tx, type Scope } from './store.js';
import { editionRouter } from '../api/editionRouter.js';
import { checkRole } from '../middleware/roleMiddleware.js';
import { EDITION } from '../config/edition.js';
import { preview } from './projection.js';

export type Publication = {
  editor: Pool;
  binding: Scope;
  thumbnail?: (c:Tx,s:Scope,id:string)=>Promise<string>;
  upload?: (c:Tx,s:Scope,product:string,data:Buffer)=>Promise<string>;
};
const amount=(x:unknown,positive=false,scale=4)=>{
  if(x==null||x==='')return null;
  check(/^(0|[1-9]\d{0,9})(\.\d+)?$/.test(String(x)) &&
    (String(x).split('.')[1]?.length||0)<=scale && (!positive||Number(x)>0),'amount');
  return String(x);
};
const label=(x:unknown)=>{
  check(x==null||typeof x==='string'&&x.length<=120,'label');
  return (x as string)?.trim()||null;
};
async function change(c:Tx,s:Scope,input:any,upload:Publication['upload']){
  const key=[s.tenant,s.branch];
  switch(input.action){
    case 'warehouse':
      await c.query(`INSERT INTO hybrid.publication VALUES($1,$2,$3,$4)
        ON CONFLICT(tenant,branch) DO UPDATE SET warehouse=$3,safety=$4`,
        [...key,input.warehouse||null,amount(input.safety)??1]);
      break;
    case 'category':
      check(typeof input.enabled==='boolean','category');
      await c.query(`INSERT INTO hybrid.department VALUES($1,$2,$3,$4)
        ON CONFLICT(tenant,branch,category) DO UPDATE SET enabled=$4`,[...key,input.id,input.enabled]);
      break;
    case 'bulk':
      check(Array.isArray(input.ids)&&input.ids.length>0&&input.ids.length<=500&&typeof input.enabled==='boolean','bulk');
      for(const id of [...new Set(input.ids)].sort()){
        await c.query(`INSERT INTO hybrid.listing(tenant,branch,product,visible) VALUES($1,$2,$3,$4)
          ON CONFLICT(tenant,branch,product) DO UPDATE SET visible=$4
          WHERE NOT $4 OR hybrid.listing.visible IS DISTINCT FROM false`,[...key,id,input.enabled]);
      }
      break;
    case 'image': {
      check(upload&&typeof input.data==='string'&&input.data.length<5600000,'image');
      const bytes=Buffer.from(input.data,'base64');
      const image=await upload(c,s,input.id,bytes);
      await c.query(`INSERT INTO hybrid.listing(tenant,branch,product,image) VALUES($1,$2,$3,$4)
        ON CONFLICT(tenant,branch,product) DO UPDATE SET image=$4`,[...key,input.id,image]);
      break;
    }
    case 'removeImage':
      await c.query('UPDATE hybrid.listing SET image=NULL WHERE product=$1',[input.id]);
      break;
    case 'product': {
      const {visible,suspended,ratio}=input;
      check((visible===null||typeof visible==='boolean')&&typeof suspended==='boolean'
        && Number.isInteger(ratio)&&ratio>0&&ratio<=100000,'product');
      await c.query(`INSERT INTO hybrid.listing(tenant,branch,product,visible,suspended,title,department,price,safety,maximum,ratio,step)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT(tenant,branch,product) DO UPDATE SET visible=$4,suspended=$5,title=$6,department=$7,
          price=$8,safety=$9,maximum=$10,ratio=$11,step=$12`,
        [...key,input.id,visible,suspended,label(input.title),label(input.department),amount(input.price,true,2),
          amount(input.safety),amount(input.maximum,true),ratio,amount(input.step,true,2)]);
      break;
    }
    default: throw Error('action');
  }
}

export function publicationRouter(options:Publication){
  const router=editionRouter('shop/publication');
  const action=(edit:boolean)=>async(req:any,res:any)=>{
    const s=options.binding;
    if(!connectorEnabled()||EDITION==='network'&&req.device?.kind!=='main')return res.sendStatus(403);
    try{
      const state=await scoped(options.editor,s,async c=>{
        const match=await c.query(`SELECT m.local_branch FROM hybrid.mapping m JOIN hybrid.site i USING(tenant,branch)
          WHERE i.installation=$1 AND i.status='active' AND m.local_tenant=$2 AND ($3::text IS NULL OR m.local_branch=$3)`,
          [s.installation,req.tenantId,req.branchId??null]);
        check(match.rowCount===1,'mapping');
        if(!edit&&req.query.image){
          check(options.thumbnail,'thumbnail');
          return {data:await options.thumbnail(c,s,String(req.query.image))};
        }
        if(edit)await change(c,s,req.body,options.upload);
        return preview(c);
      },true);
      res.set('Cache-Control','no-store').json(state);
    }catch(e){
      if(e instanceof Error&&e.message==='mapping')return res.sendStatus(403);
      res.status(422).json({error:'Could not update the storefront. Check the selection, quantities or image and try again.'});
    }
  };
  router.get('/',checkRole(['admin']),action(false));
  router.put('/',checkRole(['admin']),action(true));
  return router;
}
