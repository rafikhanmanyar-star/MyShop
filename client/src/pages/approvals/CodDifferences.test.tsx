import {it,expect} from 'vitest';
import {differences} from './CodDifferences';
import {sourceDocumentLink} from '../../components/corrections/sourceDocument';
import {hasFeature} from '../../config/edition';
it('viewing a source never selects correction',()=>{
  for(const name of ['Purchases','Expense','POS','SALES_RETURN','Khata','Hybrid']){
    const link=sourceDocumentLink(name,'one?correct=foo')!;
    expect(link.to).not.toContain('?correct=');
  }
  expect(hasFeature('heldSaleReview')).toBe(false);
});
it('separates short collection and custody from verified handovers',()=>{
  const order=(difference:number,handed:number,received=handed)=>({dispatch:{stage:'invoiced',proof:{collected:100000},ticket:{invoice:'inv',difference,handed}},receipts:[{amount:received}]}) as any;
  expect(differences([order(0,0)])).toEqual([]);
  expect(differences([order(4000,60000),order(4000,100000),order(-1000,100000),order(4000,100000,60000)]).map(x=>[x.balance,x.difference])).toEqual([[40000,4000],[0,4000],[0,-1000],[null,4000]]);
});