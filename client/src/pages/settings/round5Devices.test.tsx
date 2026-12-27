import React from 'react';
import {act,fireEvent,render,screen} from '@testing-library/react';
import {expect,it,vi} from 'vitest';
import PrintersSection from './sections/PrintersSection';
const stub=vi.hoisted(()=>({start:vi.fn(),stop:vi.fn(),print:vi.fn(),info:vi.fn(),error:vi.fn(),success:vi.fn()}));
vi.mock('../../services/barcode/barcodeScanner',()=>({createBarcodeScanner:()=>stub}));
vi.mock('../../components/ui/Toast',()=>({useToast:()=>stub}));
vi.mock('./sections/ThisPcPrinter',()=>({default:()=>null}));
vi.mock('./sections/PrinterSelect',()=>({default:()=>null}));
vi.mock('./sections/receiptSample',()=>({printTestReceipt:stub.print}));
vi.mock('../../services/shopApi',()=>({shopApi:{getPosSettings:async()=>({receipt_copies:1}),getReceiptSettings:async()=>({})}}));
vi.mock('./useSectionLock',()=>({useSectionLock:()=>({})}));
it('C2 simulated scanner stops at 30 seconds and on unmount, printer dialog is not a confirmed print',async()=>{
  const view=render(<PrintersSection {...{label:'Devices',canEdit:false,userName:'Fixture'} as any}/>);
  const test=await screen.findByText('Test scanner');
  expect(screen.getByLabelText('Copies per sale')).toHaveValue(1);
  expect(screen.getByText(/Open drawer/).closest('button')).toBeDisabled();
  stub.print.mockResolvedValueOnce({needsConfirm:true,ok:true});
  await act(async()=>{fireEvent.click(screen.getByText('Print test receipt'))});
  expect(stub.info).toHaveBeenCalledOnce();
  expect(stub.success).not.toHaveBeenCalled();
  stub.print.mockResolvedValueOnce({ok:false,reason:'Synthetic cancel'});
  await act(async()=>{fireEvent.click(screen.getByText('Print test receipt'))});
  expect(stub.error).toHaveBeenCalledWith(expect.stringContaining('Synthetic cancel'));
  vi.useFakeTimers();
  try{
    fireEvent.click(test);
    act(()=>vi.advanceTimersByTime(29999));
    expect(stub.start).toHaveBeenCalledOnce();
    expect(stub.stop).not.toHaveBeenCalled();
    act(()=>vi.advanceTimersByTime(1));
    expect(stub.stop).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText('Test scanner'));
    view.unmount();
    expect(stub.stop).toHaveBeenCalledTimes(2);
  }finally{vi.useRealTimers()}
});
