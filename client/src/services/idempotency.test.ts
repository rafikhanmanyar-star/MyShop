/**
 * The key of a money-creating save (Simple / Network): the SAME key across a lost answer, a repeated click and a page
 * reload or recovered browser (local storage); a NEW key for a genuinely new save (after the first was confirmed or
 * definitely refused, or with different details). Cloud sends no key.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ed = vi.hoisted(() => ({ standalone: true }));
const api = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('../config/edition', () => ({ get IS_STANDALONE() { return ed.standalone; }, get EDITION() { return ed.standalone ? 'simple' : 'cloud'; }, hasFeature: () => false }));
vi.mock('./apiClient', () => ({ apiClient: { post: api.post } }));

const keyOf = (call: any[]) => call[2]?.headers?.['Idempotency-Key'];
const lost = { error: 'Gateway timeout', status: 504, connectivity: true };
const EXP = { expenseDate: '2026-09-28', accountId: 'a1', amount: 25, paymentAccountId: 'cash', description: 'E-check' };

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); api.post.mockReset(); ed.standalone = true; vi.resetModules(); });

describe('idempotency key of a save', () => {
  it('same key after a lost answer; the retry gets the original answer and the key is then released', async () => {
    const { idempotentPost } = await import('./idempotency');
    api.post.mockRejectedValueOnce(lost).mockResolvedValueOnce({ id: 'e1' }).mockResolvedValueOnce({ id: 'e2' });
    await expect(idempotentPost('expense.create', '/shop/expenses', EXP)).rejects.toMatchObject({ unconfirmed: true });
    await idempotentPost('expense.create', '/shop/expenses', EXP);
    await idempotentPost('expense.create', '/shop/expenses', EXP); // a genuinely new, identical expense
    const [k1, k2, k3] = api.post.mock.calls.map(keyOf);
    expect(k1).toMatch(/^expense\.create:/);
    expect(k2).toBe(k1);
    expect(k3).not.toBe(k1);
  });

  it('a repeated click (two sends at once) carries one key', async () => {
    const { idempotentPost } = await import('./idempotency');
    api.post.mockResolvedValue({ id: 'e1' });
    await Promise.all([idempotentPost('expense.create', '/shop/expenses', EXP), idempotentPost('expense.create', '/shop/expenses', EXP)]);
    const [k1, k2] = api.post.mock.calls.map(keyOf);
    expect(k2).toBe(k1);
  });

  it('page reload / recovered browser: the unsettled save keeps its key (local storage), a fresh page does not invent a new one', async () => {
    let mod = await import('./idempotency');
    api.post.mockRejectedValueOnce(lost);
    await mod.idempotentPost('expense.create', '/shop/expenses', EXP).catch(() => null);
    const before = keyOf(api.post.mock.calls[0]);
    sessionStorage.clear(); // a closed tab / browser crash loses session storage
    vi.resetModules();
    mod = await import('./idempotency'); // the page is loaded again
    api.post.mockResolvedValueOnce({ id: 'e1' });
    await mod.idempotentPost('expense.create', '/shop/expenses', { ...EXP }); // the owner enters the same expense again
    expect(keyOf(api.post.mock.calls[1])).toBe(before);
  });

  it('different details → a different key; a definite refusal releases the key (nothing was recorded)', async () => {
    const { idempotentPost } = await import('./idempotency');
    api.post.mockRejectedValueOnce({ error: 'Amount must be positive', status: 400 }).mockResolvedValue({ id: 'x' });
    await idempotentPost('expense.create', '/shop/expenses', { ...EXP, amount: -1 }).catch(() => null);
    await idempotentPost('expense.create', '/shop/expenses', { ...EXP, amount: -1 });
    await idempotentPost('expense.create', '/shop/expenses', { ...EXP, amount: 26 });
    const [k1, k2, k3] = api.post.mock.calls.map(keyOf);
    expect(k2).not.toBe(k1);
    expect(k3).not.toBe(k2);
  });

  it('keys older than 7 days are dropped', async () => {
    const { idempotencyKeyFor } = await import('./idempotency');
    const k = idempotencyKeyFor('expense.create', EXP);
    const m = JSON.parse(localStorage.getItem('myshop:idempotency:v2')!);
    for (const v of Object.values<any>(m)) v.at = Date.now() - 8 * 24 * 3600 * 1000;
    localStorage.setItem('myshop:idempotency:v2', JSON.stringify(m));
    expect(idempotencyKeyFor('expense.create', EXP)).not.toBe(k);
  });

  it('cloud sends no key (unchanged)', async () => {
    ed.standalone = false;
    const { idempotentPost } = await import('./idempotency');
    api.post.mockResolvedValue({ id: 'c' });
    await idempotentPost('expense.create', '/shop/expenses', EXP);
    expect(api.post).toHaveBeenCalledWith('/shop/expenses', EXP);
  });
});
