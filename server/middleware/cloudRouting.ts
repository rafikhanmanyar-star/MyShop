import type { RequestHandler } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';

type Settings = Record<string, string | undefined>;
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function hostname(value: string | undefined, key: string): string {
  const name = value?.trim().toLowerCase();
  if (!name || name.length > 253 || !name.includes('.') || !name.split('.').every(label => hostLabel.test(label))) {
    throw new Error('Provide a bare DNS hostname for ' + key);
  }
  return name;
}

// A separate opt-in for public traffic lets us test the tunnel with only /api/health.
const clientPath = /^\/(?:api\/(?:auth|shop|mobile|rider)(?:\/|$)|api\/app-version\/?$|uploads\/)/;
const controlPath = /^\/(?:platform-admin(?:\/(?:companies\.html|index\.html)?)?|api\/platform\/(?:auth\/(?:login|password)|tenants(?:\/[\w-]+)?)\/?)$/;

export function cloudRouting(env: Settings): RequestHandler | undefined {
  // PostgreSQL production must never fall back to the combined development router.
  const keys = ['MYSHOP_CONTROL_HOST', 'MYSHOP_API_HOST', 'CF_ACCESS_TEAM_DOMAIN', 'CF_ACCESS_AUD', 'MYSHOP_API_MODE'];
  if (env.NODE_ENV !== 'production' && keys.every(key => env[key] === undefined)) return undefined;
  const control = hostname(env.MYSHOP_CONTROL_HOST, 'MYSHOP_CONTROL_HOST');
  const api = hostname(env.MYSHOP_API_HOST, 'MYSHOP_API_HOST');
  if (api === control) throw new Error('Use different hostnames for control and API');
  const team = hostname(env.CF_ACCESS_TEAM_DOMAIN, 'CF_ACCESS_TEAM_DOMAIN');
  if (!/^[^.]+\.cloudflareaccess\.com$/.test(team)) throw new Error('Invalid Cloudflare Access team domain');
  const audience = env.CF_ACCESS_AUD?.trim();
  if (!audience || !/^[a-fA-F0-9]{64}$/.test(audience)) throw new Error('Invalid Cloudflare Access application AUD');
  const mode = env.MYSHOP_API_MODE ?? 'health';
  if (mode !== 'health' && mode !== 'clients') throw new Error('MYSHOP_API_MODE must be health or clients');
  const issuer = 'https://' + team;
  const jwks = createRemoteJWKSet(new URL(issuer + '/cdn-cgi/access/certs'), { timeoutDuration: 5000 });
  const origins = new Set((env.CORS_ORIGIN ?? '').split(',').map(s => s.trim()).filter(s => s && s !== '*'));

  return async (req, res, next) => {
    // The tunnel and reverse proxy preserve Host. Forwarding headers do not grant access.
    const host = (req.headers.host ?? '').toLowerCase().replace(/:(?:80|443)$/, '');
    const path = req.path;
    const read = req.method === 'GET' || req.method === 'HEAD';
    const origin = req.headers.origin;
    const deny = (code = 404) => { res.set('Cache-Control', 'no-store').status(code).end(); };

    if (host === control) {
      res.set('Cache-Control', 'no-store');
      if (!(read && path === '/') && !controlPath.test(path)) return deny();
      if (origin && origin !== 'https://' + control) return deny(403);
      const assertion = req.get('Cf-Access-Jwt-Assertion');
      if (!assertion) return deny(403);
      try {
        const { payload } = await jwtVerify(assertion, jwks, {
          algorithms: ['RS256'], issuer, audience, requiredClaims: ['exp', 'iat', 'sub'],
        });
        if (payload.type !== 'app' || typeof payload.email !== 'string' || !payload.email.trim()) return deny(403);
      } catch {
        // Never log the assertion. Missing signing keys and invalid tokens both deny access.
        return deny(403);
      }
      if (path === '/') { res.redirect(302, '/platform-admin/'); return; }
      // Existing platform authentication still runs on all management calls.
      return next();
    }

    // Internal probes may use a Docker alias, a loopback IP or an upstream name.
    if (read && path === '/api/health') {
      res.set('Cache-Control', 'no-store');
      return next();
    }
    if (host !== api || mode !== 'clients' || !clientPath.test(path)) return deny();
    if (origin && origin !== 'https://' + api && !origins.has(origin)) return deny(403);
    next();
  };
}
