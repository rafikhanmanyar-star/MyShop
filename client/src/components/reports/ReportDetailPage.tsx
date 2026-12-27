import {statementSummary} from './statement';
import {interimHtml,interimRows} from './interimSlip';
import {ReportTrace,type Target} from './ReportTrace';
import Modal from '../ui/Modal';
import {RegisterSearch,useRowWindow,RegisterOptions} from './RegisterControls'
import {flushSync} from 'react-dom'
import CopyInvoice from '../ui/CopyInvoice';
import {zSlipHtml} from '../shop/day/zSlip';
import {EDITION} from '../../config/edition';
import React, { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Download, Loader2, Printer } from 'lucide-react';
import { useReportFilters } from '../../hooks/useReportFilters';
import { roleHasReportPermission } from '../../lib/reportPermissions';
import { reportsApi, type ReportCatalogEntry } from '../../services/reportsApi';
import { exportReportTable, type ExportFormat } from '../../utils/reportExport';
import { useAuth } from '../../context/AuthContext';
import { isReportCategoryId } from '../../types/reports';
import Button from '../ui/Button';
import ReportShell from './ReportShell';
import type { PinnedReports } from './catalogue/usePinnedReports';
import { itemKeyFor } from './catalogue/catalogueModel';

function shown(value:unknown,label=''){
  if(value==null)return '—';
  if(typeof value!=='number')return String(value);
  if(!Number.isFinite(value))return 'Unavailable';
  const money=/\b(PKR|debit|credit|revenue|cash|opening|counted|expected|variance|shortage|excess|amount|Dr|Cr|refunds|paid out|transfers|riders|actual close|profit|sales|balance|cost|price)\b/i.test(label);
  return value.toLocaleString('en-PK',money?{minimumFractionDigits:2,maximumFractionDigits:2}:{maximumFractionDigits:8});
}

const PAGE_SIZE = 100;

export interface ReportDetailPageProps {
  catalog: ReportCatalogEntry[];
  pins: PinnedReports;
  renderFilterBar: (exports: React.ReactNode) => React.ReactNode;
}

const ReportDetailPage: React.FC<ReportDetailPageProps> = ({ catalog, pins, renderFilterBar }) => {
  const { user,tenant } = useAuth();
  const [retry,setRetry]=useState(0);
  const request=React.useRef(0);
  type Selection = { id:string; generation:number; controller:AbortController };
  const selected=React.useRef<Selection|null>(null);
  const interimFrame=React.useRef<HTMLIFrameElement|null>(null);
  const frame=React.useRef<HTMLIFrameElement|null>(null);
  const [preview,setPreview]=useState<{selection:Selection; html:string; ready:boolean; legacy:boolean}|null>(null);
  const [missing,setMissing]=useState(false);
  const previous=React.useRef<HTMLElement|null>(null);
  const invalidate=()=>{
    const old=selected.current;
    selected.current=null;
    old?.controller.abort();
  };
  const active=(s:Selection)=>selected.current===s && request.current===s.generation && !s.controller.signal.aborted;
  const closeDetail=()=>{
    invalidate();setDetail(null);setPreview(null);setMissing(false);
    previous.current?.focus({preventScroll:true});
  };
  const [expanded,setExpanded]=useState<string[]>([]);
  const [trail,setTrail]=useState<Target[]>([]);
  const push=(t:Target)=>setTrail(stack=>[...stack,t]);
  const [detail,setDetail]=useState<(string|number|null)[]|null>(null);
  const { reportCategory = '', reportSlug = '' } = useParams<{ reportCategory: string; reportSlug: string }>();
  const { category, setCategory, filters, range } = useReportFilters();
  const [params]=useSearchParams();
  const accountCode=reportSlug==='ledger-reports'?params.get('accountCode'):'';
  const canExport = roleHasReportPermission(user?.role, 'reports.export');

  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [sort,setSort]=useState({index:-1,dir:1});
  const [column,setColumn]=useState(-1);
  const [hideZero,setHideZero]=useState(false);
  const [channel,setChannel]=useState('all');
  const [result, setPayload] = useState<Awaited<ReturnType<typeof reportsApi.reportData>> | null>(null);

  const [exportJobId, setExportJobId] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exportErr, setExportErr] = useState<string | null>(null);

  const branch = filters.branchId?.trim() || null;
  const from = range.from;
  const to = range.to;
  const entry = catalog.find((e) => e.category === reportCategory && e.slug === reportSlug);
  const itemKey = itemKeyFor(reportCategory, reportSlug);
  const { markOpened } = pins;

  useEffect(() => {
    if (reportCategory && isReportCategoryId(reportCategory) && reportCategory !== category) {
      setCategory(reportCategory);
    }
  }, [reportCategory, category, setCategory]);

  useEffect(() => {
    if (reportCategory && reportSlug) markOpened(itemKey);
  }, [reportCategory, reportSlug, itemKey, markOpened]);

  useEffect(() => {
    setHideZero(false);setSearch('');setColumn(-1);setSort({index:-1,dir:1});setChannel('all');
  }, [reportCategory, reportSlug, from, to, branch]);

  React.useLayoutEffect(()=>{
    request.current++;setTrail([]);setExpanded([]);
    setPayload(null);setErr(null);invalidate();setDetail(null);setPreview(null);setMissing(false);
    setExportJobId(null);setExportStatus(null);setExportErr(null);
    return ()=>{invalidate();request.current++};
  },[reportCategory,reportSlug,from,to,branch,user?.id,user?.role,tenant?.id,retry]);

  useEffect(() => {
    if (!reportCategory || !reportSlug) return;
    if (from>to || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      setErr('Pick a valid date range in the filters above.');
      setPayload(null);
      return;
    }
    let cancelled = false;
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),60000);
    (async () => {
      setLoading(true);
      setErr(null);
      try {
        setPayload(null);
        const res=await reportsApi.reportData({category:reportCategory,slug:reportSlug,from,to,branchId:branch,complete:true,signal:controller.signal});
        if(['Notice','Error'].includes(res.columns[0])||res.rows.length!==res.total)
          throw Error('Report incomplete. Retry from the start.');
        // Keep the original API order for legacy readers. Render and export the same column permutation.
        if(reportSlug==='trial-balance' && res.columns.slice(3).join('|')==='Movement Dr|Movement Cr|Opening Dr|Opening Cr|Closing Dr|Closing Cr'){
          const order=[0,1,2,5,6,3,4,7,8];
          res.columns=order.map(i=>res.columns[i]);
          res.rows=res.rows.map(row=>order.map(i=>row[i]));
          res.rowKinds=res.rows.map(row=>row[0]===''&&row[1]==='Grand total'?'total':'detail');
        }
        if(!cancelled)setPayload(res);
      } catch (e: any) {
        if (!cancelled) {
          setErr(controller.signal.aborted?'Report timed out. Retry from the start.':e?.message || e?.error || 'Failed to load report');
          setPayload(null);
        }
      } finally {
        clearTimeout(timer);
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(timer);controller.abort();
    };
  }, [reportCategory, reportSlug, from, to, branch,user?.id,user?.role,tenant?.id,retry]);

  useEffect(() => {
    if (!exportJobId) return;
    let cancelled = false;
    let intervalId = 0;
    const tick = async () => {
      try {
        const j = await reportsApi.getExportJob(exportJobId);
        if (cancelled) return;
        setExportStatus(j.status);
        if (j.status === 'failed') setExportErr(j.errorMessage || 'Export failed');
        if (j.status === 'completed' || j.status === 'failed') window.clearInterval(intervalId);
      } catch (e: any) {
        if (!cancelled) setExportErr(e?.message || 'Poll failed');
      }
    };
    void tick();
    intervalId = window.setInterval(() => void tick(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [exportJobId]);

  const payload=React.useMemo(()=>{
    if(!result)return null;
    const method=result.columns.indexOf('Payment');
    const source=result.columns.indexOf('Channel');
    const query=search.trim().toLowerCase();
    const totalRow=(i:number)=>result.rowKinds?.[i]==='total';
    const rows=result.rows.filter((r,i)=>!totalRow(i)&&(!accountCode||r[result.columns.indexOf('Code')]===accountCode)&&(!hideZero||reportSlug!=='trial-balance'||r[7]!==0||r[8]!==0)&&(!query||r.some((v,k)=>(column===-1||column===k)&&String(v??'').toLowerCase().includes(query)))&&
      (channel==='all'||(source>=0 ? String(r[source]).toLowerCase()===channel : method<0 || (r[method]==='Hybrid COD')===(channel==='hybrid'))));
    // Activity rows arrive newest first, including deterministic ties and UTC offsets.
    const chronological=sort.index===0 && reportSlug==='delivery-activity';
    if(chronological && sort.dir===1)rows.reverse();
    if(!chronological && sort.index>=0)rows.sort((a,b)=>{
      const x=a[sort.index],y=b[sort.index];
      return sort.dir*(typeof x==='number'&&typeof y==='number'?x-y:String(x??'').localeCompare(String(y??''),undefined,{numeric:true}));
    });
    const detailCount=rows.length;
    // The distinct receipt count is for the complete selection only.
    if(!query && !hideZero && channel==='all' && result.rowKinds)rows.push(...result.rows.filter((_,i)=>totalRow(i)));
    if(rows.length && (reportSlug==='register-activity'||reportSlug==='cashier-performance') && result.columns.includes('Revenue')){
      rows.push(result.columns.map((c,i)=>i===0?'Grand total':c==='Channel'?(channel==='all'?'All':channel):
        ['Completed','Revenue','Tickets','Voids'].includes(c)?rows.reduce((v,r)=>v+Math.round(Number(r[i])*100),0)/100:null));
    }
    return {...result,rows,detailCount,total:rows.length};
  },[result,search,sort,channel,reportSlug,column,hideZero,accountCode]);
  const title = entry?.title || reportSlug?.replace(/-/g, ' ') || 'Report';
  const scope=result?.meta?.scope||(branch?'Selected branch':'Whole shop');
  const shopLabel=result?.meta?.shop||tenant?.company_name||'MyShop';
  const period=['accounts-payable-aging','outstanding-payables','balance-sheet','inventory-valuation','warehouse-stock'].includes(reportSlug||'')?'As of '+to:from+' to '+to;
  const statement=result?.accountsByLine?statementSummary(reportSlug,result.rows):'';
  const context=[shopLabel,scope,period,'PKR',statement&&('Full statement · '+statement),accountCode?'Account '+accountCode:'',channel==='all'?'':channel,hideZero?'Zero closing balances hidden':'',search.trim()?'Filtered':''].filter(Boolean).join(' · ');
  const drillQuery=new URLSearchParams({preset:'custom',from,to});
  if(branch)drillQuery.set('branch',branch);
  const canDrill=(cat:string,slug:string)=>roleHasReportPermission(user?.role,'reports.view')&&
    catalog.some(e=>e.category===cat&&e.slug===slug);
  const interim=detail&&result?.interims?.[result.rows.indexOf(detail)];
  const scopeRef=detail&&result?.rowRefs?.[result.rows.indexOf(detail)];
  const volume=detail?.[result?.columns.findIndex(c=>c==='Tickets'||c==='Completed')??-1];
  const voids=detail?.[result?.columns.indexOf('Voids')??-1];
  const amount=detail?.[result?.columns.indexOf('Revenue')??-1];
  const exportRows = useCallback(
    (fmt: ExportFormat) => {
      if (!canExport || !payload?.columns?.length) return;
      if(fmt==='pdf'&&result?.interims?.some(Boolean)){
        const lines=payload.rows.flatMap(row=>{
          const x=result.interims?.[result.rows.indexOf(row)];
          return x?[['Interim X','Open · Not final'],...interimRows(row,x)]:[['Closed session',row[10]??'—'],...result.columns.map((c,i)=>[c,row[i]??'—'])];
        });
        exportReportTable(fmt,title,['Session detail','Value'],lines,context);return;
      }
      const rows = payload.rows.flatMap(r=>{
        const accounts=payload.accountsByLine?.[String(r[0])]??[];
        const extra=fmt!=='csv'&&expanded.includes(String(r[0]))?accounts.map(a=>['  '+a.code+' · '+a.name,a.amount]):[];
        return [r.map(c=>c??''),...extra];
      });
      exportReportTable(fmt, title, payload.columns, rows, context);
    },
    [payload, result, title, context, canExport, expanded]
  );

  const onQueueServerCsv = async () => {
    if (!canExport || !reportCategory || !reportSlug) return;
    const token=request.current;
    setExportJobId(null);setExportErr(null);
    setExportStatus('pending');
    try {
      const out = await reportsApi.queueReportExport({ format: 'csv', reportCategory, reportSlug, from, to, branchId: branch });
      if(token!==request.current)return;
      setExportJobId(out.id);
      setExportStatus(out.status || 'pending');
    } catch (e: any) {
      if(token!==request.current)return;
      setExportErr(e?.message || 'Could not queue export');
      setExportStatus(null);
    }
  };

  const onDownloadServerCsv = async () => {
    if (!exportJobId) return;
    try {
      const token=request.current;
      const blob = await reportsApi.downloadExportBlob(exportJobId);
      if(token!==request.current)return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${title} ${period} PKR - full.csv`.replace(/[\\/:*?"<>|]/g,' ');
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      setExportErr(e?.message || 'Download failed');
    }
  };

  const loadClosing=async(selection:Selection)=>{
    const z=await reportsApi.savedClosing(selection.id,from,to,branch,selection.controller.signal);
    if(z?.id!==selection.id||!z.snapshot?.stats||!z.snapshot?.closing||!z.closedAt)throw Error('Missing snapshot');
    const shop=z.shop||result?.meta?.shop||tenant?.company_name||tenant?.name||'';
    const label=EDITION==='simple'?undefined:
      (z.snapshot.stats.closingLayout===2?'Daily Closing Report · Counter shift':'Shift Z-slip')+' · '+(z.cashier||'Operator unavailable');
    return {html:zSlipHtml(shop,z,z.snapshot,label),legacy:z.snapshot.stats.closingLayout!==2};
  };
  const openRow=async(row:(string|number|null)[], opener:HTMLElement)=>{
    invalidate();
    const label=String(row[0])
    if(result?.accountsByLine?.[label]?.length){
      setExpanded(curr=>curr.includes(label)?curr.filter(k=>k!==label):[...curr,label])
      return
    }
    const shift=result?.closingIds?.[result.rows.indexOf(row)];
    previous.current=opener;
    opener.focus({preventScroll:true});
    const ref=result?.rowRefs?.[result.rows.indexOf(row)];
    if(ref&&['trial-balance','ledger-reports','receipt-register'].includes(reportSlug)){
      push({key:reportCategory+'/'+reportSlug,ref});return;
    }
    setDetail(row);setPreview(null);setMissing(false);
    if(!shift||!user||!(EDITION==='simple'||user.role==='admin')){
      if(result?.closingIds&&row[7]==='closed')setMissing(true);
      return;
    }
    const selection={id:shift,generation:request.current,controller:new AbortController()};
    selected.current=selection;
    try{
      const saved=await loadClosing(selection);
      if(active(selection))setPreview({...saved,selection,ready:false});
    }catch{if(active(selection))setMissing(true)}
  };
  const reprinting=React.useRef<Selection|null>(null);
  const reprint=async()=>{
    if(!preview?.ready)return;
    const {selection}=preview;
    if(!active(selection)||reprinting.current===selection)return;
    reprinting.current=selection;
    try{
      const current=await loadClosing(selection);
      if(!active(selection))return;
      const target=frame.current;
      if(!target?.contentWindow||target.dataset.shift!==selection.id||
        current.html!==preview.html||target.srcdoc!==preview.html)throw Error('Closing changed');
      target.contentWindow.print();
    }catch{
      if(active(selection)){setPreview(null);setMissing(true);invalidate()}
    }finally{
      if(reprinting.current===selection)reprinting.current=null;
    }
  };
  const drawer=reportSlug==='cash-drawer-summary'&&payload?.columns[0]==='Session'&&payload.columns[17]==='Variance';
  const total = payload?.total ?? 0;
  const [printing,setPrinting]=useState(false)
  const columns=drawer&&!printing?[0,1,6,13,16,17,7,8,9,5,2,3]:payload?.columns.map((_,i)=>i)??[];
  const printReport=()=>{
    // Print the whole filtered projection in the report shell, then restore the same window.
    flushSync(()=>setPrinting(true))
    try {window.print()} finally {flushSync(()=>setPrinting(false))}
  }
  const view=useRowWindow(total,JSON.stringify([reportSlug,branch,from,to,search,column,channel,sort]),PAGE_SIZE)
  const hasRows = Boolean(payload?.rows?.length);
  const exports = (
    <>
      {canExport && (
        <>
          <Button type="button" variant="secondary" size="sm" disabled={!hasRows} onClick={() => exportRows('xlsx')}>
            Excel
          </Button>
          <Button type="button" variant="secondary" size="sm" disabled={!hasRows} onClick={() => exportRows('pdf')}>
            PDF
          </Button>
        </>
      )}
      <Button type="button" variant="secondary" size="sm" disabled={!hasRows||loading||!!err} onClick={printReport}>
        <Printer className="size-4" aria-hidden />
        Print
      </Button>
    </>
  );

  return (
    <ReportShell title={title} description={entry?.description} pinned={pins.isPinned(itemKey)} onTogglePin={() => pins.togglePin(itemKey)} filterBar={renderFilterBar(exports)}>
      {(exportStatus || exportErr) && (
        <div className="rounded-lg border border-border bg-surface-1 px-3 py-2 text-sm" role="status">
          {exportErr && <p className="font-medium text-danger">{exportErr}</p>}
          {exportJobId && (
            <p className="text-fg-muted">
              Full export {exportStatus === 'completed' ? 'is ready' : exportStatus === 'failed' ? 'failed' : 'is being prepared…'}
            </p>
          )}
        </div>
      )}

      {err && <div className="rounded-lg border border-warning/40 bg-warning-soft px-4 py-3 text-sm text-fg">{err} <button className="underline" onClick={()=>setRetry(v=>v+1)}>Retry</button></div>}
      {trail.map((target,i)=><ReportTrace key={i+'-'+target.ref} target={target} from={from} to={to} branch={branch}
        close={()=>setTrail(stack=>stack.slice(0,-1))} push={push} canReadSales={canDrill('sales','receipt-register')}/>)}
      {detail&&<Modal reportView isOpen onClose={closeDetail} title={interim?'Interim X · Open · Not final':preview?'Saved closing report':title+' · Detail'} size={preview||interim?"sm":"md"}>
        <button onClick={closeDetail}>← Back to results</button>
        {missing?<p role="alert">The saved closing report is unavailable.</p>:preview?
          <><button className="ml-4" disabled={!preview.ready} onClick={()=>void reprint()}>Reprint</button>
          {preview.legacy&&<p>Historical closing. Sales detail may be incomplete. Original figures are preserved.</p>}
          <iframe ref={frame} key={preview.selection.id} data-shift={preview.selection.id}
            onLoad={e=>{
              const doc=e.currentTarget.contentDocument;
              if(!active(preview.selection)||doc?.URL!=='about:srcdoc')return;
              e.currentTarget.style.height=(doc.body.offsetHeight+36)+'px';
              doc.addEventListener('keydown',key=>{
                if(key.key==='Escape'&&!key.defaultPrevented&&active(preview.selection)){
                  key.preventDefault();
                  closeDetail();
                }
              });
              setPreview(p=>p?.selection===preview.selection?{...p,ready:true}:p);
            }}
            sandbox="allow-same-origin allow-modals" title="Saved closing report" id="closing-preview" className="mx-auto mt-2 max-h-[65vh] max-w-full w-[82mm] bg-white" srcDoc={preview.html}/></>:
          selected.current?<p role="status">Loading saved closing…</p>:
          <>
          {interim?<><button className="ml-4 underline" onClick={()=>interimFrame.current?.contentWindow?.print()}>Print interim X</button>
            {canExport&&<button className="ml-4 underline" onClick={()=>exportReportTable('pdf','Interim X · Open · Not final',['Session detail','Value'],interimRows(detail,interim),shopLabel+' · PKR')}>Interim PDF</button>}
            <iframe ref={interimFrame} title="Interim print" sandbox="allow-same-origin allow-modals" className="mx-auto mt-2 h-[62vh] max-w-full w-[84mm] bg-white" srcDoc={interimHtml(shopLabel,detail,interim)}/>
          </>:<dl>{detail.map((value,i)=><div key={i} className="flex flex-wrap justify-between gap-2 border-b py-2"><dt>{result?.columns[i]}</dt><dd className="break-all">{shown(value,result?.columns[i])}</dd></div>)}</dl>}
          {reportSlug==='trial-balance'&&!!detail[0]&&canDrill('financial','ledger-reports')&&
            <Link className="text-brand underline" to={'/dashboard/reports/financial/ledger-reports?'+drillQuery+'&accountCode='+encodeURIComponent(detail[0])}>View period ledger</Link>}
          {['cashier-performance','register-activity'].includes(reportSlug)&&<>
            {typeof volume==='number'&&typeof amount==='number'&&volume>0&&<p>Revenue per completed ticket · {shown(amount/volume,'PKR')}</p>}
            {typeof volume==='number'&&typeof voids==='number'&&volume+voids>0&&<p>Voids ÷ (completed + voids) · {(voids*100/(volume+voids)).toFixed(1)}%</p>}
            {scopeRef&&canDrill('sales','receipt-register')&&<button className="block text-brand underline my-2" onClick={()=>push({key:'cash_shift/'+reportSlug,ref:scopeRef})}>View receipts · {String(detail[0])}</button>}
            {canDrill('sales','receipt-register')&&<Link className="text-brand underline" to={'/dashboard/reports/sales/receipt-register?'+drillQuery}>Issued receipts · all operators in this scope</Link>}
          </>}
          </>}
      </Modal>}

      <div className="rounded-xl border border-border bg-surface-1">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <span className="text-caption text-fg-muted">
            {context}
            {' · '}
            {total > 0 ? `${payload?.detailCount} ${payload?.detailCount===1?'row':'rows'}` : loading ? 'Loading…' : err?'Unavailable':reportSlug==='cash-difference-report'&&payload&&!search?'No cash differences for this period':'No rows'}
          </span>
          <div className="flex flex-wrap items-center gap-1 text-xs">
            {canExport && <Button type="button" variant="ghost" size="sm" disabled={!hasRows} onClick={() => exportRows('csv')}>
              <Download className="size-4" aria-hidden />
              CSV (filtered)
            </Button>}
            {canExport && (
              <Button type="button" variant="ghost" size="sm" disabled={!hasRows||!!err||loading||exportStatus==='pending'||exportStatus==='processing'} title="All rows for this date and branch, before local search or channel filters" onClick={onQueueServerCsv}>
                Full CSV (all rows)
              </Button>
            )}
            {canExport && exportJobId && exportStatus === 'completed' && (
              <Button type="button" variant="secondary" size="sm" onClick={onDownloadServerCsv}>
                Download full CSV
              </Button>
            )}
            {accountCode&&<Link className="underline" to={'/dashboard/reports/financial/ledger-reports?'+drillQuery}>All accounts</Link>}
            <RegisterSearch name="report" value={search} change={setSearch}/>
            <RegisterOptions>
              <label>Search column <select className="input" value={column} onChange={e=>setColumn(Number(e.target.value))}>
                <option value={-1}>All columns</option>
                {result?.columns.map((name,i)=><option key={i} value={i}>{name}</option>)}
              </select></label>
            </RegisterOptions>
            {(result?.columns.includes('Payment')||result?.columns.includes('Channel'))&&<label>Channel <select aria-label="Channel" value={channel} onChange={e=>setChannel(e.target.value)}><option value="all">All</option><option value="counter">Counter</option><option value="hybrid">Hybrid</option>{result.rows.some(r=>r[result.columns.indexOf('Channel')]==='Unknown')&&<option value="unknown">Unknown</option>}</select></label>}
            {reportSlug==='trial-balance'&&result?.columns.includes('Closing Dr')&&<label><input type="checkbox" checked={hideZero} onChange={e=>setHideZero(e.target.checked)}/> Hide zero closing balances</label>}
            <button onClick={()=>{setSearch('');setColumn(-1);setChannel('all');setSort({index:-1,dir:1})}}>Clear</button>
          </div>
        </div>

        {result?.accountsByLine&&<p className="px-4 py-1 text-xs text-fg-muted">Select a category to see accounts. Select an account for its period ledger with opening balance. CSV contains summary rows only.</p>}
        {drawer&&<p className="px-3 py-1 text-xs text-fg-muted">Select a session for all movements and times. Expected cash is per session.</p>}
        <div {...view.scroll} className="relative overflow-auto max-h-[60vh] print:max-h-none print:overflow-visible">
          {loading && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-surface-1/60">
              <Loader2 className="size-7 animate-spin text-brand" aria-label="Loading" />
            </div>
          )}
          {printing&&result?.interims?.some(Boolean)&&payload?.rows.map((row,i)=>{
           const x=result.interims?.[result.rows.indexOf(row)];
           return <section key={i} className="break-inside-avoid"><h3>{x?'Interim X · Open · Not final':'Closed session'}</h3>
            {(x?interimRows(row,x):result.columns.map((c,j)=>[c,row[j]])).map(([k,v],j)=><div className="flex justify-between" key={j}><span>{k}</span>{shown(v,'PKR')}</div>)}</section>
          })}
          <table hidden={printing&&result?.interims?.some(Boolean)} className={`table-modern w-full min-w-[480px] ${drawer&&!printing?'drawer-grid':''}`}>
            <thead className="sticky top-0 z-10 bg-surface-1">
              <tr>
                {columns.map(index => {const c=payload!.columns[index];return (
                  <th key={c} className={`${payload?.rows.some(r=>typeof r[index]==='number')?'!text-right':''} whitespace-nowrap sticky top-0 bg-surface-1 ${index===0?'left-0 z-10':index===1&&c==='Business date'?'left-28 z-10':''} ${c==='Session'&&index===0?'min-w-28':''}`}>
                    <button onClick={()=>setSort({index,dir:sort.index===index?-sort.dir:1})}>{c} {sort.index===index?(sort.dir===1?'↑':'↓'):''}</button>
                  </th>
                )})}
              </tr>
            </thead>
            <tbody>
              {(payload?.rows || []).slice(printing?0:view.start,printing?total:view.end).map((row, i) => (
                <React.Fragment key={(printing?0:view.start)+i}>
                <tr data-register-row aria-expanded={result?.accountsByLine?.[String(row[0])]?.length?expanded.includes(String(row[0])):undefined} tabIndex={0} className={`cursor-pointer focus:ring-2 ${['Gross profit','Net profit','Liabilities and equity'].includes(String(row[0]))||row[0]==='Grand total'||row[1]==='Grand total'||row[0]==='All receipts'?'font-bold border-t-2':''}`} onClick={e=>void openRow(row,(e.target as HTMLElement).closest('button')??e.currentTarget)}
                  onKeyDown={e=>{if((e.key==='Enter'||e.key===' ')&&e.target===e.currentTarget){e.preventDefault();void openRow(row,e.currentTarget)}}}>
                  {columns.map(j=>{const cell=row[j];return (
                    <td key={j} className={`max-w-[280px] truncate print:whitespace-normal print:break-words print:overflow-visible ${typeof cell === 'number' ? 'num !text-right tabular-nums' : ''} ${j===0?'sticky left-0 bg-surface-1':j===1&&payload?.columns[j]==='Business date'?'sticky left-28 bg-surface-1':''}`}>
                      {j===0&&!!result?.accountsByLine?.[String(row[0])]?.length&&<span className="inline-block w-5 text-brand" aria-hidden>{expanded.includes(String(row[0]))?'▾':'▸'}</span>}
                      {drawer&&j===6?<span className="rounded bg-surface-2 px-1 font-semibold capitalize">{cell}</span>:shown(cell,payload?.columns[j])}
                      {!printing&&['Receipt','Sale #','Invoice','Invoice #'].includes(payload?.columns[j]??'')&&typeof cell==='string'&&<CopyInvoice value={cell}/>}
                      {j===0&&row[7]==='closed'&&result?.closingIds&&<div className="print:hidden">
                        {result.closingIds[result.rows.indexOf(row)]&&(EDITION==='simple'||user?.role==='admin')?
                          <button className="text-brand underline">View closing report</button>:'Saved report unavailable'}
                      </div>}
                    </td>
                  )})}
                </tr>
                {expanded.includes(String(row[0]))&&result?.accountsByLine?.[String(row[0])]?.map(a=>
                  <tr key={a.id} className="bg-surface-2"><td><button className="ml-6 underline text-brand"
                    onClick={()=>push({key:'financial/trial-balance',ref:a.id})}>{a.code} · {a.name}</button></td>
                    <td className="text-right tabular-nums">{shown(a.amount,'PKR')}</td></tr>)}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
        {payload?.notes?.length ? (
          <ul className="space-y-1 border-t border-border px-4 py-2.5 text-caption text-fg-muted" aria-label="Report notes">
            {payload.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        ) : null}
      </div>
    </ReportShell>
  );
};

export default ReportDetailPage;
