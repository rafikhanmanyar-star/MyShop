import React from 'react'
import {afterEach,expect,it,vi} from 'vitest'
import {render,screen,fireEvent,cleanup} from '@testing-library/react'
import {MediaUploader} from './MediaUploader'
afterEach(cleanup)
it('R2-235 a single primary image per edit, rejects multi-file drops without replacing the current image',()=>{
 const accept=vi.fn()
 const {container}=render(<MediaUploader imagePreview="old.png" onImageSelect={accept}/>)
 const file=container.querySelector('input[type=file]') as HTMLInputElement
 expect(file.multiple).toBe(false)
 const one=new File(['a'],'test.png',{type:'image/png'})
 const two=new File(['b'],'test2.png',{type:'image/png'})
 const drop=(files:File[])=>fireEvent.drop(file.parentElement!,{dataTransfer:{files}})
 drop([one,two])
 expect(screen.getByRole('alert')).toHaveTextContent(/one image/i)
 expect(accept).not.toHaveBeenCalled()
 expect(container.querySelector('img')).toHaveAttribute('src','old.png')
 drop([new File(['x'],'test.pdf',{type:'application/pdf'})])
 expect(accept).not.toHaveBeenCalled()
 drop([one])
 expect(accept).toHaveBeenCalledTimes(1)
 expect(accept).toHaveBeenCalledWith(one)
 expect(screen.queryByRole('alert')).toBeNull()
})
