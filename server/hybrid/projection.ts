import { check, digest, type Tx } from './store.js';

// PostgreSQL div on nonnegative numerics floors whole increments without binary floating point.
export async function preview(c:Tx,ids?:string[]){
  const [cfg]=(await c.query('SELECT warehouse,safety FROM hybrid.publication')).rows;
  const warehouses=(await c.query('SELECT * FROM hybrid.warehouses ORDER BY name,id')).rows;
  const categories=(await c.query(`SELECT a.*,coalesce(d.enabled,false) enabled
    FROM hybrid.categories a LEFT JOIN hybrid.department d ON a.id=d.category ORDER BY a.name,a.id`)).rows;
  const ready=warehouses.some(w=>w.id===cfg?.warehouse);
  const products=(await c.query(`
    WITH base AS (
      SELECT p.*,l.visible,coalesce(l.suspended,false) suspended,l.price,l.title,l.department,l.safety,l.maximum,
      coalesce(l.ratio,1) ratio,trim_scale(l.step)::text step,l.image,a.sha,
      coalesce(l.step,CASE WHEN lower(trim(p.unit)) IN ('kg','g','l','litre','liter','ml','m','meter','metre')
        AND coalesce(l.ratio,1)=1 THEN .01 ELSE 1 END) increment,
      coalesce(sub.name,main.name,'Other') category,coalesce(ds.enabled,dm.enabled,false) inherited,
      (p.category_id IS NULL OR main.active IS TRUE) AND
      (p.subcategory_id IS NULL OR (sub.active IS TRUE AND sub.parent_id=p.category_id)) category_ok
      FROM (SELECT * FROM hybrid.items WHERE $2::text[] IS NULL OR id=ANY($2)) p LEFT JOIN hybrid.listing l ON p.id=l.product
      LEFT JOIN hybrid.asset a ON a.id=l.image AND a.class='thumbnail' AND a.owner_id=p.id
      LEFT JOIN hybrid.categories main ON main.id=p.category_id
      LEFT JOIN hybrid.categories sub ON sub.id=p.subcategory_id
      LEFT JOIN hybrid.department dm ON dm.category=p.category_id
      LEFT JOIN hybrid.department ds ON ds.category=p.subcategory_id
    )
    SELECT *,coalesce(price,retail_price*ratio)::numeric(22,2) effective,
      trim_scale(div(greatest(0,net-coalesce(safety,$1::numeric)*ratio),increment*ratio)*increment)::text available
    FROM base ORDER BY id`,[cfg?.safety??1,ids??null])).rows.map(p=>{
      const reason=!p.is_active?'Inactive product':!p.category_ok?'Category archived or missing':
        p.suspended?'Suspended':p.visible===false?'Explicitly excluded':
        !p.visible&&!p.inherited?'Category offline':!ready?'Select an active warehouse':
        !(Number(p.effective)>0)?'Price required':!p.unit?.trim()?'Selling unit missing':
        p.maximum&&Number(p.maximum)<Number(p.increment)?'Cap below minimum increment':
        p.ratio>1&&!Number.isInteger(Number(p.increment))?'Packs require whole increments':'';
      return {...p,reason};
    });
  return {warehouse:cfg?.warehouse??null,safety:cfg?.safety??'1',warehouses,categories,products};
}

export type Card={brand?:string;brand_id?:string;taxRate?:number;taxInclusive?:boolean;id:string;name:string;category:string;unit:string;ratio:number;increment:string;
  available:string;maximum:string|null;price:string;revision:string;image:string|null;sha:string|null};
export async function catalogue(c:Tx,ids?:string[],brands=false):Promise<Card[]>{
  const {products}=await preview(c,ids);
  // Catalogue-only (WP04) installations have no orders or tax projection.
  const [schema]=(await c.query("SELECT to_regclass('hybrid.orders') IS NOT NULL AS ordering,to_regclass('hybrid.item_brand') IS NOT NULL AS brands")).rows;
  const labels=new Map<string,{brand:string;brand_id:string}>();
  if(brands&&schema.brands){
    const rows=await c.query("SELECT * FROM hybrid.item_brand WHERE length(brand) BETWEEN 1 AND 512 AND length(brand_id) BETWEEN 1 AND 512");
    for(const {id,brand,brand_id} of rows.rows)labels.set(id,{brand,brand_id});
  }
  const tax=new Map<string,{rate:string;inclusive:boolean;verified:boolean}>();
  if(schema.ordering){
    const rows=await c.query('SELECT * FROM hybrid.item_tax WHERE $1::text[] IS NULL OR id=ANY($1)',[ids??null]);
    for(const r of rows.rows)tax.set(r.id,r);
  }
  return products.filter(p=>!p.reason&&(!schema.ordering||tax.get(p.id)?.verified)).map(p=>{
    const t=tax.get(p.id),rate=Number(t?.rate??0);
    check(Number.isFinite(rate)&&rate>=0,'tax rate');
    const quote={id:p.id,unit:p.unit,ratio:p.ratio,increment:p.increment,maximum:p.maximum,price:p.effective,
      ...(rate?{taxRate:rate,taxInclusive:t!.inclusive}:{})};
    return {...quote,...labels.get(p.id),name:p.title||p.name,category:p.department||p.category,available:p.available,
      revision:digest(JSON.stringify(quote)),image:p.image,sha:p.sha};
  });
}
