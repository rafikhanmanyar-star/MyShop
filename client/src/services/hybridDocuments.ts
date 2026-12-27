import QRCode from 'qrcode';
import {printDocument} from './printer/printDocument';
import {cash,type Ticket} from './hybridOrderCenter';
import {documentReference} from '../../../server/shared/documentReference';

export async function printHybridDocument(o:Ticket,final:boolean){
  const d=o.dispatch!,t=d.ticket;
  const esc=(s:unknown)=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const ref=final?t.invoice:t.challan;
  if(!ref||final&&!d.proof)throw Error('Document unavailable');
  const qr=await QRCode.toDataURL(o.id,{width:256,margin:4});
  const rider=o.contact?.riders.find(r=>r.id===d.rider)?.name;
  const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="myshop-paper-width-mm" content="80">
    <style>@page{margin:0}body{font:12px/1.4 Arial;margin:3mm;max-width:174mm;overflow-wrap:anywhere}
    table{border-collapse:collapse;width:100%}td,th{padding:4px 1px;border-bottom:1px solid #999;text-align:right}
    td:first-child,th:first-child{text-align:left}tr,img{break-inside:avoid}img{display:block;width:30mm;margin:auto}
    h2,h3{text-align:center;margin:4px}small{display:block;font-size:10px}</style></head>
    <body><h2>${final?'Sales invoice':'Delivery challan'}</h2><h3>${esc(documentReference(ref))}</h3>
    ${esc(final?t.businessDate:new Date(t.picked).toLocaleString())}<br>Order H-${esc(o.id.slice(0,8).toUpperCase())}
    ${rider?'<br>Rider '+esc(rider):''}
    ${final?'<br>Challan '+esc(documentReference(t.challan)):'<br>'+esc(o.contact?.name)+' · '+esc(o.contact?.phone)+'<br>'+esc(o.destination)}
    <table><thead><tr><th>Item</th><th>Qty</th><th>Amount</th></tr></thead><tbody>
    ${o.items.map(l=>'<tr><td>'+esc(l.name)+'<small>'+esc(l.price)+' / '+esc(l.unit)+'</small></td><td>'+esc(l.qty)+'</td><td>'+esc(cash(l.amount))+'</td></tr>').join('')}
    </tbody></table>Tax included ${cash(o.items.reduce((n,l)=>n+(l.tax??0),0))}<br>Total ${cash(o.subtotal)}
    <h3>${final?'Collected '+cash(d.proof!.collected):'COD · Collect '+cash(o.subtotal)}</h3>
    ${final&&t.difference?'Difference under review '+cash(t.difference):''}
    <img alt="Order QR" src="${qr}"><small>Document ID ${esc(ref)}</small></body></html>`;
  const result=await printDocument(html);
  if(!result.ok&&!result.needsConfirm)throw Error();
}
