from pathlib import Path
import hashlib
s=Path('server/hybrid-tests')
a=(s/'orders.test.ts').read_text(encoding='utf-8-sig')
b=(s/'run.ps1').read_text(encoding='utf-8-sig')
def replace(x,y):
 global a
 assert a.count(x)==1, x
 a=a.replace(x,y)
replace("let buyerKey='';\n     const riderDist","let buyerKey='';\n     const riderDist") if False else None
replace("const riderDist=resolve('../rider/dist'),app=express();","let assignedKey='',bad=0;const riderDist=resolve('../rider/dist'),app=express();")
replace("""           // Use the real loopback latency so the clock guard is exercised on fast links.""","""
           if(r.request().headers().authorization)assignedKey=r.request().headers().authorization.slice(7);
           if(u.pathname.includes('/dispatch/')&&r.request().method()==='POST'&&r.request().postDataJSON()?.action==='delivered'&&bad===0){
             bad=-1;
             const data=r.request().postDataJSON();
             const result=await r.fetch({url:origin+u.pathname+u.search,postData:{...data,pin:data.pin==='00000000'?'10000000':'00000000'}});
             bad=result.status();
             console.log('JOIN wrong proof',mode,bad);
           }""")
i=a.index("       disconnected=false;await driver.context().setOffline(false);await driver.reload();",a.index("it('links real customer"))
j=a.index("       await driver.getByText(/Submitted",i)
k=a.index("       disconnected=true;await driver.context().setOffline(true);",a.index("it('links real customer"))
a=a[:k]+"""
       await twice();
       expect(assignedKey.length).toBeGreaterThan(8);
       const advance=async(action:string)=>claim(id,{assignment,event:randomUUID(),action},assignedKey);
       for(const action of ['on-the-way','arrived'])expect((await advance(action)).status).toBe(200);
       await twice();
       const milestone=async()=> (await host.query('SELECT ticket FROM hybrid.dispatch WHERE tenant=$1 AND id=$2',[mode,id])).rows[0].ticket;
       const first=await milestone();
       expect(first.onWay).toBeGreaterThanOrEqual(first.picked);
       expect(first.arrived).toBeGreaterThanOrEqual(first.onWay);
       expect((await advance('arrived')).status).toBe(200);
       await twice();
       expect((await milestone()).arrived).toBe(first.arrived);
       const effects=await q("SELECT (payload#>>'{}')::jsonb->'at' stamp FROM hybrid.effects WHERE kind='intent' AND operation=$1",'dispatch-'+assignment+'-arrived');
       expect(effects.map((e:any)=>e.stamp)).toEqual([first.arrived]);
       const allowed=await q("SELECT day::text business, closed FROM hybrid.posting ORDER BY day");
       console.log('JOIN calendar',mode,proof(allowed));
       const sample=Date.now();
       const locationPost=await fetch(origin+'/api/rider/location',{method:'POST',headers:{authorization:'Bearer '+assignedKey,'content-type':'application/json'},body:proof({latitude:33.71,longitude:73.01})});
       expect(locationPost.status).toBe(200);
       expect((await call('/rider/position',{lat:33.71,lng:73.01,at:sample},assignedKey)).status).toBe(200);
       const gps=await(await call('/customer/position/'+id,undefined,buyerKey)).json();
       expect(gps).toMatchObject({rider_latitude:33.71,rider_longitude:73.01});
       await twice();
       console.log('JOIN repeated arrival',mode,first.picked,first.onWay,first.arrived,sample,gps.gps_age_ms);
       const reopenPOS=async(p:any)=>{
         await p.goto(base+'/?org_id='+shop.tenantId+'&branch_id='+branch)
         await click(p,'Order Center')
         await p.getByRole('searchbox').last().fill('Garden milk')
         await p.locator('[data-queue-id="'+id+'"]').click()
       }
       await driver.setViewportSize({width:360,height:700})
       await driver.goto(ride+'/chat/'+id)
       await driver.getByText('Staff confirmed',{exact:true}).waitFor()
       const quick='Arrived at your location'
       await driver.getByRole('button',{name:quick,exact:true}).click()
       await driver.getByText(quick,{exact:true}).filter({hasNot:driver.locator('button')}).first().waitFor()
       await driver.locator('span').getByText(quick,{exact:true}).or(driver.locator('span').filter({hasText:quick})).first().waitFor()
       expect(await driver.getByRole('button',{name:'On my way',exact:true}).count()).toBe(0)
       for(let i=0;i<9;i++){
         const line='Thread '+i+' '+('boundary '.repeat(10)).trim()
         await driver.getByPlaceholder('Message customer and shop…').fill(line)
         await click(driver,'Send')
         await driver.locator('span').filter({hasText:line}).first().waitFor()
       }
       const label=driver.getByText(/You ·/).last()
       expect(await label.innerText()).toMatch(/[0-9]+:[0-9]+:[0-9]+/)
       await driver.getByText('Staff confirmed',{exact:true}).scrollIntoViewIfNeeded()
       await label.scrollIntoViewIfNeeded()
       expect(await driver.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true)
       await shot(driver,'chat-narrow')
       console.log('JOIN quick reply, nine followups, scroll and seconds',mode)

       for(const p of [a,pos,driver])await p.context().setOffline(true)
       for(const p of [a,pos,driver]){
         const lost=await p.evaluate(async()=>{try{await fetch('/api/shop/hybrid-orders',{cache:'no-store'});return false}catch{return true}})
         expect(lost).toBe(true)
       }
       for(const p of [a,pos,driver])await p.context().setOffline(false)
       await visit('/orders/'+id)
       await a.getByText('Staff confirmed',{exact:true}).waitFor()
       await a.getByText(/Thread 8 boundary/).first().waitFor()
       await driver.reload()
       await driver.getByText('Staff confirmed',{exact:true}).waitFor()
       await driver.goto(ride+'/order/'+id)
       await reopenPOS(pos)
       await panel.getByText('Print challan').waitFor()
       console.log('JOIN three reopens',mode)
       await click(pos,'Live map');
       await pos.getByRole('status').filter({hasText:/· Arrived/}).first().waitFor();
       const age=pos.getByRole('status').filter({hasText:/Rider GPS/}).first();
       await age.waitFor();
       const sec=Number((await age.innerText()).match(/GPS (\\d+) s ago/)[1]);
       const actual=(Date.now()-sample)/1000;
       console.log('JOIN GPS seconds displayed and elapsed',mode,sec,actual);
       expect(Math.abs(sec-actual)).toBeLessThan(6);
       await driver.context().setGeolocation({latitude:33.712,longitude:73.012,accuracy:12})
       await driver.context().grantPermissions(['geolocation'],{origin:ride})
       const nextFix=driver.waitForResponse((r:any)=>r.url().includes('/rider/position')&&r.ok(),{timeout:37000})
       await driver.bringToFront()
       await driver.reload()
       await nextFix
       const fresh=await(await call('/customer/position/'+id,undefined,buyerKey)).json()
       expect(fresh).toMatchObject({rider_latitude:33.712,rider_longitude:73.012})
       console.log('JOIN fresh fix after grant, foreground and reload',mode,fresh.gps_age_ms)
       await shot(driver,'task-narrow')

       await pos.getByRole('button',{name:'Close panel'}).click();
       expect(await balances()).toEqual(pickup);
       await driver.reload();
       await driver.getByRole('button',{name:'Delivered',exact:true}).waitFor();
       disconnected=true;await driver.context().setOffline(true);
"""+a[a.index("       await click(driver,'Delivered');",k):i]+"""
       await q('UPDATE hybrid.posting SET closed=true');
       disconnected=false;await driver.context().setOffline(false);await driver.reload();
"""+a[j:]
replace("       await driver.getByText(/Submitted · Collected/).waitFor();","""       await driver.getByText(/Submitted · Collected/).waitFor();
       expect(bad).toBe(422);
       expect((await call('/customer/position/'+id,undefined,buyerKey)).ok).toBe(false);
       const proofState=(await host.query('SELECT attempts,proof IS NOT NULL posted,unverified IS NULL resolved,pin IS NULL spent FROM hybrid.dispatch WHERE tenant=$1 AND id=$2',[mode,id])).rows[0];
       expect(proofState).toEqual({attempts:1,posted:true,resolved:true,spent:true});
       console.log('JOIN terminal privacy, one refused then accepted',mode);
       await twice();""")
replace("       log('delivery',{id,assignment,ticket,start,pickup,delivered,end});","""       console.log('JOIN books',mode,proof({sale:end.sales.length,drawer:end.drawer-start.drawer,held:end.custody,books:end.books}));
       log('delivery',{id,assignment,ticket,start,pickup,delivered,end});""")
replace("         await panel.getByPlaceholder('Cash received').fill('200');await click(panel,'Confirm handover');","""         await q("INSERT INTO users (id,tenant_id,username,name,role,password) SELECT $1,tenant_id,$2,'Second operator','admin',password FROM users WHERE tenant_id=$3 AND id=$4",randomUUID(),'observer-'+shop.tenantId,shop.tenantId,shop.owner)
         const second=await page(1350)
         if(network) {
           expect(cash['x-myshop-device-id']).not.toBe(headers['x-myshop-device-id'])
           await second.context().setExtraHTTPHeaders({'x-myshop-device-id':cash['x-myshop-device-id'],'x-myshop-device-token':cash['x-myshop-device-token']})
         }
         await second.goto(base+'/?org_id='+shop.tenantId+'&branch_id='+branch)
         await second.fill('#login-username','observer-'+shop.tenantId);await second.fill('#login-password',PASSWORD)
         await second.press('#login-password','Enter')
         await click(second,'Order Center')
         await second.getByRole('searchbox').last().fill('Garden milk')
         await second.locator('[data-queue-id="'+id+'"]').click()
         console.log('JOIN distinct browser profiles',mode,network?'registered secondary terminal':'shared Simple terminal')
         const other=second.locator('[data-order="'+id+'"]')
         const amount=other.getByPlaceholder('Cash received')
         await amount.waitFor()
         expect(Number(await amount.getAttribute('max'))).toBe(610)
         await amount.fill('610')
         await panel.getByPlaceholder('Cash received').fill('200');await click(panel,'Confirm handover')
         await second.waitForFunction(()=>Number(document.querySelector('input[placeholder="Cash received"]')?.getAttribute('max'))===410)
         await amount.fill('610')
         expect(await amount.evaluate((e:HTMLInputElement)=>e.validity.rangeOverflow)).toBe(true)
         await amount.fill('410')
         expect(await amount.evaluate((e:HTMLInputElement)=>e.checkValidity())).toBe(true)
         console.log('JOIN second view cap',mode,610,410)
         await second.context().close()""")
a=a.replace("resolve('../docs',mode+","resolve(env.JOIN9_DIR!,mode+")
b=b.replace("        $filter='.*'","        $filter='maps a distinct warehouse|links real customer'\n        $file='joined-round9'")
for filename,data in [('joined-round9.test.ts',a),('joined-round9.ps1',b)]:
 target=s/filename
 if target.exists():
  assert target.read_text(encoding='utf-8-sig').strip()==data.strip()
 target.write_text(data,encoding='utf-8')
 print(filename,hashlib.sha256(target.read_bytes()).hexdigest())
