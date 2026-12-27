import {afterEach, beforeEach, expect, it, vi} from 'vitest'
import {dueForScheduledBackup,startBackupScheduler} from './scheduler.js'

const {create,history}=vi.hoisted(()=>({create:vi.fn(),history:vi.fn()}))
vi.mock('../backupService.js',()=>({getBackupService:()=>({
 getSettings:async()=>({dailyTime:'23:30'}),listBackups:history,createBackup:create
}),restoreIncomplete:()=>null})) // uat.29 H-6: the scheduler checks the restore lock first
let stop=()=>{}
const at=(hour:number,minute:number)=>new Date(2026,11,19,hour,minute)
const entry=(ago:number,verified=true,kind='auto')=>({kind,verified,createdAt:new Date(Date.now()-ago).toISOString()})
beforeEach(()=>{
 vi.useFakeTimers()
 vi.setSystemTime(at(11,0))
 history.mockResolvedValue([])
 create.mockImplementation(async()=>{
    history.mockResolvedValue([entry(0)])
    return {filename:'lab',sizeInBytes:1024}
 })
})
afterEach(()=>{stop();vi.useRealTimers();vi.resetAllMocks()})
it('machine-local daily boundary, once after a verified auto and again tomorrow',()=>{
 const due=(d:Date,last:Date|null=null)=>dueForScheduledBackup(d,'23:30',last)
 expect(due(at(23,29))).toBe(false)
 expect(due(at(23,30))).toBe(true)
 expect(due(at(23,31),at(23,30))).toBe(false)
 expect(due(new Date(2026,11,20,23,30),at(23,30))).toBe(true)
})
it('failed verification does not satisfy schedule, a failed attempt retries without duplication',async()=>{
 vi.setSystemTime(at(23,29))
 history.mockResolvedValue([entry(0,false),entry(0,true,'manual')])
 create.mockRejectedValueOnce(Error('synthetic unavailable'))
 const log=vi.fn()
 stop=startBackupScheduler(log)
 await vi.advanceTimersByTimeAsync(60000)
 expect(log).toHaveBeenCalledWith(expect.stringContaining('failed'))
 await vi.advanceTimersByTimeAsync(120000)
 expect(create.mock.calls).toEqual([['auto'],['auto']])
 expect(log).toHaveBeenCalledWith(expect.stringContaining('lab'))
})
it('catches up after five minutes only when older than 26 hours, never overlaps',async()=>{
 history.mockResolvedValue([entry(0,false),entry(26*3600000-300000)])
 let release!:()=>void
 create.mockImplementationOnce(()=>new Promise(resolve=>{release=()=>resolve({filename:'fixture',sizeInBytes:10})}))
 stop=startBackupScheduler(()=>{})
 await vi.advanceTimersByTimeAsync(300000)
 expect(create).not.toHaveBeenCalled()
 await vi.advanceTimersByTimeAsync(180000)
 expect(create.mock.calls).toEqual([['auto']])
 stop()
 release()
 await vi.advanceTimersByTimeAsync(60000)
 expect(create).toHaveBeenCalledTimes(1)
})
it('no verified backup catches up on fifth tick and stops after verified copy',async()=>{
 stop=startBackupScheduler(()=>{})
 await vi.advanceTimersByTimeAsync(299999)
 expect(create).not.toHaveBeenCalled()
 await vi.advanceTimersByTimeAsync(1)
 expect(create).toHaveBeenCalledTimes(1)
 await vi.advanceTimersByTimeAsync(60000)
 expect(create).toHaveBeenCalledTimes(1)
})
