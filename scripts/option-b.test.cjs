const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs')
const read=p=>fs.readFileSync(p,'utf8')
test('Customer uses ShopLoader for every mapped shop',()=>{
 const src=read('mobile/src/App.tsx')
 assert(src.includes('<ShopLoader')&&!src.includes('<HybridStore'))
})
test('Rider assignments have one queue',()=>{
 const src=read('rider/src/screens/QueueScreen.tsx')
 assert(src.includes('QueueOrderCard')&&!src.includes('<Dispatch'))
})
test('production web login keeps the same-origin port unless explicitly configured',()=>{
 for(const app of ['mobile','rider'])assert(!read(app+'/src/api.ts').includes("hostname === 'localhost' ? ':3001'"))
})