import React, { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import CommandPalette from './CommandPalette';
import { useGlobalShortcuts } from './useGlobalShortcuts';
import type { PaletteCommand } from './commands';
import Modal from '../ui/Modal';
import { ConfirmProvider, useConfirm } from '../ui/ConfirmDialog';
import DataTable from '../ui/DataTable';
import SegmentedTabs from '../ui/SegmentedTabs';

const COMMANDS: PaletteCommand[] = [
  { id: 'act:add-expense', group: 'Actions', label: 'Add expense', path: '/expenses', action: 'new' },
  { id: 'nav:khata', group: 'Go to', label: 'Khata', path: '/khata' },
  { id: 'nav:expenses', group: 'Go to', label: 'Expenses', path: '/expenses' },
];

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname + l.search}</output>;
}

function PaletteHarness({ onClose = () => undefined }: { onClose?: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <MemoryRouter initialEntries={['/']}>
      <button type="button">opener</button>
      <CommandPalette
        open={open}
        onClose={() => {
          setOpen(false);
          onClose();
        }}
        commands={COMMANDS}
        userId="u"
      />
      <Routes>
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>
  );
}

describe('CommandPalette', () => {
  it('focuses the search box, filters, and runs the highlighted command with Enter', async () => {
    const user = userEvent.setup();
    render(<PaletteHarness />);
    const input = await screen.findByRole('combobox', { name: 'Search pages and actions' });
    await waitFor(() => expect(input).toHaveFocus());
    await user.type(input, 'khat');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Khata']);
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('where')).toHaveTextContent('/khata');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('arrow keys move the selection and actions navigate with ?action=', async () => {
    const user = userEvent.setup();
    render(<PaletteHarness />);
    const input = await screen.findByRole('combobox');
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowDown}{ArrowUp}');
    expect(input).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[0].id);
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('where')).toHaveTextContent('/expenses?action=new');
  });

  it('Esc closes', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<PaletteHarness onClose={onClose} />);
    await screen.findByRole('combobox');
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });
});

function ShortcutsHarness({ blocked = false, onPalette, onShortcuts }: { blocked?: boolean; onPalette: () => void; onShortcuts: () => void }) {
  useGlobalShortcuts({ enabled: true, isBlocked: () => blocked, isPos: false, onPalette, onShortcuts });
  return <input aria-label="field" />;
}

describe('global shortcuts', () => {
  it('Ctrl+K opens the palette even while typing; ? only outside inputs', () => {
    const onPalette = vi.fn();
    const onShortcuts = vi.fn();
    render(<ShortcutsHarness onPalette={onPalette} onShortcuts={onShortcuts} />);
    const field = screen.getByLabelText('field');
    fireEvent.keyDown(field, { key: 'k', ctrlKey: true });
    expect(onPalette).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(field, { key: '?' });
    expect(onShortcuts).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: '?' });
    expect(onShortcuts).toHaveBeenCalledTimes(1);
  });

  it('does nothing while a keyboard-owning dialog blocks shortcuts', () => {
    const onPalette = vi.fn();
    render(<ShortcutsHarness blocked onPalette={onPalette} onShortcuts={vi.fn()} />);
    fireEvent.keyDown(document.body, { key: 'k', ctrlKey: true });
    expect(onPalette).not.toHaveBeenCalled();
  });
});

describe('Modal focus handling', () => {
  it('moves focus in, traps Tab, and restores focus on close', async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            open
          </button>
          <Modal isOpen={open} onClose={() => setOpen(false)} title="Edit">
            <input aria-label="first" />
            <button type="button">last</button>
          </Modal>
        </>
      );
    }
    const user = userEvent.setup();
    render(<Harness />);
    const opener = screen.getByText('open');
    await user.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Edit' });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    for (let i = 0; i < 5; i++) await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(opener).toHaveFocus());
  });
});

describe('ConfirmDialog', () => {
  it('resolves true on confirm and false on cancel', async () => {
    const results: boolean[] = [];
    function Harness() {
      const confirm = useConfirm();
      return (
        <button type="button" onClick={async () => results.push(await confirm({ title: 'Delete draft?', confirmLabel: 'Delete', tone: 'danger' }))}>
          ask
        </button>
      );
    }
    const user = userEvent.setup();
    render(
      <ConfirmProvider>
        <Harness />
      </ConfirmProvider>
    );
    await user.click(screen.getByText('ask'));
    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    await user.click(screen.getByText('ask'));
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(results).toEqual([true, false]));
  });
});

describe('DataTable', () => {
  it('moves between rows with arrows and opens with Enter; shows empty state', async () => {
    const onOpen = vi.fn();
    const rows = [
      { id: 'a', name: 'Tea', total: '350.00' },
      { id: 'b', name: 'Sugar', total: '120.00' },
    ];
    const user = userEvent.setup();
    const { rerender } = render(
      <DataTable caption="Sales" columns={[{ key: 'name', header: 'Name' }, { key: 'total', header: 'Total', numeric: true }]} rows={rows} rowKey={(r) => r.id} onRowOpen={onOpen} />
    );
    const bodyRows = screen.getAllByRole('row').slice(1);
    act(() => bodyRows[0].focus());
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onOpen).toHaveBeenCalledWith(rows[1]);
    expect(screen.getByRole('columnheader', { name: 'Total' })).toHaveClass('text-right');
    rerender(<DataTable columns={[{ key: 'name', header: 'Name' }]} rows={[]} rowKey={(r: { id: string }) => r.id} empty={<p>No sales yet</p>} />);
    expect(screen.getByText('No sales yet')).toBeInTheDocument();
  });
});

describe('SegmentedTabs', () => {
  it('arrow keys select the next tab', async () => {
    function Harness() {
      const [v, setV] = useState<'a' | 'b'>('a');
      return <SegmentedTabs label="Sections" value={v} onChange={setV} items={[{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]} />;
    }
    const user = userEvent.setup();
    render(<Harness />);
    act(() => screen.getByRole('tab', { name: 'A' }).focus());
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'B' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'B' })).toHaveFocus();
  });
});

describe('Toast', () => {
  it('shows an inverted status message and dismisses after 1.8 s', async () => {
    vi.useFakeTimers();
    const { ToastProvider, useToast } = await import('../ui/Toast');
    function Harness() {
      const toast = useToast();
      return (
        <button type="button" onClick={() => toast.success('Expense saved')}>
          save
        </button>
      );
    }
    render(
      <ToastProvider>
        <Harness />
      </ToastProvider>
    );
    fireEvent.click(screen.getByText('save'));
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Expense saved');
    expect(status.className).toMatch(/bg-fg/);
    expect(status.className).toMatch(/text-surface-1/);
    act(() => vi.advanceTimersByTime(1900));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    vi.useRealTimers();
  });
});
