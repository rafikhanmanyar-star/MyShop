import {beforeEach,afterEach,it,vi,expect} from 'vitest';
import {browse,publishedLines,submit,cartId,history,customerTime} from '../../mobile/src/services/bridge';
import {bridge as dispatch} from '../../rider/src/lib/hybrid';
vi.mock('../../mobile/src/services/channel',()=>({
  hybrid:(s:string)=>s==='local',pageShop:()=>'local',channel:()=>({id:'tenant'}),scopeKey:()=> 'tenant:local'
}));
vi.mock('../../mobile/src/services/mobileSession',()=>({
  workOwner:()=>'tenant:local:buyer',getMobileSession:()=>({tenantId:'tenant',token:'test',customerId:'buyer'})
}));
vi.mock('../../mobile/src/services/apiOrigin',()=>({getApiBaseUrl:()=>'/api'}));
const milk={id:'milk',name:'Milk',category:'Groceries',brand_id:'garden',brand:'Garden',price:'180',revision:'m1',available:'5',increment:'1',unit:'bottle'};
const tea={...milk,id:'tea',name:'Tea',brand:'Estate',brand_id:'other',price:'250',revision:'t1'};
const products=[milk,tea,{...tea,id:'herbal',name:'Herbal tea',available:'0'}];
const account={riderId:'driver',tenantId:'tenant',token:'test',shopSlug:'local',fulfillment:'hybrid'};
const memory=()=>{
 const data=new Map<string,string>();
 return {getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>data.set(k,v),removeItem:(k:string)=>data.delete(k)};
};
beforeEach(()=>{
 vi.stubGlobal('navigator',{onLine:true,locks:{request:(_:string,fn:()=>any)=>fn()}});
 vi.stubGlobal('location',{origin:'https://fixture.invalid'});
 vi.stubGlobal('localStorage',memory());vi.stubGlobal('sessionStorage',memory());
 sessionStorage.setItem('rider_session_v2',JSON.stringify(account));sessionStorage.setItem('rider_token',account.token);
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
   if(url!=='/api/store/local/catalogue')throw Error('unexpected route');
   return Response.json({inventoryCurrent:true,ordering:true,products});
 }));
});
afterEach(()=>vi.unstubAllGlobals());
it('uses matching catalogue IDs and quotes for both meal plans and shopping lists',async()=>{
 const draft=[{productId:'milk',price:1,quantity:2}];
 expect(await publishedLines('local',draft)).toMatchObject([{price:180,quantity:2,hybridQuote:{id:'milk',revision:'m1'}}]);
 expect(await publishedLines('native',draft)).toBe(draft);
 for(const [productId,quantity] of [['hidden',1],['milk',6],['milk',1.5],['herbal',1]] as const)
  await expect(publishedLines('local',[{productId,quantity}])).rejects.toThrow();
});
it('combines brand, category, price, availability and suggestion filters',async()=>{
 const get=async(s:string)=>await browse('local','/local/'+s) as any;
 expect(await get('products?brandIds[]=garden&categoryIds[]=Groceries&maxPrice=190')).toMatchObject({items:[{id:'milk'}]});
 expect(await get('products?search=garden&minPrice=200')).toMatchObject({total:0});
 expect((await get('products?availability=out_of_stock')).items.map((p:any)=>p.id)).toEqual(['herbal']);
 expect((await get('search/suggestions?q=gard')).sections.map((x:any)=>x.type)).toEqual(['product','brand']);
 expect((await get('products/tea/recommendations')).items.map((p:any)=>p.id)).toEqual(['milk']);
 expect((await get('products?sortBy=price_desc&limit=1')).items[0].id).toBe('tea');
});
it('refuses unresolved tenders, scheduling and invalid prices before a write',async()=>{
 const cart=cartId('local');
 for(const options of [{paymentMethod:'SelfCollection'},{paymentMethod:'EasypaisaJazzcashOnline'},{scheduledDeliveryAt:'2030-01-01'},{}]){
  await expect(submit('local',{paymentMethod:'COD',items:[{productId:'milk',quantity:1,revision:'m1'}],...options} as any,1,cart)).rejects.toThrow();
 }
 expect(vi.mocked(fetch).mock.calls.every(([url])=>String(url).endsWith('/catalogue'))).toBe(true);
});
it('keeps rejected reports inert, distinguishes outcomes and allows a fresh manual report',async()=>{
 const j:any={stage:'transit',id:'o',assignment:'a',due:104000,pending:false,items:[]};
 const k='rider.proof:'+JSON.stringify(['tenant','local','hybrid','driver'])+':a';
 const get=async()=>await dispatch('/api',account,'/orders/o',{}) as any;
 const submit=async(amount=1040)=>dispatch('/api',account,'/orders/o/delivered',{body:JSON.stringify({
   codCollected:amount,proofType:'otp',proofData:String(10**7)
 })});
 const sent:any[]=[];
 let reply:any={clockReview:true};
 vi.stubGlobal('fetch',async(_:string,opts:RequestInit)=>{
   if(opts.method!=='POST')return Response.json({orders:[j]});
   const {event,occurred,collected}=JSON.parse(String(opts.body));
   sent.push({event,occurred,collected});
   return Response.json(reply,{status:reply.confirmed?200:reply.pending?422:409});
 });
 localStorage.setItem(k,JSON.stringify({early:true,waiting:false,occurred:1,collected:104000}));
 expect((await get()).delivery_notes).toMatch(/Previous report rejected/);
 await get();expect(sent).toHaveLength(0);
 await submit();
 expect((await get()).delivery_notes).toMatch(/Clock synchronization/);
 expect(JSON.parse(localStorage.getItem(k)!)).not.toHaveProperty('pin');
 await get();expect(sent).toHaveLength(1);
 reply={beforePickup:true};await submit();
 expect((await get()).delivery_notes).toMatch(/Physical pickup/);
 await get();expect(sent).toHaveLength(2);
 reply={pending:true};await submit(1000);
 expect((await get()).delivery_notes).toMatch(/Incorrect delivery code/);
 await expect(submit()).rejects.toThrow(/Collection already recorded/);
 reply={confirmed:true};await submit(1000);
 expect(sent).toHaveLength(4);
 expect(sent[2]).toEqual(sent[3]);
 expect(new Set(sent.map(e=>e.event)).size).toBe(3);
 expect(localStorage.getItem(k)).toBeNull();
 Object.assign(j,{pending:true,collected:100000});
 expect((await get()).delivery_notes).toMatch(/Pending POS synchronization/);
 // A pending report can also be a failure. No discrepancy until the POS invoices.
 expect((await get()).delivery_notes).not.toMatch(/discrepancy/);
 Object.assign(j,{stage:'failed',collected:0,challan:'challan'});
 expect((await get()).delivery_notes).toBe('challan');
 j.collected=100000;
 j.stage='invoiced';
 expect((await get()).delivery_notes).toMatch(/Delivery already completed.*Collection discrepancy/);
 await expect(submit()).rejects.toThrow(/already completed/);
 expect(sent).toHaveLength(4);
});

it('does not resubmit a buffered report discarded during pickup synchronization',async()=>{
 const j={stage:'transit',id:'o',assignment:'a',due:104000,pending:false,awaiting_code:false,items:[]};
 const k='rider.proof:'+JSON.stringify(['tenant','local','hybrid','driver'])+':a';
 localStorage.setItem(k,JSON.stringify({waiting:true,occurred:1,collected:104000,action:'delivered'}));
 const methods:string[]=[];
 vi.stubGlobal('fetch',async(_:string,opts:RequestInit)=>{
   methods.push(String(opts.method));return Response.json({orders:[j]});
 });
 for(let n=0;n<2;n++){
   const result=await dispatch('/api',account,'/orders/o',{}) as any;
   expect(result.delivery_notes).toMatch(/Physical pickup/);
 }
 expect(methods).toEqual(['GET','GET']);
 expect(JSON.parse(localStorage.getItem(k)!)).toMatchObject({early:true,waiting:false});
});

it('keeps one assignment per bucket and reports period cash independently from receipts',async()=>{
 const now=Date.now(),day=86400000;
 const jobs=['invoiced','failed','inspected','assigned','authorized','transit'].map((stage,i)=>({
   stage,id:'order-'+i,assignment:'job-'+i,items:[],due:61000,occurred:i<3?now-[0,6,32][i]*day:null,
   collected:i===0?61000:0,handed:i===0?20000:0
 }));
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({orders:jobs})));
 const get=async(path:string)=>await dispatch('/api',account,path,{}) as any;
 const ids=[];
 for(const bucket of ['assigned','active','completed'])ids.push(...(await get('/orders?bucket='+bucket)).orders.map((o:any)=>o.order_id));
 expect(ids.sort()).toEqual(jobs.map(j=>j.id));
 for(const [days,total] of [[1,1],[7,2],[30,2],[90,3]]){
   expect(await get('/analytics?days='+days)).toMatchObject({period_days:days,total_deliveries:total,completed:1,cod_collected:610,cod_pending:410});
 }
 jobs[0].handed=61000;
 expect(await get('/summary')).toMatchObject({cod_collected_today:610,cod_pending:0,delivered_today:1});
 vi.stubGlobal('navigator',{onLine:false});
 expect(await get('/cash-summary')).toMatchObject({cod_pending:0});
 sessionStorage.setItem('rider_token','different');
 await expect(get('/summary')).rejects.toThrow();
});

it('shows failed and inspected proof without converting it to cancellation or payment',async()=>{
 const orders=['failed','inspected','invoiced','cancelled','declined'].map((stage,i)=>({
   id:'f0'+i,items:[],state:i<3?'accepted':stage,subtotal:18000,
   dispatch:i<3?{stage,pin:'never display',failure:i===1?'unreachable':'staff note',
     ticket:{held:i===0?725:0,collected:18000,invoice:'invoice',challan:'only',failed:i===0?'bad':1735675200000}}:undefined
 }));
 vi.stubGlobal('fetch',async()=>Response.json({customer:'buyer',orders,zone:'Asia/Karachi'}));
 const [failed,inspected,delivered,cancelled,declined]=await history('local');
 for(const row of [failed,inspected]){
   expect(row).toMatchObject({status:'DeliveryUnsuccessful',delivery_status:'FAILED',grand_total:180,payment_method:'COD'});
   expect(row.invoice).toBeUndefined();expect(row.code).toBeUndefined();
 }
 expect(failed.collection).toBe(725);expect(failed.outcomeTime).toBeUndefined();expect(failed.unsuccessfulReason).toBeUndefined();
 expect(inspected.collection).toBe(0);expect(inspected.unsuccessfulReason).toBe("We couldn't reach you");
 expect(inspected.outcomeTime).toContain('2025');
 expect(delivered).toMatchObject({status:'Delivered',invoice:'invoice',collection:18000});
 expect(cancelled.status).toBe('Cancelled');expect(cancelled.cancellation).toBe('Cancelled at your request');expect(declined.status).toBe('Cancelled');
});
it('omits unknown times and retains complete readable document references',async()=>{
 const {documentReference}=await import('../shared/documentReference');
 for(const ms of [undefined,null,NaN,0,-1,Infinity,'',{},'not a date',1e17])expect(customerTime(ms,'Asia/Karachi')).toBeUndefined();
 expect(customerTime(Date.now(),'Invalid')).toBeUndefined();
 expect(documentReference('INV-1995')).toBe('INV-1995');
 expect(documentReference('HC-12345678-0000-4000-a000-111111112345')).toBe('HC-12345678…2345');
});
