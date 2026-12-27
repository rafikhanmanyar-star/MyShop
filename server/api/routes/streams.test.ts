import { EventEmitter } from 'node:events'
import { beforeAll, describe, expect, it, vi } from 'vitest'
const db = vi.hoisted(() => ({ getPool:vi.fn(), query:vi.fn() }))
vi.mock('../../services/databaseService.js',async orig=>({...await orig<any>(), getDatabaseService:()=>db}))
const cases = [
 ['shop','/realtime/stream','daily_report_updated'],
 ['accounting','/reports/daily/stream','daily_report_updated'],
 ['mobileOrders','/stream','new_mobile_order mobile_order_updated password_reset_request mobile_user_activity'],
 ['mobile','/notifications/stream','mobile_order_updated new_mobile_order customer_feedback_updated'],
 ['mobile','/orders/:id/stream','mobile_order_updated'],
 ['rider','/stream','mobile_order_updated'],
 ['voiceOrders','/stream','new_voice_order voice_order_updated','shopVoiceOrdersRouter'],
 ['orderCenter','/stream','new_mobile_order mobile_order_updated new_voice_order voice_order_updated order_center_updated','shopOrderCenterRouter'],
]
const tick=()=>new Promise<void>(r=>setImmediate(r))
describe.each(cases)('%s %s',(name,path,list,key)=>{
 let handler:any
 const channels=list.split(' ')
 beforeAll(async()=>{
   const module=await import(`./${name}.js`)
   handler=module[key||'default'].stack.find((s:any)=>s.route?.path===path)?.route.stack.at(-1).handle
   expect(handler).toBeTypeOf('function')
 })
 const points=['normal','connect','duplicate','reuse','client error','reject connect','reject cleanup','res close','req aborted','response error','fail lookup',
   ...channels.flatMap(c=>['LISTEN '+c,'reject LISTEN '+c]),
   ...(path.startsWith('/orders/')?['owner','denied']:[]),
   ...(name==='rider'||path==='/notifications/stream'?['filter']:[])]
 it.each(points)('cleanup at %s',async point=>{
   vi.useFakeTimers({toFake:['setInterval','clearInterval']})
   const err=vi.spyOn(console,'error').mockImplementation(()=>{})
   try{
     const started=vi.getTimerCount()
     let gets=0,returns=0,discard=0,late=0,delivered=0,pending=0,early=0,unrelated=0,events=0,errors=0
     const subs=new Set<string>()
     let wake!:()=>void,entered!:()=>void
     const hold=new Promise<void>(r=>wake=r), paused=new Promise<void>(r=>entered=r)
     async function pause(p:string){
       if(p===point){entered();await hold}
       if(point==='reject '+p)throw Error('lab failure')
     }
     const emitter=Object.assign(new EventEmitter(),{
       async query(sql:string){
         pending++
         const [verb,channel]=sql.split(' ')
         try{
           await pause(verb==='LISTEN'?sql:'cleanup')
           if(verb==='LISTEN')subs.add(channel)
           else subs.delete(channel)
         }finally{pending--}
       },
       release(destroy?:unknown){
         if(pending)early++
         returns++
         if(destroy){discard++;subs.clear()}
       }
     })
     emitter.on('notification',()=>unrelated++)
     emitter.on('error',()=>errors++)
     db.getPool.mockImplementation(()=>{
       if(point==='fail lookup')throw Error('service')
       return {connect:async()=>{await pause('connect');gets++;return emitter}}
     })
     db.query.mockImplementation(async()=>{
       await pause(path.startsWith('/orders/')?'owner':'filter')
       return [{customer_id:point==='denied'?'other':'c'}]
     })
     const send=(tenantId='t')=>{
       events++
       emitter.emit('notification',{channel:channels[0],payload:JSON.stringify({orderId:'o',tenantId,
         ...(point==='filter'?{}:{riderId:'r',customerId:'c'})})})
     }
     for(let j=0;j<(point==='reuse'?3:1);j++){
       let closed=false,status=0
       const req=Object.assign(new EventEmitter(),{params:{id:'o'},customerId:'c',tenantId:'t',riderId:'r'})
       const res=Object.assign(new EventEmitter(),{destroyed:false,headersSent:false,
         status(s:number){status=s;return this},json(){this.end()},
         writeHead(){if(closed)late++;this.headersSent=true},
         write(s:string){if(closed)late++;else if(!s.includes('"connected"')&&!s.includes('"heartbeat"'))delivered++;return true},
         end(){closed=true;this.emit('finish')}})
       res.on('error',()=>{})
       function close(){closed=res.destroyed=true;req.emit('close');res.emit('close')}
       const run=Promise.resolve(handler(req,res))
       if(['connect','owner'].includes(point)||point.startsWith('LISTEN ')){
          await paused;close();wake()
       }
       await run
       if(point==='denied')expect(status).toBe(403)
       if(point==='filter'){send();await paused;close();wake()}
       else if(point==='client error')emitter.emit('error',Error('lost'))
       else if(point==='res close'){closed=res.destroyed=true;res.emit('close')}
       else if(point==='response error'){closed=true;res.emit('error',Error('lost'))}
       else if(point==='req aborted'){closed=true;req.emit('aborted')}
       else if((!point.startsWith('reject')||point==='reject cleanup')&&!['denied','fail lookup','owner','connect'].includes(point)&&!point.startsWith('LISTEN ')){
         if(point==='reuse'&&j===2){send('foreign');send();await tick()}
         close()
         if(point==='duplicate')close()
       }
       await tick()
       if(point!=='filter'){send();await tick()}
       vi.advanceTimersByTime(30001)
     }
     const record={name,path,point,gets,returns,discard,pending,early,subs:subs.size,
       timers:vi.getTimerCount()-started,callbacks:emitter.listenerCount('notification')-1,errors:emitter.listenerCount('error')-1,late,delivered}
     console.log('TRACE9 '+JSON.stringify(record))
     expect(unrelated).toBe(events)
     expect(record).toMatchObject({returns:gets,pending:0,early:0,subs:0,timers:0,callbacks:0,errors:0,late:0,delivered:point==='reuse'?1:0})
     if(point==='client error'||point==='reject cleanup')expect(discard).toBe(1)
   }finally{vi.useRealTimers();err.mockRestore()}
 })
})
