import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';

const api = vi.hoisted(() => ({
  getLock: vi.fn(),
  lock: vi.fn(),
  releaseOnUnload: vi.fn(),
}));
vi.mock('./settingsApi', () => ({ settingsApi: api }));
vi.mock('./sections/dataTransfer', () => ({ exportKind: vi.fn(async () => {}), importKind: vi.fn() }));

import DataSection from './sections/DataSection';
import { LOCK_IDLE_MS, useSectionLock } from './useSectionLock';

const props = (role: string) => ({ edition: 'cloud' as const, role, canEdit: role === 'admin', label: 'Data', userName: 'u' });

describe('Data section: export for the accountant, import owner-only (decision Q1)', () => {
  it('accountant sees the Excel exports only', () => {
    render(<DataSection {...props('accountant')} />);
    expect(screen.getByRole('button', { name: 'Excel — items' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Excel — bill payments' })).toBeEnabled();
    expect(screen.queryByText('Import')).toBeNull();
    expect(screen.queryByText('Download the template')).toBeNull();
    expect(screen.queryByText('Clear all transactions')).toBeNull();
    expect(screen.getByText(/Importing data is done by the owner/)).toBeInTheDocument();
  });
  it('owner sees import and export; Clear all stays unavailable', () => {
    render(<DataSection {...props('admin')} />);
    expect(screen.getByText('Import')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Excel — items' })).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Clear…' })).toBeDisabled();
    expect(document.body.textContent).not.toMatch(/WP-[0-9]/);
  });
});

describe('operator wording: no work-package numbers in Settings UI text', () => {
  it('section sources only mention WP numbers in comments or data-owner/owner attributes', () => {
    const dir = path.resolve(__dirname);
    const files = [
      ...fs.readdirSync(dir).filter((f) => f.endsWith('.tsx') && !f.includes('.test.')).map((f) => path.join(dir, f)),
      ...fs.readdirSync(path.join(dir, 'sections')).filter((f) => f.endsWith('.tsx')).map((f) => path.join(dir, 'sections', f)),
    ];
    for (const f of files) {
      const code = fs
        .readFileSync(f, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
        .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
        .replace(/(data-)?owner=(\{[^}]*\}|"[^"]*")/g, '');
      expect(code, path.basename(f)).not.toMatch(/WP-[0-9]/);
    }
  });
});

describe('section lock recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    api.getLock.mockResolvedValue({ locked: false });
    api.lock.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  const soon = () => new Date(Date.now() + 90_000).toISOString();
  const flush = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it('a reader never takes a lock (cashier viewing Settings cannot block the owner)', async () => {
    const { result } = renderHook(() => useSectionLock('printers', false, 'cashier'));
    await flush();
    expect(await result.current.acquire()).toBe(false);
    await flush(120_000);
    expect(api.lock).not.toHaveBeenCalled();
    expect(api.getLock).not.toHaveBeenCalled();
  });

  it('a lapsed lock (expired while the connection was down) is taken again when free', async () => {
    api.lock.mockImplementation(async (_s: string, action: string) => {
      if (action === 'heartbeat') throw { status: 409 };
      return { acquired: true, expiresAt: soon() };
    });
    const { result } = renderHook(() => useSectionLock('profile', true, 'owner'));
    await flush();
    await act(async () => void (await result.current.acquire()));
    expect(result.current.status).toBe('held');
    await flush(26_000);
    expect(api.lock).toHaveBeenCalledWith('profile', 'heartbeat');
    expect(api.lock.mock.calls.filter((c) => c[1] === 'acquire')).toHaveLength(2);
    expect(result.current.status).toBe('held');
  });

  it('someone else took the lapsed lock: this tab is paused, not overwritten', async () => {
    const holder = { userId: 'u2', userName: 'Sana', acquiredAt: new Date().toISOString(), expiresAt: soon() };
    let first = true;
    api.lock.mockImplementation(async (_s: string, action: string) => {
      if (action === 'heartbeat') throw { status: 409 };
      if (action === 'acquire' && !first) throw { status: 409, lockedBy: holder };
      first = false;
      return { acquired: true, expiresAt: soon() };
    });
    const { result } = renderHook(() => useSectionLock('pos', true, 'owner'));
    await flush();
    await act(async () => void (await result.current.acquire()));
    await flush(26_000);
    expect(result.current.status).toBe('blocked');
    expect(result.current.holder?.userName).toBe('Sana');
  });

  it('an unreachable server shows offline and recovers when the heartbeat gets through', async () => {
    let down = false;
    api.lock.mockImplementation(async (_s: string, action: string) => {
      if (action === 'heartbeat' && down) throw { status: 0, connectivity: true };
      return { acquired: true, ok: true, expiresAt: soon() };
    });
    const { result } = renderHook(() => useSectionLock('users', true, 'owner'));
    await flush();
    await act(async () => void (await result.current.acquire()));
    down = true;
    await flush(26_000);
    expect(result.current.status).toBe('offline');
    down = false;
    await flush(26_000);
    expect(result.current.status).toBe('held');
  });

  it('an idle editor gives the section back (an abandoned tab cannot block the owner)', async () => {
    api.lock.mockResolvedValue({ acquired: true, ok: true, expiresAt: soon() });
    const { result } = renderHook(() => useSectionLock('profile', true, 'owner'));
    await flush();
    await act(async () => void (await result.current.acquire()));
    await flush(LOCK_IDLE_MS + 30_000);
    expect(api.lock).toHaveBeenCalledWith('profile', 'release');
    expect(result.current.status).toBe('idle');
    // Coming back: the next edit or save takes it again.
    await act(async () => void (await result.current.acquire()));
    expect(result.current.status).toBe('held');
  });

  it('heartbeats faster than the server lock lifetime', async () => {
    api.lock.mockImplementation(async () => ({ acquired: true, ok: true, expiresAt: new Date(Date.now() + 9_000).toISOString() }));
    const { result } = renderHook(() => useSectionLock('pos', true, 'owner'));
    await flush();
    await act(async () => void (await result.current.acquire()));
    await flush(3_100);
    expect(api.lock.mock.calls.filter((c) => c[1] === 'heartbeat').length).toBeGreaterThanOrEqual(1);
  });
});
