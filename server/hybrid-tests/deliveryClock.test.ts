import {it,expect} from 'vitest';
import {withinReceipt,followsPickup,canPostEvidence} from '../hybrid/dispatch.js';

const t=Date.parse('2026-12-19T23:59:59.950+05:00');
const ticket={picked:t-1000};
for(const delta of [-100,0,38,92,100,499,500,501,3600000]){
  it('validates original rider, bridge and POS clocks at '+delta+'ms',()=>{
    const report={occurred:t+delta,received:t};
    expect(withinReceipt(report.occurred,t)).toBe(delta<=500);
    expect(followsPickup(ticket,report)).toBe(delta<=500);
    expect(canPostEvidence(ticket,report,t)).toBe(delta<=500);
    expect(canPostEvidence(ticket,{occurred:t-500,received:t+delta},t)).toBe(delta<=500);
    expect(report).toEqual({occurred:t+delta,received:t});
  });
}
it('forbids stacked skew, fractional timestamps and a one millisecond early pickup',()=>{
  expect(canPostEvidence(ticket,{occurred:t+499,received:t},t-2)).toBe(false);
  expect(followsPickup(ticket,{occurred:ticket.picked-1,received:t})).toBe(false);
  expect(followsPickup(ticket,{occurred:ticket.picked,received:t})).toBe(true);
  expect(followsPickup(ticket,{occurred:t+0.5,received:t})).toBe(false);
  expect(followsPickup(ticket,{occurred:t,received:null})).toBe(false);
  expect(followsPickup({}, {occurred:t,received:t})).toBe(false);
  expect(canPostEvidence(ticket,{occurred:t,received:t+86400000},t+86400001)).toBe(true);
});
