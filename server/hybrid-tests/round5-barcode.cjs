const {chromium}=require('playwright'),assert=require('node:assert/strict'),path=require('path');
const root=path.resolve('client'),es=require(path.join(root,'node_modules/esbuild'));
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH,args:['--disable-background-networking','--disable-sync']});
 try{
  const page=await browser.newPage({viewport:{width:700,height:460}});
  await page.route('**/*',r=>r.abort());
  const js=es.buildSync({absWorkingDir:root,stdin:{resolveDir:root,loader:'tsx',contents:`
    import {generateBarcodeBase64 as make} from './src/services/receipt/barcodeUtil'
    window.make=make
  `},bundle:true,write:false});
  await page.addScriptTag({content:js.outputFiles[0].text});
  const rows=await page.evaluate(async()=>{
    const out=[];
    for(const [kind,ref,other] of [['CODE128','SALE-1797685021469','SALE-1797685021468'],['CODE39','UAT-PB-01','UAT-PB-02'],['EAN13','4006381333931','5901234123457']]){
      const a=make(ref,kind),b=make(other,kind);
      if(!a||!b||a===b||!a.startsWith('data:image/png')||a!==make(ref,kind))throw Error(kind);
      const box=document.createElement('p'),img=new Image();
      img.src=a; box.append(kind+' · '+ref,document.createElement('br'),img);document.body.append(box);
      await img.decode();
      let decoded=null;
      if(typeof BarcodeDetector==='function'){
        const formats=await BarcodeDetector.getSupportedFormats();
        const format={CODE128:'code_128',CODE39:'code_39',EAN13:'ean_13'}[kind];
        if(formats.includes(format))decoded=(await new BarcodeDetector({formats:[format]}).detect(img))[0]?.rawValue||'unreadable';
      }
      out.push({kind,ref,width:img.width,decoded});
    }
    if(make('4006381333932','EAN13')!==null||make('','CODE128')!==null||make('wrong','EAN13')!==null)throw Error('invalid barcode accepted');
    return out;
  });
  await page.screenshot({path:path.join(process.env.B02_QA,'barcodes.png')});
  for(const row of rows){
    console.log('PASS',row.kind,row.ref,row.width,'px, deterministic, decoder:',row.decoded??'unavailable');
    if(row.decoded!=null)assert.equal(row.decoded,row.ref);
  }
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
