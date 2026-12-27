import { createServer,request } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import {check,scope,type Scope} from './store.js';
import type {Registry} from './registry.js';

export type Keys={key:Buffer;cert:Buffer;ca:Buffer};
export const fingerprint=(k:Keys)=>new X509Certificate(k.cert).fingerprint256;
const path='/bridge/v1';
const limit=256*1024;

// Explicitly constructed only by the hosted bridge service. Never mounted on POS or control routes.
export function gateway(keys:Keys,registry:Registry,exchange?:Parameters<Registry['request']>[4]){
  const server=createServer({...keys,requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.3'},async(req,res)=>{
    res.setHeader('cache-control','no-store');
    res.setHeader('content-type','application/json');
    try{
      const peer=req.socket as TLSSocket;
      check(req.url===path&&req.method==='POST'&&peer.authorized,'transport');
      const fp=peer.getPeerCertificate().fingerprint256;
      const chunks:Buffer[]=[];
      let length=0;
      for await(const chunk of req){length+=chunk.length;check(length<=limit,'size');chunks.push(chunk)}
      const msg=JSON.parse(Buffer.concat(chunks).toString());
      const value=await registry.request(scope(msg.scope),fp,msg.op,msg.data,exchange);
      res.end(JSON.stringify(value));
    }catch(error){
      // Only Registry can raise this after validating both the certificate and binding.
      res.writeHead(error instanceof Error&&error.message==='revoked'?410:403).end('{"denied":true}');
    }
  });
  server.requestTimeout=15000;
  return server;
}
export class Remote {
  readonly fingerprint:string;
  readonly binding:Scope;
  private readonly url:URL;
  constructor(origin:string,s:Scope,private keys:Keys){
    const url=new URL(origin);
    check(url.protocol==='https:'&&!url.username&&!url.password&&url.pathname==='/'&&!url.search&&!url.hash,'HTTPS origin required');
    this.url=new URL(path,url);
    this.binding=Object.freeze(scope(s));
    this.fingerprint=fingerprint(keys);
  }
  send(op:string,data:unknown,signal?:AbortSignal):Promise<any>{
    const payload=JSON.stringify({scope:this.binding,op,data});
    check(Buffer.byteLength(payload)<=limit,'request size');
    return new Promise((resolve,reject)=>{
      const req=request(this.url,{...this.keys,signal,agent:false,method:'POST',rejectUnauthorized:true,
        minVersion:'TLSv1.3',headers:{'Content-Type':'application/json'}},res=>{
        const chunks:Buffer[]=[];
        let n=0;
        res.on('error',reject);
        res.on('data',(b:Buffer)=>{n+=b.length;if(n>limit)res.destroy(Error('response size'));else chunks.push(b)});
        res.on('end',()=>{
          try {check(res.statusCode!==410,'bridge denied: revoked');check(res.statusCode===200,'bridge denied');resolve(JSON.parse(Buffer.concat(chunks).toString()))}
          catch(e){reject(e)}
        });
      });
      req.on('error',reject);
      req.setTimeout(10000,()=>req.destroy(Error('timeout')));
      req.end(payload);
    });
  }
}
