/** A signed-in start checks the saved business context against the shop before the screens rely on it (services/businessContext.ts). */
import React from 'react';
import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const reconcile = vi.hoisted(() => vi.fn(async () => ({ epochChanged: false, branchCleared: false, terminalCleared: false })));
vi.mock('../services/businessContext', () => ({ reconcileBusinessContext: reconcile }));

const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '');
const jwt = `${b64({ alg: 'none' })}.${b64({ userId: 'u1', username: 'owner', role: 'admin', tenantId: 't1', exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;

beforeEach(() => {
  reconcile.mockClear();
  localStorage.clear();
  vi.resetModules();
});

describe('AuthProvider', () => {
  it('reconciles the saved branch / terminal / offline copies once the session is signed in', async () => {
    localStorage.setItem('auth_token', jwt);
    localStorage.setItem('tenant_id', 't1');
    const { AuthProvider, useAuth } = await import('./AuthContext');
    const Probe = () => <span>{String(useAuth().isAuthenticated)}</span>;
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));
  });

  it('does nothing while nobody is signed in', async () => {
    const { AuthProvider } = await import('./AuthContext');
    render(<AuthProvider><span /></AuthProvider>);
    await new Promise((r) => setTimeout(r, 50));
    expect(reconcile).not.toHaveBeenCalled();
  });
});
