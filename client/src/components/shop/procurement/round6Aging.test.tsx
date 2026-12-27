import React from 'react'
import { render, screen, cleanup, within } from '@testing-library/react'
import { it, expect, vi, afterEach, beforeEach } from 'vitest'
import Ledger from './SupplierLedgerReport'
import Aging from './APAgingReport'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-21T12:00:00+05:00'))
  vi.stubGlobal('ResizeObserver', class { observe(){} unobserve(){} disconnect(){} })
})
afterEach(() => {cleanup(); vi.useRealTimers(); vi.unstubAllGlobals()})

const bill = { id: 'b', supplier_id: 'a', supplier_name: 'Vendor A', bill_number: 'UAT-PB-01', bill_date: '2026-12-19', total_amount: 2065, balance_due: 1065, due_date: null }
const other = { ...bill, id: 'c', bill_number: 'OTHER', supplier_id: 'b', total_amount: 935, balance_due: 935, due_date: '2026-12-20' }
const both = { purchases: [bill, other], payments: [], outstandingBySupplier: {a:1065, b:935} }

it('C7 undated outstanding never becomes overdue from the bill date', () => {
  const {rerender}=render(<Ledger data={{purchases:[bill], payments:[], outstandingBySupplier:{a:1065}}}/>)
  expect(screen.getByText('PENDING')).toBeVisible()
  expect(screen.queryByText(/% overdue/)).toBeNull()
  rerender(<Ledger data={both}/>)
  expect(screen.getByText('~46.8% overdue')).toBeVisible()
  expect(screen.getByText('OVERDUE')).toBeVisible()
  rerender(<Ledger data={{...both,purchases:[bill,{...other,due_date:'2026-12-21'}]}}/>)
  expect(screen.queryByText(/% overdue/)).toBeNull()
})
it('C7 same-name suppliers remain distinct by ID in the volume panel', () => {
  render(<Ledger data={both}/>)
  const panel=within(screen.getByText('Top Suppliers by Volume').parentElement!)
  expect(panel.getAllByTitle(/Vendor A/)).toHaveLength(2)
  expect(panel.getByText(/2,065/)).toBeVisible()
  expect(panel.getByText(/935/)).toBeVisible()
})
it('C7 payment spacing comparison identifies the change between the halves', () => {
  const payments=[1,3,7,13].map(day=>({id:String(day),supplier_id:'a',supplier_name:'Vendor A',amount:250,payment_date:'2026-12-'+String(day).padStart(2,'0')}))
  render(<Ledger data={{purchases:[bill], payments, outstandingBySupplier:{a:1065}}}/>)
  expect(screen.getByText(/spacing changed by 4 days/i)).toBeVisible()
})
it('C8 AP legend, row and KPI preserve fractional amounts', () => {
  render(<Aging data={{summary:{current:2065.25},rows:[{...bill,bill_id:'b',balance_due:2065.25}]}}/>)
  expect(screen.getByText('Due date not set')).toBeVisible()
  expect(screen.getAllByText(/2,065\.25/).length).toBeGreaterThanOrEqual(3)
  expect(screen.queryByText(/2\.1k/)).toBeNull()
})
