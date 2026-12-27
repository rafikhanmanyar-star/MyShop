import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = { offlineEdition: true };
vi.mock('../config/edition', () => ({ isOffline: () => env.offlineEdition }));

const { useOnline } = await import('./useOnline');

function setOnLine(value: boolean) {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => value });
}

describe('useOnline', () => {
  afterEach(() => { Reflect.deleteProperty(window.navigator, 'onLine'); });

  it('Simple / Network: stays true when Wi-Fi goes away (and when the page starts with it off)', () => {
    env.offlineEdition = true;
    setOnLine(false);
    const { result } = renderHook(() => useOnline());
    expect(result.current).toBe(true);
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(result.current).toBe(true);
    act(() => { setOnLine(true); window.dispatchEvent(new Event('online')); });
    expect(result.current).toBe(true);
  });

  describe('Cloud (unchanged)', () => {
    beforeEach(() => { env.offlineEdition = false; });

    it('follows the browser: false on "offline", true again on "online"', () => {
      setOnLine(true);
      const { result } = renderHook(() => useOnline());
      expect(result.current).toBe(true);
      act(() => { setOnLine(false); window.dispatchEvent(new Event('offline')); });
      expect(result.current).toBe(false);
      act(() => { setOnLine(true); window.dispatchEvent(new Event('online')); });
      expect(result.current).toBe(true);
    });

    it('starts false when the browser is already offline', () => {
      setOnLine(false);
      const { result } = renderHook(() => useOnline());
      expect(result.current).toBe(false);
    });
  });
});
