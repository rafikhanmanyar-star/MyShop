export function statementSummary(slug:string,rows:(string|number|null)[][]){
 const value=(name:string)=>Number(rows.find(r=>r[0]===name)?.[1])
 if(slug==='profit-loss'){
   const revenue=value('Income')
   const margin=(k:string)=>revenue>0&&Number.isFinite(value(k))?(value(k)/revenue*100).toFixed(2)+'%':'Unavailable'
   return 'Selected period · Gross margin '+margin('Gross profit')+' · Net margin '+margin('Net profit')
 }
 if(slug==='balance-sheet'&&rows.length){
   const difference=value('Assets')-value('Liabilities and equity')
   return 'Cumulative through cutoff · '+(Number.isFinite(difference)?'Balance check · Difference PKR '+difference.toFixed(2):'Balance check unavailable')
 }
 return ''
}
