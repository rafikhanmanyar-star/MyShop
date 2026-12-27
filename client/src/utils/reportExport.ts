import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';

export type ExportFormat = 'csv' | 'xlsx' | 'pdf';

function downloadBlob(filename: string, mime: string, data: BlobPart) {
  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function exportRowsAsCsv(filename: string, headers: string[], rows: (string | number)[][]) {
  const esc = (v: string | number) => {
    const s = typeof v==='string' && /^\s*[=+@-]/.test(v) ? "'"+v : String(v);
    if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const lines = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))];
  downloadBlob(filename, 'text/csv;charset=utf-8', '\uFEFF' + lines.join('\n'));
}

function detailCount(headers:string[],rows:(string|number)[][]){
  if(headers.includes('Channel')&&rows.at(-1)?.[0]==='Grand total')return rows.length-1;
  return rows.length;
}
export function exportRowsAsXlsx(filename: string, sheetName: string, headers: string[], rows: (string | number)[][], context?:string) {
  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName.replace(/[\\/:?*\[\]]/g,' ').slice(0,31)||'Report');
  if(context)XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([[sheetName],[context],['Rows',detailCount(headers,rows)]]),'Scope');
  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  downloadBlob(filename, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buf);
}

export function exportRowsAsPdf(
  title: string,
  filename: string,
  headers: string[],
  rows: (string | number)[][],
  orientation: 'p' | 'l' = 'l', context?:string
) {
  const doc = new jsPDF({ orientation, unit: 'pt', format: 'a4' });
  // Standard PDF fonts do not shape Arabic or cover the complete local script.
  // Keep numeric cells searchable. Use the browser's font fallback and shaping
  // only on lines outside WinAnsi, without requesting a web font.
  const shaped=(s:string)=>/[^\x00-\xff\u2010-\u201f\u2022\u2026\u20ac]/.test(s);
  const draw=(text:string,x:number,y:number,width:number,size:number,header=false)=>{
    const canvas=document.createElement('canvas');
    const scale=4;
    canvas.width=Math.ceil(width*scale);
    canvas.height=Math.ceil(size*1.65*scale);
    const ctx=canvas.getContext('2d')!;
    ctx.scale(scale,scale);
    ctx.font=size+'px "Plus Jakarta Sans", "Segoe UI", sans-serif';
    ctx.fillStyle=header?'#fff':'#202020';
    ctx.direction=/^[\s\u200f]*[\u0600-\u08ff]/.test(text)?'rtl':'ltr';
    ctx.fillText(text,ctx.direction==='rtl'?width:0,size*1.12,width);
    doc.addImage(canvas.toDataURL('image/png'),'PNG',x,y,width,size*1.65,undefined,'FAST');
  };
  const textLine=(text:string,baseline:number,size:number)=>{
    if(shaped(text))draw(text,40,baseline-size,doc.internal.pageSize.getWidth()-80,size);
    else doc.text(text,40,baseline);
  };
  const pending=new WeakMap<object,string[]>();
  doc.setFontSize(14);
  textLine(title,48,14);
  doc.setFontSize(9);
  const lines=context?doc.splitTextToSize(context+' · '+detailCount(headers,rows)+' rows',doc.internal.pageSize.getWidth()-80):[];
  lines.forEach((line:string,i:number)=>textLine(line,64+i*11,9));
  autoTable(doc, {
    startY: 70+lines.length*11,
    didParseCell:({column,row,cell,section})=>{
      const numeric=rows.some(r=>typeof r[column.index]==='number');
      if(numeric)cell.styles.halign='right';
      if(section==='body'&&headers[0]==='Statement line'&&['Gross profit','Net profit','Liabilities and equity'].includes(String(rows[row.index]?.[0])))cell.styles.fontStyle='bold';
      if(section==='body'&&['PKR','Value'].includes(headers[column.index])&&typeof cell.raw==='string'&&/^-?\d+(\.\d+)?$/.test(cell.raw)&&typeof rows[row.index]?.[column.index]==='number')
        cell.text=[Number(cell.raw).toLocaleString('en-PK',{minimumFractionDigits:2,maximumFractionDigits:2})];
    },
    willDrawCell:({cell})=>{
      if(cell.text.some(shaped)){
        pending.set(cell,cell.text);
        cell.text=[];
      }
    },
    didDrawCell:({cell,section})=>{
      const content=pending.get(cell);
      if(!content)return;
      cell.text=content;
      pending.delete(cell);
      const size=cell.styles.fontSize;
      content.forEach((line,i)=>draw(line,cell.x+cell.padding('left'),cell.y+cell.padding('top')+i*size*1.15-1,
        Math.max(1,cell.width-cell.padding('horizontal')),size,section==='head'));
    },
    columnStyles:Object.fromEntries(headers.flatMap((_,i)=>rows.some(r=>typeof r[i]==='number')?[[i,{halign:'right'}]]:[])),
    head: [headers],
    body: rows.map((r) => r.map((c) => String(c))),
    styles: { fontSize: 8 },
    headStyles: { fillColor: [0, 71, 171] },
  });
  doc.save(filename);
}

export function exportReportTable(
  format: ExportFormat,
  baseName: string,
  headers: string[],
  rows: (string | number)[][],context?:string
) {
  const display=baseName;
  baseName=[baseName,context].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|]/g,' ').slice(0,172);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  if (format === 'csv') exportRowsAsCsv(`${baseName}-${stamp}.csv`, headers, rows);
  else if (format === 'xlsx') exportRowsAsXlsx(`${baseName}-${stamp}.xlsx`, display, headers, rows,context);
  else exportRowsAsPdf(display, `${baseName}-${stamp}.pdf`, headers, rows, headers[0]==='Session detail'?'p':'l',context);
}
