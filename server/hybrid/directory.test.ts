import {describe,it,expect} from 'vitest'
import {resolveChannel,permitNative} from './directory.js'
const shop={tenantId:'a',slug:'shop-a',mode:'hybrid',binding:{tenant:'test',branch:'main',installation:'pc'},warehouse:'east'}
const cloud={tenantId:'b',slug:'shop-b',mode:'cloud'}
const dir=JSON.stringify([shop,cloud])
describe('Mixed shop directory',()=>{
 it('requires complete and unique tenant bindings',()=>{
   for(const raw of ['[]','null','{}',JSON.stringify([shop,shop]),JSON.stringify([{...shop,warehouse:''}])])
     expect(()=>resolveChannel('a','shop-a',raw)).toThrow()
   expect(()=>resolveChannel('b','shop-a',dir)).toThrow()
   expect(resolveChannel('a','shop-a',dir)).toEqual(shop)
 })
 it('never sends a Hybrid order to the native sales system',()=>{
  const prior=process.env.MYSHOP_FULFILLMENT_DIRECTORY
  try{
    process.env.MYSHOP_FULFILLMENT_DIRECTORY=dir
    for(const actor of ['customer','rider'] as const){
     expect(permitNative('a','/orders',actor)).toBe(false)
     expect(permitNative('b','/orders',actor)).toBe(true)
    }
    expect(permitNative('a','/profile','customer')).toBe(true)
  }finally{if(prior===undefined)delete process.env.MYSHOP_FULFILLMENT_DIRECTORY;else process.env.MYSHOP_FULFILLMENT_DIRECTORY=prior}
 })
})
