import { IS_STANDALONE } from './edition';
const API_PORT = 3001;

export function getApiBaseUrl(): string {
  const env = import.meta.env.VITE_API_URL as string | undefined;

  if (typeof window !== 'undefined') {
    const { protocol, hostname } = window.location;
    const isElectron = protocol === 'file:' || !hostname;
    const isDevServer = import.meta.env.DEV && !isElectron;

    // In Vite dev server mode, use relative URL so requests go through the Vite proxy
    if (isDevServer) {
      return '/api';
    }

    // Simple / Network: the page is always served by the MyShop API it talks to (this PC, or the Main PC for a
    // counter), so use that same address — never a fixed port (WP-03: the API port can differ from 3001).
    if (IS_STANDALONE && (protocol === 'http:' || protocol === 'https:')) {
      return `${window.location.origin}/api`;
    }

    // Electron or production builds: use VITE_API_URL if available
    if (env) {
      return env.endsWith('/api') ? env : env.replace(/\/?$/, '') + '/api';
    }

    if (isElectron) {
      return `http://localhost:${API_PORT}/api`;
    }

    // Cloud production: If no env var, assume API is on the same domain or use window origin
    return `${protocol}//${hostname}${hostname === 'localhost' ? `:${API_PORT}` : ''}/api`;
  }

  if (env) {
    return env.endsWith('/api') ? env : env.replace(/\/?$/, '') + '/api';
  }

  return `http://localhost:${API_PORT}/api`;
}

export function getBaseUrl(): string {
  const url = getApiBaseUrl();
  return url.replace(/\/api$/, '');
}

/** This PC or the shop LAN (Simple: 127.0.0.1 / localhost; Network: the Main PC on a private address). */
function isLocalOrLanHost(host: string): boolean {
  if (typeof window !== 'undefined' && host === window.location.hostname) return true;
  return host === 'localhost' || /^127\./.test(host) || host === '[::1]' || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /\.local$/i.test(host);
}

export function getFullImageUrl(path: string | undefined): string | undefined {
  if (!path) return undefined;
  if (path.startsWith('data:') || path.startsWith('blob:')) return path;
  if (/^https?:\/\//i.test(path)) {
    // Simple / Network (audit E12): pictures come from this PC or the LAN only. A picture saved with a remote address
    // (e.g. imported from the cloud) is served from the local /uploads if it is one; anything else is not loaded.
    if (IS_STANDALONE) {
      try {
        const u = new URL(path);
        if (isLocalOrLanHost(u.hostname)) return path;
        if (u.pathname.startsWith('/uploads/')) return getFullImageUrl(u.pathname);
        return undefined;
      } catch {
        return undefined;
      }
    }
    return path;
  }

  const base = getBaseUrl();
  // Ensure we don't end up with "//uploads" if base is empty or just "/"
  const cleanBase = base === '/' ? '' : base;
  const cleanPath = path.startsWith('/') ? path : `/${path}`;

  return `${cleanBase}${cleanPath}`;
}
