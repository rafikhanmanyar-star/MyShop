/**
 * A request the service rejected is never shown as an empty list: the banner says what happened, and the Items screen tells "the request failed"
 * apart from "no items yet".
 */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ApiProblemBanner from './ApiProblemBanner';
import { API_PROBLEM_EVENT } from '../../services/contextEvents';

describe('ApiProblemBanner', () => {
  it('is silent until the service rejects a request for a context reason, then says so in words', () => {
    render(<ApiProblemBanner />);
    expect(screen.queryByTestId('api-problem-banner')).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent(API_PROBLEM_EVENT, { detail: { kind: 'invalid-branch', status: 403, code: 'INVALID_BRANCH', path: '/shop/products' } })); });
    const b = screen.getByTestId('api-problem-banner');
    expect(b).toHaveTextContent('MyShop could not load your shop data');
    expect(b).toHaveTextContent('Your data is safe');
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  });

  it('a different shop in the sign-in is a different message', () => {
    render(<ApiProblemBanner />);
    act(() => { window.dispatchEvent(new CustomEvent(API_PROBLEM_EVENT, { detail: { kind: 'wrong-shop', status: 403, code: 'TENANT_MISMATCH', path: '/shop/products' } })); });
    expect(screen.getByTestId('api-problem-banner')).toHaveTextContent('different shop');
  });
});

describe('the real apiClient raises the problem when the repair is not possible', () => {
  it('INVALID_BRANCH with no saved branch to drop (so nothing to repair) is announced, not swallowed', async () => {
    localStorage.setItem('auth_token', 'x.e30.y');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Branch not found or access denied', code: 'INVALID_BRANCH' }), { status: 403, headers: { 'content-type': 'application/json' } })));
    vi.resetModules();
    const { apiClient } = await import('../../services/apiClient');
    apiClient.setBranchId('branch-A');
    const seen: string[] = [];
    window.addEventListener(API_PROBLEM_EVENT, (e) => seen.push((e as CustomEvent).detail.kind));
    await expect(apiClient.get('/shop/products')).rejects.toMatchObject({ code: 'INVALID_BRANCH' });
    expect(seen).toEqual(['invalid-branch']); // after the one repair attempt failed too
    vi.unstubAllGlobals();
  });
});
