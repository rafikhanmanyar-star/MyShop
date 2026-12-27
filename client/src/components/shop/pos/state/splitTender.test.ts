import { describe, it, expect } from 'vitest';
import { buildSalePayload, type SalePayloadInput } from './buildSalePayload';
import { allocateSplit, receiptAmount } from '../../../../../../server/shared/splitTender';

const cash = (amount:number) => ({method:'Cash',amount});
const card = (amount:number) => ({method:'Card',amount});
function checkout(payments:any[]) {
  const totalPaid = payments.reduce((n,p)=>n+p.amount,0);
  return buildSalePayload({saleNumber:'SIM-1',cart:[],payments,totalPaid,changeDue:Math.max(0,totalPaid-430),
    totals:{grandTotal:430}} as unknown as SalePayloadInput);
}

describe('SPLIT-01 prospective checkout',()=>{
  it('validates before simulated capture and stops on a captured difference',()=>{
    // Simulator only. A merchant reference allows recovery without charging twice.
    const charges = new Map<string,number>();
    function attempt(tender:number, electronic:number, captured=electronic) {
      const plan=checkout([cash(tender),card(electronic)]);
      if (!charges.has(plan.saleNumber)) charges.set(plan.saleNumber,captured);
      const details=[plan.paymentDetails[0],{...plan.paymentDetails[1],confirmedAmount:charges.get(plan.saleNumber)}];
      return allocateSplit(details,430,plan.totalPaid,plan.changeDue);
    }
    expect(()=>attempt(100,431)).toThrow(/exceed/);
    expect(()=>attempt(200,200)).toThrow(/covering/);
    expect(charges.size).toBe(0);
    expect(()=>attempt(300,200,201)).toThrow(/reconcile/);
    expect(()=>attempt(300,200)).toThrow(/reconcile/);
    expect([...charges.values()]).toEqual([201]);
  });
  it('keeps each confirmed noncash leg to the cent in all six permutations',()=>{
    const legs=[cash(300),{...card(90.09),confirmedAmount:90.09},{method:'Online',amount:109.91,capturedAmount:109.91}];
    for(const [a,b,c] of ['012','021','102','120','201','210']){
      const input=[legs[+a],legs[+b],legs[+c]];
      const plan=checkout(input);
      const stored=allocateSplit(plan.paymentDetails,430,500,70)!;
      expect(stored.map(p=>p.amount)).toEqual(input.map(p=>p.method==='Cash'?230:p.amount));
      expect(stored.map(receiptAmount)).toEqual(input.map(p=>p.amount));
      expect(allocateSplit(stored,430,500,70)).toEqual(stored);
    }
  });
  it('accounts for net input, exact, all change and fractional change once',()=>{
    for (const [due,received,applied,paid,change] of [[430,230,230,500,70],[430,230,230,430,0],
      [200,10,0,210,10],[430.01,300,230.01,500,69.99]]){
      const [p]=allocateSplit([cash(received),card(200)],due,paid,change)!;
      expect(p.amount).toBe(applied);
      expect(receiptAmount(p)).toBeCloseTo(applied+change,2);
    }
  });
  it('keeps single, credit and signed paths untouched',()=>{
    for(const details of [[cash(500)],[card(430)],[{method:'Khata',amount:430}]]){
      expect(allocateSplit(details,430,500,70)).toBeNull();
    }
    const mirror=[{...cash(-230),grossTender:300},card(-200)];
    expect(allocateSplit(mirror,-430,-430,0)).toBeNull();
    expect(mirror.map(receiptAmount)).toEqual([-230,-200]);
  });
  it('refuses contradictory change, totals and precision',()=>{
    expect(()=>allocateSplit([cash(300),card(200)],430,500,80)).toThrow(/change/);
    expect(()=>allocateSplit([cash(301),card(200)],430,500,70)).toThrow(/match/);
    expect(()=>allocateSplit([cash(300),card(200.001)],430,500,70)).toThrow(/precision/);
  });
});
