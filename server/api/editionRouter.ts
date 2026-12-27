import express from 'express';
import { EDITION, type Edition } from '../config/edition.js';
import policy from '../config/routes.js';

const positions: Record<Edition, number> = { simple: 0, network: 1, cloud: 2 };
export function admission(key: string, edition: Edition) {
  const row = (policy as Record<string, string>)[key];
  if (!row || !/^[PRX]{3}$/.test(row)) throw new Error('Unclassified API route ' + key);
  return row[positions[edition]];
}

// Filter exact declarations at registration time. Express handles parameters only
// after admission. No request URL rewriting or handler removal from private stacks.
export function editionRouter(prefix: string): express.Router {
  const router = express.Router();
  for (const method of ['get', 'put', 'post', 'delete', 'patch'] as const) {
    const register = router[method].bind(router);
    Object.defineProperty(router, method, {
      value: (path: string, ...handlers: express.RequestHandler[]) => {
        const key = method.toUpperCase() + ' /api/' + prefix + (path === '/' ? '' : path);
        if (admission(key, EDITION) !== 'X') register(path, ...handlers);
        return router;
      },
    });
  }
  return router;
}
