import {describe,expect,it,vi} from 'vitest'
import {DatabaseService} from './databaseService.js'

describe('DatabaseService shutdown',()=>{
  it('drains accepted work, keeps errors visible and rejects new writes before acquisition', async()=>{
    const db=new DatabaseService('postgresql://127.0.0.1:1/isolated_no_connection')
    const events:string[]=[]
    let finish!:()=>void
    let fail!:(e:Error)=>void
    const query=vi.spyOn(db,'query')
      .mockImplementationOnce(()=>new Promise<any[]>(resolve=>{finish=()=>resolve([])}))
      .mockImplementationOnce(()=>new Promise<any[]>((_,reject)=>{fail=reject}))
    const pool=db.getPool()!
    const original=pool.end.bind(pool)
    const end=vi.spyOn(pool,'end').mockImplementation(async()=>{events.push('end');await original()})
    const first=db.execute('one')
    const second=db.execute('two')
    const closed=db.close()
    expect(db.close()).toBe(closed)
    await expect(db.execute('late')).rejects.toThrow(/closing/)
    expect(query).toHaveBeenCalledTimes(2)
    finish()
    await first
    expect(events).toEqual([])
    fail(Error('synthetic refusal'))
    await expect(second).rejects.toThrow('synthetic refusal')
    await closed
    expect(end).toHaveBeenCalledTimes(1)
    expect(db.getPool()).toBeNull()
  })
})
