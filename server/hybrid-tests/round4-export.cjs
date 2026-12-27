// Synthetic output only. No network routes or printer.
const path=require('node:path'),fs=require('node:fs'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
const root=path.resolve('client');
const es=require(path.join(root,'node_modules/esbuild'));
const xl=require(path.join(root,'node_modules/xlsx'));
(async()=>{
 const dir=process.env.B02_QA;
 assert(dir);
 fs.mkdirSync(dir,{recursive:true});
 const bundle=await es.build({absWorkingDir:root,bundle:true,write:false,format:'iife',globalName:'report',entryPoints:['src/utils/reportExport.ts']});
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,args:['--disable-background-networking']});
 try{
   const page=await browser.newPage({acceptDownloads:true});
   await page.route('**/*',r=>r.abort());
   await page.addScriptTag({content:bundle.outputFiles[0].text});
   const text='اسلام آباد — ' + 'Synthetic company '.repeat(9)+'Last';
   for(const ext of ['csv','xlsx','pdf']){
     const event=page.waitForEvent('download');
     await page.evaluate(({text,ext})=>report.exportReportTable(ext,'Payment Method Summary',['Name','Retained PKR'],[[text,460],['Card',400],['All receipts',860]],'Synthetic shop · Whole shop · 19 December 2026 · PKR'),{text,ext});
     const target=path.join(dir,'wide.'+ext);
     await (await event).saveAs(target);
     if(ext==='csv')assert(fs.readFileSync(target,'utf8').includes(text+',460'));
     if(ext==='xlsx'){
       const book=xl.readFile(target);
       assert.equal(book.Sheets[book.SheetNames[0]].A2.v,text);
       assert(book.Sheets.Scope.A2.v.includes('Whole shop'));
     }
   }
   console.log('PASS long mixed-script label exact CSV and Excel. PDF generated for render verification.');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
