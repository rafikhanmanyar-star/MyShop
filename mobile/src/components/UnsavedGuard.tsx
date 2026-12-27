import { useEffect, useRef } from 'react'
import { useBlocker } from 'react-router-dom'

// A committed save or an explicit discard can leave before the next render.
// Other route changes and browser-level exits must protect the same form.
export function useFormExit(dirty:boolean, busy:boolean, message:string) {
    const committed=useRef(false)
    const blocker=useBlocker(({currentLocation,nextLocation})=>
        !committed.current && (busy||dirty) && (currentLocation.pathname!==nextLocation.pathname
            || currentLocation.search!==nextLocation.search))
    useEffect(()=>{
        if(blocker.state!=='blocked')return
        if(committed.current || (!busy && window.confirm(message))) blocker.proceed()
        else blocker.reset()
    },[blocker,busy,message])
    useEffect(()=>{
        if(!dirty&&!busy)return
        const warn=(e:BeforeUnloadEvent)=>{
            if(committed.current)return
            e.preventDefault()
            e.returnValue=true
        }
        window.addEventListener('beforeunload',warn)
        return ()=>window.removeEventListener('beforeunload',warn)
    },[dirty,busy])
    return () => { committed.current=true }
}

export default function UnsavedGuard({busy,dirty}:{busy:boolean;dirty:boolean}) {
    useFormExit(dirty,busy,'Discard unsaved changes and leave?')
    return dirty ? <p role="status">Unsaved changes</p> : null
}
