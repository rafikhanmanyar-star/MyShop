/**
 * Expiry tab: the Expired / 7 / 30-day rules, counts on the chips, and "Correct expiry" sending the new date to the
 * batch endpoint (no stock change).
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ getInventoryExpirySummary: vi.fn(), updateInventoryBatchExpiry: vi.fn() }));
vi.mock('../../../services/shopApi', () => ({ shopApi: api }));
vi.mock('../../../context/InventoryContext', () => ({ useInventory: () => ({ refreshItems: vi.fn(async () => undefined) }) }));
vi.mock('../../../utils/appToast', () => ({ showAppToast: vi.fn() }));

import ExpiryTab, { daysLeft, matchesExpiryFilter } from './ExpiryTab';

const iso = (days: number) => {
    const d = new Date();
    d.setDate(d.getDate() + days);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

describe('expiry rules', () => {
    it('counts whole days and places batches in the right window', () => {
        expect(daysLeft(iso(0))).toBe(0);
        expect(daysLeft(iso(-3))).toBe(-3);
        expect(daysLeft(null)).toBeNull();
        const r = (d: number) => ({ id: String(d), expiry_date: iso(d) });
        expect(matchesExpiryFilter(r(-1), 'expired')).toBe(true);
        expect(matchesExpiryFilter(r(7), 'd7')).toBe(true);
        expect(matchesExpiryFilter(r(8), 'd7')).toBe(false);
        expect(matchesExpiryFilter(r(30), 'd30')).toBe(true);
        expect(matchesExpiryFilter(r(-1), 'd30')).toBe(false);
        expect(matchesExpiryFilter({ id: 'n' }, 'all')).toBe(true);
    });
});

describe('ExpiryTab', () => {
    it('lists batches with counts and corrects a batch expiry date', async () => {
        api.getInventoryExpirySummary.mockResolvedValue({
            rows: [
                { id: 'b1', product_name: 'Nestle Milkpak 1L', sku: 'MLK1L', batch_no: 'B-01', warehouse_name: 'Main', expiry_date: iso(-2), quantity_remaining: 4 },
                { id: 'b2', product_name: 'Tapal Danedar', sku: 'TAP190', batch_no: 'B-02', warehouse_name: 'Main', expiry_date: iso(5), quantity_remaining: 10 },
                { id: 'b3', product_name: 'Coca-Cola', sku: 'CC15', batch_no: 'B-03', warehouse_name: 'Main', expiry_date: iso(90), quantity_remaining: 25 },
            ],
        });
        api.updateInventoryBatchExpiry.mockResolvedValue({ id: 'b2', expiry_date: iso(40) });
        render(<ExpiryTab />);
        expect(await screen.findByText('Tapal Danedar')).toBeTruthy();
        expect(screen.getByText('Expired · 1')).toBeTruthy();
        expect(screen.getByText('Within 7 days · 1')).toBeTruthy();
        expect(screen.getByText('All batches · 3')).toBeTruthy();
        // Default "Within 30 days" leaves out the expired batch and the one 90 days away.
        expect(screen.queryByText('Nestle Milkpak 1L')).toBeNull();
        expect(screen.queryByText('Coca-Cola')).toBeNull();
        await userEvent.click(screen.getByText('Correct expiry'));
        const input = screen.getByLabelText('Expiry date') as HTMLInputElement;
        await userEvent.clear(input);
        await userEvent.type(input, iso(40));
        await userEvent.click(screen.getByText('Save'));
        await waitFor(() => expect(api.updateInventoryBatchExpiry).toHaveBeenCalledWith('b2', { expiryDate: iso(40) }));
        expect(api.getInventoryExpirySummary).toHaveBeenCalledTimes(2);
    });
});
