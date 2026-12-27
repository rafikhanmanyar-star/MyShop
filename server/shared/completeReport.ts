/** Only these query runners return the full set irrespective of offset. */
const single=new Set(['sales-by-hour','tax-summary','payment-method-summary','consolidated-sales','consolidated-p-l',
  'role-permission-audit','profit-loss','balance-sheet','cash-flow','income-summary','tax-report','customer-retention',
  'loyalty-reports','repeat-purchase-analysis','purchase-trends','warehouse-stock','inventory-movement',
  'inventory-turnover','regional-sales-heatmap','table-turnover','delivery-time-analysis','rider-performance']);

type Table={interims?:(import('./interim.js').Interim|null)[];rowRefs?:(string|null)[];closingIds?:(string|null)[];columns:string[];rows:(string|number|null)[][];total:number;notes?:string[]};
export async function completeReport<T extends Table>(slug:string,size:number,fetch:(offset:number)=>Promise<T>,
  cancelled:()=>boolean=()=>false):Promise<T>{
  const guard=()=>{if(cancelled())throw Error('Report cancelled')};
  guard();
  const first=await fetch(0);
  guard();
  const result={...first,interims:first.interims?.slice(),rowRefs:first.rowRefs?.slice(),rows:[...first.rows],...(first.closingIds?{closingIds:[...first.closingIds]}:{})};
  const check=(part:T)=>{
    if(part.columns[0]==='Error')throw Error(String(part.rows[0]?.[0]??'Report unavailable'));
    if(part.columns[0]==='Notice')return false;
    if(part.columns.join('|')!==first.columns.join('|'))throw Error('Report changed while loading. Retry.');
    return true;
  };
  if(!check(first))return {...result,notes:[String(first.rows[0]?.[0]??'')],rows:[],total:0};
  let page=first;
  while(!cancelled()&&!single.has(slug)&&page.rows.length===size){
    page=await fetch(result.rows.length);
    guard();
    if(!check(page))throw Error('Report interrupted. Retry from the start.');
    if(!page.rows.length)break;
    result.rows.push(...page.rows);
    if(page.interims)result.interims?.push(...page.interims);
    if(page.rowRefs)result.rowRefs?.push(...page.rowRefs);
    if(page.closingIds)result.closingIds?.push(...page.closingIds);
  }
  guard();
  if(first.total>result.rows.length)throw Error('Incomplete report. Refresh the selected range.');
  return {...result,total:result.rows.length};
}
