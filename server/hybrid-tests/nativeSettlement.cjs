const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
module.exports=async function nativeSettlement(origin,shop){
 const slug=shop.shopSlug
 assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/)
 const request=async(path,token,body,method=body?'POST':'GET',failure=false,scope=slug)=>{
   const res=await fetch(origin+'/api/'+path,{method,
     headers:{'x-shop-slug':scope,'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},
     body:body?JSON.stringify(body):undefined})
   const value=await res.json().catch(()=>({}))
   if(failure)assert([400,401,403,404,409].includes(res.status),path+' unexpected '+res.status)
   else if(!res.ok)throw Error(path+' '+res.status+' '+String(value.error).slice(0,145))
   return value
 }
 const login=(route,who)=>request(route+'/auth/login',null,{phone:'+92'+who.phone.slice(1),password:who.password,shopSlug:slug})
 const buyer=(await login('mobile',shop.customer)).token
 const driver=(await login('rider',shop.rider)).token
 const staff=(await request('auth/login',null,{username:shop.username,password:shop.password,org_id:slug})).token
 assert(buyer&&driver&&staff)
 const item=(await request('mobile/'+slug+'/products',buyer)).items[0]
 const body={deliveryAddress:'Synthetic address',paymentMethod:'COD',deliveryLat:1.1,deliveryLng:1.1,
   idempotencyKey:randomUUID(),items:[{productId:item.id,quantity:1}]}
 await request('mobile/orders',buyer,body,'POST',true,'simple')
 const order=await request('mobile/orders',buyer,body)
 assert(order.id)
 assert.equal((await request('mobile/orders',buyer,body)).id,order.id)
 const path='shop/order-center/cart/'+order.id+'/'
 for(const status of ['Confirmed','Packed'])await request(path+'status',staff,{status},'PUT')
 await request(path+'assign-rider',staff,{riderId:shop.rider.id})
 const trip='rider/orders/'+order.id+'/'
 for(const action of ['accept','picked','on-the-way'])await request(trip+action,driver,{})
 const detail=await request('mobile/orders/'+order.id,buyer)
 const amount=Number((detail.order??detail).grand_total)
 assert(amount>0,'COD amount')
 // UAT25 D-05: the buyer sees the 8-digit code; signature or a wrong code is refused; the right code delivers once.
 const code=(detail.order??detail).code??detail.code
 assert.match(String(code),/^\d{8}$/,'buyer sees the delivery code')
 await request(trip+'delivered',driver,{proofType:'signature',proofData:'Synthetic test',codCollected:amount},'POST',true)
 await request(trip+'delivered',driver,{proofType:'otp',proofData:code==='00000000'?'00000001':'00000000',codCollected:amount},'POST',true)
 const proof={proofType:'otp',proofData:String(code),codCollected:amount}
 await request(trip+'delivered',driver,proof)
 await request(trip+'delivered',driver,proof,'POST',true)
 const pay={bankAccountId:shop.bank}
 await request(path+'collect-payment',staff,pay,'PUT')
 await request(path+'collect-payment',staff,pay,'PUT',true)
 const final=await request('mobile/orders/'+order.id,buyer)
 assert.equal((final.order??final).payment_status,'Paid')
 assert.equal((final.order??final).invoice_number,'INV-'+(final.order??final).order_number) // UAT25 MD-10: one invoice reference
 assert.equal((final.order??final).code,undefined) // no code after delivery
 const history=(await request('mobile/orders',buyer)).items
 assert.equal(history.filter(o=>o.id===order.id).length,1)
 console.log('PASS Cloud order, scoped replay, assignment, proof, payment and duplicate prevention',amount)
 return {id:order.id,number:(final.order??final).order_number}
}
