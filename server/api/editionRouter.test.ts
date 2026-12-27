import { describe, it, expect, vi, afterEach } from 'vitest';
import policy from '../config/routes.js';
import { admission } from './editionRouter.js';
import type { AddressInfo } from 'node:net';
vi.mock('../services/databaseService.js', () => ({
  getDatabaseService: () => ({ getType: () => 'postgres', healthCheck: async () => true,
    query: async () => { throw Error('blocked route touched database'); } }),
}));
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
describe('route inventory', () => {
  it('classifies each decision for all three editions and fails closed for unknown routes', () => {
    const dispatch = [
      'GET /api/store/:slug/customer/threads',
      'GET /api/store/:slug/customer/chat/:id',
      'POST /api/store/:slug/customer/chat/:id',
      'GET /api/store/:slug/rider/threads',
      'GET /api/store/:slug/rider/chat/:id',
      'POST /api/store/:slug/rider/chat/:id',
      'GET /api/store/:slug/customer/position/:id',
      'GET /api/store/:slug/customer/eta/:id',
      'GET /api/store/:slug/rider/route',
      'GET /api/store/:slug/dispatch','POST /api/store/:slug/dispatch/:id'];
    // UAT25 triage: 490 when written (6e49fe7f). Since then, each classified in config/routes.ts:
    // GET /api/store/:slug/orders/:id/invoice, POST /api/store/:slug/rider/position (Hybrid, XXR),
    // GET /api/shop/expenses/receipt-review (RRX), POST /api/shop/expenses/recurring/change (RRR),
    // POST /api/shop/inventory/count (RRX) = 495 at 9322d8e; UAT25 MD-03 adds
    // POST /api/shop/accounting/accounts/:id/expense-approval (RRR) = 496.
    expect(Object.keys(policy).filter(k=>!dispatch.includes(k))).toHaveLength(496);
    for(const route of dispatch)expect(policy[route as keyof typeof policy]).toBe('XXR');
    expect(() => admission('GET /api/shop/unknown','cloud')).toThrow();
    for (const [key, row] of Object.entries(policy)) {
      expect(['simple','network','cloud'].map(e=>admission(key,e as 'simple'|'network'|'cloud')).join('')).toBe(row);
      if (/\/lan\/|\/data\/|\/setup\/|debug-uploads|upload|clear-transactions|seed-coa|cash\/reconciliation|\/organizations?$/.test(key) && !key.includes('/reports/data/') && !key.endsWith('shop/organization'))
        expect(row[2],key).toBe('X');
    }
  });
  it.each(['simple','network','cloud'] as const)('omits forbidden handlers in %s',async edition=>{
    vi.stubEnv('MYSHOP_EDITION',edition);
    vi.resetModules();
    const {editionRouter} = await import('./editionRouter.js');
    for (const key of Object.keys(policy)) {
      const [method, path]=key.split(' ');
      const probe=editionRouter(path.slice(5));
      (probe as any)[method.toLowerCase()]('/',vi.fn());
      expect(probe.stack.length,key).toBe(admission(key,edition)==='X'?0:1);
    }
  });
  it('blocks private routes at the API host even in clients mode',async()=>{
    for(const [k,v] of Object.entries({
      MYSHOP_EDITION:'cloud',MYSHOP_API_HOST:'127.0.0.1.example.test',MYSHOP_CONTROL_HOST:'control.example.test',
      MYSHOP_API_MODE:'clients',CF_ACCESS_TEAM_DOMAIN:'example.cloudflareaccess.com',CF_ACCESS_AUD:'a'.repeat(64)
    }))vi.stubEnv(k,v);
    vi.resetModules();
    const {createApp}=await import('./app.js');
    const app=createApp();
    const server=app.listen(0,'127.0.0.1');
    await new Promise<void>(resolve=>server.once('listening',resolve));
    try {
      const {request}=await import('node:http');
      const call=(path:string,method:string)=>new Promise<number|undefined>((resolve,reject)=>{
        const req=request({hostname:'127.0.0.1',port:(server.address() as AddressInfo).port,path,method,
          headers:{host:'127.0.0.1.example.test'}},res=>{res.resume();resolve(res.statusCode)});
        req.on('error',reject);req.end();
      });
      expect(await call('/api/health','GET')).toBe(200);
      for (const [method,path] of [['GET','/api/auth/organizations'],['GET','/api/mobile/discover'],
        ['POST','/api/setup/initialize'],['POST','/api/platform/auth/login'],['GET','/uploads/exports/x.csv'],
        ['POST','/api/lan/pair-request'],['POST','/api/shop/data/backups/restore']])
        expect(await call(path,method),path).toBe(404);
      expect(await call('/api/auth/login','POST')).toBe(400);
    } finally {server.close()}
  },30000);
});
