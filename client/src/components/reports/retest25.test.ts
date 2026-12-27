import {describe,expect,it} from 'vitest'
import {interimHtml,interimRows} from './interimSlip'
import {statementSummary} from './statement'
import {completeReport} from '../../../../server/shared/completeReport'

describe('Session 01 follow-up',()=>{
  const source={branch:'Branch',operator:'<owner>',terminal:'Desk',generated:'2026-12-23 18:01',cutoff:'2026-12-23 18:00',
    tz:'Asia/Karachi',counter:78,rider:50,khata:3,refunds:9,paidOut:6,invoiced:450,shortage:7}
  const row=['2026-12-22 12:01','','operator',90,206,'Uncounted','Uncounted','open','2026-12-22','live','ABC']
  it('separates the drawer from COD and signs withdrawals once',()=>{
    const values=Object.fromEntries(interimRows(row,source))
    expect(values['Cash refunds']).toBe(-9)
    expect(values['Paid out']).toBe(-6)
    expect(values['Expected in drawer']).toBe(206)
    expect(values.Counted).toBe('Uncounted')
    expect(values.Variance).toBe('Uncounted')
    expect(values['COD shortage at invoicing']).toBe(7)
    expect(values.Closed).toBeUndefined()
    const html=interimHtml('<test>',row,source)
    expect(html).toContain('&lt;owner&gt;')
    expect(html).not.toContain('<test>')
  })
  it('omits an unsupported Network allocation and avoids negative zero',()=>{
    const values=Object.fromEntries(interimRows(row,{...source,invoiced:undefined,paidOut:0,refunds:0}))
    expect(values['Hybrid invoiced']).toBeUndefined()
    expect(values['Paid out']).toBe(0)
    expect(values['Cash refunds']).toBe(0)
  })
  it('does not divide by zero or interpret a missing line as a profit',()=>{
    expect(statementSummary('profit-loss',[['Income',0],['Gross profit',12]])).toContain('Unavailable')
    expect(statementSummary('profit-loss',[['Income',150],['Gross profit',50],['Net profit',30]])).toContain('33.33%')
    expect(statementSummary('balance-sheet',[['Assets',100],['Liabilities and equity',95]])).toContain('5.00')
  })
  it('preserves identifiers and movement context when a report spans pages',async()=>{
    const full=await completeReport('ledger-reports',2,async offset=>({
      columns:['Number'],rows:offset?[['duplicate']]:[['duplicate'],['other']],total:3,
      rowRefs:offset?['id3']:['id1','id2'],interims:offset?[source]:[null,null]
    }))
    expect(full.rowRefs).toEqual(['id1','id2','id3'])
    expect(full.interims).toEqual([null,null,source])
  })
})
