// Standalone must never use the Internet flag (navigator.onLine) to decide whether to talk to its own server (physical UAT 1.2.6-uat:
// Wi-Fi off => Dashboard, Inventory, Purchases, Khata ... showed nothing, imported items did not appear; Sale kept working).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = { offlineEdition: true };
vi.mock('./edition', () => ({ isOffline: () => env.offlineEdition }));

const { canReachServer, browserOnline } = await import('./connectivity');

function setOnLine(value: boolean) {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => value });
}

describe('canReachServer', () => {
  beforeEach(() => { env.offlineEdition = true; });
  afterEach(() => { Reflect.deleteProperty(window.navigator, 'onLine'); });

  it('Simple / Network: true whether or not the Internet is there (the server is local)', () => {
    env.offlineEdition = true;
    setOnLine(false);
    expect(canReachServer()).toBe(true);
    setOnLine(true);
    expect(canReachServer()).toBe(true);
  });

  it('Cloud: unchanged — follows the browser flag', () => {
    env.offlineEdition = false;
    setOnLine(false);
    expect(canReachServer()).toBe(false);
    setOnLine(true);
    expect(canReachServer()).toBe(true);
  });

  it('browserOnline is the raw flag (information only)', () => {
    setOnLine(false);
    expect(browserOnline()).toBe(false);
    setOnLine(true);
    expect(browserOnline()).toBe(true);
  });
});
