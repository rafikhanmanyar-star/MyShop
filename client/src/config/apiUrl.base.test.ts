/**
 * WP-03: Simple / Network pages are served by the MyShop API they talk to, so the API address is the page's own
 * origin (the API port can differ from 3001; a counter loads the UI from the Main PC). Cloud unchanged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ed = vi.hoisted(() => ({ standalone: true }));
vi.mock('./edition', () => ({ get IS_STANDALONE() { return ed.standalone; } }));

import { getApiBaseUrl } from './apiUrl';

const setLocation = (href: string) => {
  const u = new URL(href);
  vi.stubGlobal('window', { location: { protocol: u.protocol, hostname: u.hostname, origin: u.origin } });
};

describe('getApiBaseUrl by edition', () => {
  beforeEach(() => { vi.stubEnv('DEV', false); vi.stubEnv('VITE_API_URL', ''); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('offline: same origin as the page (this PC on another port, or the Main PC)', () => {
    ed.standalone = true;
    setLocation('http://localhost:3031/pos');
    expect(getApiBaseUrl()).toBe('http://localhost:3031/api');
    setLocation('http://192.168.1.20:3001/');
    expect(getApiBaseUrl()).toBe('http://192.168.1.20:3001/api');
  });

  it('cloud on localhost keeps the fixed API port', () => {
    ed.standalone = false;
    setLocation('http://localhost:3031/');
    expect(getApiBaseUrl()).toBe('http://localhost:3001/api');
  });
});
