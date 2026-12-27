import React, { useEffect, useState } from 'react';
import { useAuth } from '../../../context/AuthContext';
import { IS_STANDALONE } from '../../../config/edition';
import { apiClient } from '../../../services/apiClient';
import './publication.css';

const url='/shop/publication';
type Product={
  id:string; name:string; unit:string; inherited:boolean; visible:boolean|null; suspended:boolean;
  reason:string; price:string|null; retail_price:string; safety:string|null; title:string|null;
  department:string|null; category:string; maximum:string|null; ratio:number; step:string|null;
  available:string; image:string|null; increment:string;
};
type State={
  warehouse:string|null; safety:string; warehouses:{id:string;name:string}[];
  categories:{id:string;name:string;enabled:boolean;active:boolean}[]; products:Product[];
};

export default function Publication(){
  const {user}=useAuth();
  return IS_STANDALONE && user?.role==='admin'?<PublicationControl/>:null;
}

function Thumbnail({id}:{id:string}){
  const [src,set]=useState('');
  useEffect(()=>{
    let active=true;
    apiClient.get<{data:string}>(url+'?image='+encodeURIComponent(id))
      .then(r=>{if(active&&r.data)set('data:image/webp;base64,'+r.data)}).catch(()=>{});
    return ()=>{active=false};
  },[id]);
  return src?<img alt="Current storefront thumbnail" src={src} style={{width:72,borderRadius:8}}/>:null;
}
const number=(n:string|null)=>n==null?'':String(Number(n));

export function PublicationControl(){
  const [data,set]=useState<State>();
  const [open,show]=useState(false);
  const [focus,select]=useState('');
  const [selected,mark]=useState<string[]>([]);
  const [query,search]=useState('');
  const [busy,wait]=useState(false);
  const [error,fail]=useState('');
  useEffect(()=>{let live=true;apiClient.get<State>(url).then(d=>{if(live&&d?.products)set(d)}).catch(()=>{});
    return ()=>{live=false}},[]);
  if(!data)return null;
  const save=async(input:object)=>{
    wait(true);fail('');
    try{set(await apiClient.put<State>(url,input));mark([])}
    catch{fail('Could not save. Check the selection, numbers or image and retry.')}
    finally{wait(false)}
  };
  const list=data.products.filter(p=>p.name.toLowerCase().includes(query.trim().toLowerCase()));
  const item=list.find(i=>i.id===focus)??list[0];
  const fields=(form:HTMLFormElement)=>Object.fromEntries(new FormData(form));
  return <>
    <button className="text-sm font-semibold text-primary self-start" onClick={()=>show(true)}>Online catalogue</button>
    {open&&<div className="publication-shade">
      <section role="dialog" aria-label="Online catalogue" className="publication">
        <header><div><small>ITEMS &amp; STOCK</small><h2>Online catalogue</h2></div>
          <button onClick={()=>{mark([]);show(false)}}>Close</button></header>
        {error&&<p role="alert">{error}</p>}
        <fieldset disabled={busy}>
          <form className="pub-settings" onSubmit={e=>{e.preventDefault();save({action:'warehouse',...fields(e.currentTarget)})}}>
            <label>Fulfillment warehouse<select name="warehouse" defaultValue={data.warehouse??''}>
              <option value="">None · hide all items</option>
              {data.warehouses.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}
            </select></label>
            <label>Shop safety stock<input name="safety" type="number" min="0" step=".0001" required defaultValue={number(data.safety)}/></label>
            <button className="primary">Save shop settings</button>
          </form>
          <h3>Category defaults</h3>
          <div className="pub-row">{data.categories.map(c=><label key={c.id}>
            <input type="checkbox" checked={c.enabled} disabled={!c.active}
              onChange={e=>save({action:'category',id:c.id,enabled:e.target.checked})}/> {c.name}{!c.active&&' (archived)'}
          </label>)}</div>
          <p>Explicit exclusions, suspensions and inactive items stay offline. Local sales are unaffected.</p>
          <div className="pub-split">
            <div><input placeholder="Find a product" value={query} onChange={e=>{mark([]);search(e.target.value)}}/>
              <div className="pub-row"><button disabled={busy} onClick={()=>mark(list.slice(0,500).map(p=>p.id))}>Select up to 500</button>
                {[true,false].map(enabled=><button key={String(enabled)} disabled={busy||!selected.length}
                  onClick={()=>save({action:'bulk',ids:selected,enabled})}>{enabled?'Include':'Exclude'} ({selected.length})</button>)}</div>
              {list.map(p=><div key={p.id} className={'pub-item '+(p.id===item?.id?'chosen':'')}>
                <input type="checkbox" aria-label={'Select '+p.name} disabled={busy||(selected.length>=500&&!selected.includes(p.id))} checked={selected.includes(p.id)}
                  onChange={e=>mark(e.target.checked?[...selected,p.id]:selected.filter(id=>id!==p.id))}/>
                <button onClick={()=>select(p.id)}>{p.name}<small>{p.reason||'Listed · '+p.available+' available'}</small></button>
              </div>)}
            </div>
            {item&&<div key={JSON.stringify(item)}>
              <div className="pub-row">{item.image&&<Thumbnail key={item.image} id={item.image}/>}
                <h3>{item.name}</h3><b>{item.reason||number(item.available)+' available online'}</b></div>
              <form onSubmit={e=>{
                e.preventDefault();const f=fields(e.currentTarget);
                save({...f,action:'product',id:item.id,visible:f.visible==='inherit'?null:f.visible==='on',
                  suspended:!!f.suspended,ratio:Number(f.ratio)});
              }}>
                <div className="pub-grid">
                  <label>Visibility<select name="visible" defaultValue={item.visible==null?'inherit':item.visible?'on':'off'}>
                    <option value="inherit">Inherit ({item.inherited?'on':'off'})</option>
                    <option value="on">Include</option><option value="off">Exclude</option>
                  </select></label>
                  <label><input name="suspended" type="checkbox" defaultChecked={item.suspended}/> Temporarily suspend</label>
                  <label>Display name<input name="title" defaultValue={item.title??''} placeholder={item.name}/></label>
                  <label>Online category<input name="department" defaultValue={item.department??''} placeholder={item.category}/></label>
                  <label>Online price (PKR)<input type="number" min=".01" step=".01" name="price" defaultValue={number(item.price)} placeholder={'Retail '+item.retail_price}/></label>
                  <label>Safety stock<input type="number" min="0" step=".0001" name="safety" defaultValue={number(item.safety)} placeholder={'Shop '+number(data.safety)}/></label>
                  <label>Maximum per order<input name="maximum" type="number" min=".0001" step=".0001" defaultValue={number(item.maximum)} placeholder="No cap"/></label>
                  <label>Minimum increment<input name="step" type="number" min=".01" step=".01" defaultValue={number(item.step)} placeholder={number(item.increment)}/></label>
                  <label>Base units per pack ({item.unit})<input name="ratio" required type="number" min="1" defaultValue={item.ratio}/></label>
                  <button className="primary">Save product</button>
                </div>
                <p>Leave overrides blank to inherit. Pack price defaults to retail × pack size.</p>
              </form>
              <label>{item.image?'Replace':'Add'} storefront image
                <input type="file" accept="image/jpeg,image/png,image/webp" onChange={e=>{
                  const file=e.target.files?.[0];if(!file)return;
                  if(file.size>4194304)return fail('Choose an image up to 4 MiB.');
                  const r=new FileReader();
                  r.onload=()=>save({action:'image',id:item.id,data:String(r.result).split(',')[1]});
                  r.readAsDataURL(file);
                }}/>
              </label>
              {item.image&&<button onClick={()=>save({action:'removeImage',id:item.id})}>Remove image</button>}
            </div>}
          </div>
        </fieldset>
      </section>
    </div>}
  </>;
}
