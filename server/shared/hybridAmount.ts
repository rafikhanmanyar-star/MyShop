import {taxLine,round2} from './salesTax.js';
import {allocateDiscountAcrossLines} from '../services/offerPricing.js';

export type TaxComponent={id:string;unitPrice:number;quantity:number;rate:number};
export type Priced={id:string;price:string;taxRate?:number;taxInclusive?:boolean;taxParts?:TaxComponent[]};
const paisa=(n:number)=>Math.round(n*100);

// Same calculation in the customer's draft and the two authoritative rechecks.
// Bundle discounts are allocated to the scaled components as in mobileOfferCheckout.
export function hybridAmount(p:Priced,count:number){
  const policy={registered:!!(p.taxRate||p.taxParts),inclusive:!!p.taxInclusive};
  const parts=p.taxParts??[{id:p.id,unitPrice:Number(p.price),quantity:1,rate:p.taxRate??0}];
  const lines=parts.map(l=>({...l,quantity:l.quantity*count}));
  const discount=p.taxParts?round2(parts.reduce((n,l)=>n+l.unitPrice*l.quantity,0)-Number(p.price)):0;
  const discounts=allocateDiscountAcrossLines(lines,round2(discount*count));
  const detail=lines.map((l,i)=>{
    const discountAmount=discounts[i];
    if(discountAmount<0||discountAmount>round2(l.quantity*l.unitPrice))throw new Error('discount');
    const t=taxLine(policy,{...l,discountAmount});
    return {...l,discountAmount,net:paisa(t.net),tax:paisa(t.tax),amount:paisa(t.gross)};
  });
  const amount=detail.reduce((n,l)=>n+l.amount,0);
  const tax=detail.reduce((n,l)=>n+l.tax,0);
  if(!Number.isSafeInteger(amount)||detail.some(l=>l.tax+l.net!==l.amount)||
     (p.taxParts&&amount-(policy.inclusive?0:tax)!==paisa(Number(p.price)*count)))throw new Error('amount');
  return {amount,...(policy.registered?{tax,net:amount-tax,inclusive:policy.inclusive,detail}:{})};
}
