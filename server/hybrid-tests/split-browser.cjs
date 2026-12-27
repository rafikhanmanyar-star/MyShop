// Run from repository root with the two sanitized SPLIT_TRACE files in SPLIT_DIR.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { chromium } = require('playwright');
const esbuild = require(path.resolve('client/node_modules/esbuild'));
const dir = process.env.SPLIT_DIR;
async function main() {
  const client = path.resolve('client');
  const bundle = esbuild.buildSync({stdin:{resolveDir:client,loader:'ts',contents:`
    import {generateReceiptHTML} from './src/services/receipt/receiptBuilder';
    import {receiptAmount} from '../server/shared/splitTender';
    window.preview=(r)=>generateReceiptHTML({
      storeName:'SPLIT-01 | Synthetic shop',receiptNumber:r.edition+' / '+r.first+' first',
      date:'2026-12-20',time:'10:00',cashier:'Test counter',
      items:[{name:'Milk',quantity:1,unitPrice:180,total:180},{name:'Tea',quantity:1,unitPrice:250,total:250}],
      subtotal:r.sale,total:r.sale,discount:0,tax:0,
      payments:r.saved.map(p=>({method:p.method,amount:receiptAmount({...p,grossTender:p.gross})})),
      change:r.change
    },null,{target:'silent'});
  `},bundle:true,write:false,loader:{'.woff2':'dataurl'},define:{'import.meta.env':'{}','process.env.NODE_ENV':'"production"'}});
  const browser=await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_PATH});
  try {
    const page=await browser.newPage({viewport:{width:340,height:560},locale:'en-US'});
    await page.route('**/*',route=>route.abort());
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    const paper=await browser.newPage({viewport:{width:340,height:560},locale:'en-US'});
    await paper.route('**/*',route=>route.abort());
    await paper.emulateMedia({media:'print'});
    for(const phase of ['before','after']){
      const traces=fs.readFileSync(path.join(dir,phase+'.jsonl'),'utf8').trim().split(/\r?\n/).map(x=>JSON.parse(x));
      assert.deepEqual(traces.map(r=>r.edition+'-'+r.first).sort(),['network-card','network-cash','simple-card','simple-cash']);
      for(const r of traces){
        const html=await page.evaluate(x=>window.preview(x),r);
        await paper.setContent(html);
        const rows=await paper.locator('.info-row,.total-row').allTextContents();
        for(const row of ['Cash:300','Card:200','Change:70','TOTAL:430'])assert(rows.includes(row),row);
        const label=[phase,r.edition,r.first].join('-');
        await paper.screenshot({path:path.join(dir,label+'.png'),fullPage:true});
        console.log('PASS',label,'Cash 300, Card 200, Change 70, TOTAL 430');
      }
    }
  } finally { await browser.close(); }
}
main().catch(e=>{console.error(e);process.exitCode=1});
