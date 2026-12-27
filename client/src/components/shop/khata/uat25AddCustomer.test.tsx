import React from 'react';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// UAT25 MD-05 (likely duplicates warned before saving, never merged) and MD-06 (unsaved data needs Discard).
const api = vi.hoisted(() => ({ getCustomers: vi.fn(), createCustomer: vi.fn() }));
const conf = vi.hoisted(() => ({ answer: false, calls: 0 }));
vi.mock('../../../services/shopApi', () => ({ khataApi: api }));
vi.mock('../../ui/ConfirmDialog', () => ({ useConfirm: () => async () => { conf.calls++; return conf.answer; } }));
import AddCustomerDialog from './AddCustomerDialog';
import { returnQuantityProblem } from '../../../../../server/shared/unitDivisibility';

afterEach(() => { cleanup(); vi.clearAllMocks(); conf.calls = 0; });

describe('UAT25 new customer', () => {
  it('warns about a customer with the same mobile, then saves a separate customer on the second press', async () => {
    api.getCustomers.mockResolvedValue([{ id: 'c1', name: 'Ali Raza', contact_no: '923001112223' }]);
    api.createCustomer.mockResolvedValue({ id: 'new' });
    const onCreated = vi.fn();
    render(<AddCustomerDialog open onClose={vi.fn()} onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText(/Name/i), { target: { value: 'Ali R.' } });
    fireEvent.change(screen.getByLabelText(/Mobile/i), { target: { value: '0300 1112223' } });
    fireEvent.click(screen.getByRole('button', { name: /Add customer/i }));
    expect(await screen.findByTestId('customer-duplicate')).toHaveTextContent('Ali Raza (923001112223)');
    expect(api.createCustomer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Add customer/i }));
    await waitFor(() => expect(api.createCustomer).toHaveBeenCalledTimes(1));
    expect(onCreated).toHaveBeenCalledWith('new');
  });

  it('Cancel with typed data asks first and Keep editing keeps the fields; untouched Cancel closes at once', async () => {
    const onClose = vi.fn();
    const { unmount } = render(<AddCustomerDialog open onClose={onClose} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(conf.calls).toBe(0);
    unmount();
    onClose.mockClear();
    render(<AddCustomerDialog open onClose={onClose} onCreated={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/Name/i), { target: { value: 'Bina' } });
    conf.answer = false;
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(conf.calls).toBe(1));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/Name/i)).toHaveValue('Bina');
    conf.answer = true;
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe('UAT25 MD-09 return quantities', () => {
  it('whole units refuse fractions; weighed units and fractional sales allow them; negatives refused', () => {
    expect(returnQuantityProblem(0.5, { unit: 'pcs', soldQty: 2, productName: 'Soap' })).toMatch(/whole number/);
    expect(returnQuantityProblem(1, { unit: 'pcs', soldQty: 2 })).toBeNull();
    expect(returnQuantityProblem(0.5, { unit: 'kg', soldQty: 2 })).toBeNull();
    expect(returnQuantityProblem(0.25, { unit: 'pcs', soldQty: 1.5 })).toBeNull();
    expect(returnQuantityProblem(-1, { unit: 'kg', soldQty: 2 })).toMatch(/negative/);
  });
});
