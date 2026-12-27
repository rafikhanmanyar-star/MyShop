// Both identity and hosted processes use the same operator-owned directory.
// An explicitly configured directory is exhaustive, including native shops.
export type Channel={tenantId:string;slug:string;mode:'cloud'|'hybrid';binding?:{tenant:string;branch:string;installation:string};warehouse?:string};
export function resolveChannel(tenantId:string,slug?:string,raw=process.env.MYSHOP_FULFILLMENT_DIRECTORY):Channel{
 if(!tenantId)throw Error('Shop required')
 if(raw===undefined){
   if(process.env.MYSHOP_REQUIRE_DIRECTORY==='true')throw Error('Directory required')
   return {tenantId,slug:slug||'',mode:'cloud'}
 }
 const entries:Channel[]=JSON.parse(raw)
 if(!Array.isArray(entries)||entries.some(x=>!x?.tenantId||!/^[a-z0-9-]{1,80}$/.test(x.slug)||!['cloud','hybrid'].includes(x.mode)||
   (x.mode==='hybrid'&&(!x.warehouse||!x.binding?.tenant||!x.binding.branch||!x.binding.installation)))||
   new Set(entries.map(x=>x.tenantId)).size!==entries.length||new Set(entries.map(x=>x.slug)).size!==entries.length)
   throw Error('Invalid fulfillment directory')
 const entry=entries.find(x=>x.tenantId===tenantId)
 if(!entry||(slug&&entry.slug!==slug.toLowerCase()))throw Error('Shop mapping mismatch')
 return entry
}
export function permitNative(tenant:string,route:string,actor:'customer'|'rider'){
 const mode=resolveChannel(tenant).mode
 if(mode==='cloud')return true
 // Native identity, account and independent utilities stay on their own services.
 const path=decodeURIComponent(route.split('?')[0]).toLowerCase().replace(/\/+/g,'/')
 if(actor==='rider')return /^\/(?:me|location|status|push\/(?:subscribe|vapid-public-key))\/?$/.test(path)
 return !/^\/(?:orders|voice-orders)(?:\/|$)/.test(path)
}
