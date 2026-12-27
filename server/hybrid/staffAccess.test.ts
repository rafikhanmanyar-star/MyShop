import {describe, expect, it, vi} from 'vitest';
import {localRuntime} from './runtime.js';
vi.mock('./transport.js',()=>({Remote:class {
  constructor(_url:string,public binding:unknown){}
}}));

describe.each(['simple','network'])('%s runtime cashier authorization',edition=>{
  it('binds explicit operators only to the protected local configuration',async()=>{
    const env={MYSHOP_EDITION:edition,MYSHOP_MODE:edition==='simple'?'simple':'network-main',
      MYSHOP_HYBRID_DEVICE:'local',MYSHOP_HYBRID_ENABLED:'true',DATABASE_URL:'postgres://test:test@127.0.0.1:1/test'};
    for(const list of [undefined,['cashier'],['other'],'cashier',['cashier',null],['*']]){
      const runtime=localRuntime({enabled:true,device:'local',binding:{tenant:'a',branch:'b',installation:'c'},
        key:'test',cert:'test',ca:'test',worker:'test',editor:'test',warehouse:'wh',tenant:'a',branch:'b',
        cashCode:'11180',differenceCode:'11181',schedule:{zone:'UTC',weekly:{}},orderOperators:list},env);
      try{
        const allowed=runtime.orders.authorize;
        expect(Boolean(await allowed?.('cashier'))).toBe(Array.isArray(list)&&list.length===1&&list[0]==='cashier');
        expect(Boolean(await allowed?.('outsider'))).toBe(false);
      }finally{await runtime.close()}
    }
  });
});
