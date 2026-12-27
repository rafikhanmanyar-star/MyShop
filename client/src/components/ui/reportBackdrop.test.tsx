import React from 'react';
import { createPortal } from 'react-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import Modal from './Modal';

afterEach(cleanup);
function gesture(el:Element){
  const options={button:0,isPrimary:true,pointerType:'touch',clientX:10,clientY:10};
  fireEvent.pointerDown(el,options);
  fireEvent.pointerUp(el,options);
  fireEvent.click(el,options);
}
it('consumes the backdrop click, preserves controls and only closes the last viewer',()=>{
  const outer=vi.fn(), inner=vi.fn(), command=vi.fn();
  function Stack(){
    const [top,show]=React.useState(false);
    return <div onClick={command}>
      <Modal isOpen reportView title="Outer" onClose={outer}>
        <button onClick={()=>show(true)}>Next</button>
        {createPortal(<button>Picker</button>,document.body)}
        <Modal isOpen={top} reportView title="Inner" onClose={()=>{inner();show(false)}}>Row</Modal>
      </Modal>
    </div>
  }
  render(<Stack/>);
  gesture(screen.getByText('Picker'));
  expect(outer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Next'));
  command.mockClear();
  const lower=screen.getByRole('dialog',{name:'Outer'}).parentElement!;
  const upper=screen.getByRole('dialog',{name:'Inner'}).parentElement!;
  gesture(lower);
  expect(outer).not.toHaveBeenCalled();
  gesture(upper);
  expect(inner).toHaveBeenCalledTimes(1);
  expect(outer).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
  gesture(lower);
  expect(outer).toHaveBeenCalledTimes(1);
});
it('ignores a cancelled gesture and dragging text outside',()=>{
  const close=vi.fn();
  render(<Modal isOpen reportView title="Detail" onClose={close}><span>Sales</span></Modal>);
  const shield=screen.getByRole('dialog').parentElement!;
  fireEvent.pointerDown(screen.getByText('Sales'),{isPrimary:true,button:0});
  fireEvent.click(shield);
  fireEvent.pointerDown(shield,{isPrimary:true,button:0});
  fireEvent.pointerCancel(shield);
  fireEvent.click(shield);
  expect(close).not.toHaveBeenCalled();
});
