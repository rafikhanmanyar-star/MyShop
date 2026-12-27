import React, { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CategoryRecord } from './categoryTree';

const rows: CategoryRecord[] = [
  { id: 'grocery', name: 'Grocery' },
  { id: 'tea', name: 'Tea & coffee', parent_id: 'grocery' },
  { id: 'snacks', name: 'Snacks', parent_id: 'grocery' },
  { id: 'dairy', name: 'Dairy & bakery' },
  { id: 'milk', name: 'Milk & cream', parent_id: 'dairy' },
  { id: 'frozen', name: 'Frozen', show_on_pos: false },
];

const role = { current: 'admin' };
vi.mock('../../context/AuthContext', () => ({ useAuth: () => ({ user: { role: role.current } }) }));
vi.mock('../../config/edition', () => ({ isCloud: () => false }));
vi.mock('../../services/categoriesOfflineCache', () => ({ getShopCategoriesOfflineFirst: async () => rows }));
const createCategoryOfflineFirst = vi.fn(async (_name: string, _parent?: string | null) => ({ synced: true, id: 'new-1' }));
vi.mock('../../services/categorySyncService', () => ({
  createCategoryOfflineFirst: (name: string, parent?: string | null) => createCategoryOfflineFirst(name, parent),
}));
const api = {
  mergeCategory: vi.fn(async () => ({ moved: 3, archived: ['snacks'] })),
  assignCategory: vi.fn(async (ids: string[]) => ({ assigned: ids.length })),
  archiveCategory: vi.fn(async () => ({ moved: 0, archived: [] })),
  updateShopCategory: vi.fn(async () => ({})),
  uploadCategoryIcon: vi.fn(),
};
vi.mock('../../services/shopApi', () => ({ shopApi: api }));

const { default: CategoryPicker } = await import('./CategoryPicker');
const { default: CategoryRail } = await import('./CategoryRail');
const { buildTree } = await import('./categoryTree');
const { default: CategoryTreeList } = await import('../shop/inventory/categories/CategoryTreeList');
const { default: CategoryActionDialogs } = await import('../shop/inventory/categories/CategoryActionDialogs');

beforeEach(() => {
  role.current = 'admin';
  vi.clearAllMocks();
  vi.spyOn(window, 'alert').mockImplementation(() => undefined);
});

function PickerHarness({ initial = 'uncategorised', onChange = () => undefined }: { initial?: string; onChange?: (v: string, a: unknown) => void }) {
  const [v, setV] = useState(initial);
  return (
    <>
      <label htmlFor="cat">Category</label>
      <CategoryPicker
        id="cat"
        mode="form"
        value={v}
        onChange={(next, a) => {
          setV(next);
          onChange(next, a);
        }}
      />
    </>
  );
}

describe('CategoryPicker (shared, every placement)', () => {
  it('lists mains with "(main)" and indented subs in optgroups, and returns main + sub for a sub', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<PickerHarness onChange={onChange} />);
    const select = screen.getByLabelText('Category');
    await waitFor(() => expect(within(select).getByRole('option', { name: 'Grocery (main)' })).toBeInTheDocument());
    expect(Array.from(select.querySelectorAll('optgroup')).map((g) => g.getAttribute('label'))).toEqual(['Dairy & bakery', 'Frozen', 'Grocery', 'Uncategorised']);
    expect(within(select).getByRole('option', { name: /Tea & coffee/ })).toBeInTheDocument();
    expect(within(select).getByRole('option', { name: '+ New category…' })).toBeInTheDocument();
    await user.selectOptions(select, 'tea');
    expect(onChange).toHaveBeenLastCalledWith('tea', { categoryId: 'grocery', subcategoryId: 'tea' });
  });

  it('hides "+ New category…" from non-owners (owner decision 2)', async () => {
    role.current = 'pos_cashier';
    render(<PickerHarness />);
    await screen.findByRole('option', { name: 'Grocery (main)' });
    expect(screen.queryByRole('option', { name: '+ New category…' })).not.toBeInTheDocument();
  });

  it('"+ New category…" opens the create dialog, selects the new category and returns focus to the picker', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<PickerHarness initial="tea" onChange={onChange} />);
    const select = screen.getByLabelText('Category');
    await screen.findByRole('option', { name: 'Grocery (main)' });
    await user.selectOptions(select, '__new');
    const dialog = await screen.findByRole('dialog', { name: 'New category' });
    expect(within(dialog).getByLabelText('Main category')).toHaveValue('grocery'); // defaults to the current main
    await user.type(within(dialog).getByLabelText('Name'), 'Green tea');
    await user.click(within(dialog).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(createCategoryOfflineFirst).toHaveBeenCalledWith('Green tea', 'grocery');
    expect(onChange).toHaveBeenLastCalledWith('new-1', { categoryId: 'grocery', subcategoryId: 'new-1' });
    await waitFor(() => expect(select).toHaveFocus());
  });

  it('Cancel keeps the previous value and focus returns to the picker', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<PickerHarness initial="tea" onChange={onChange} />);
    const select = screen.getByLabelText('Category') as HTMLSelectElement;
    await screen.findByRole('option', { name: 'Grocery (main)' });
    await user.selectOptions(select, '__new');
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(select).toHaveFocus());
    expect(select.value).toBe('tea');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('filter mode starts with "All categories" and says "(all)"', async () => {
    render(<CategoryPicker mode="filter" value="" onChange={() => undefined} aria-label="Filter" />);
    const select = screen.getByLabelText('Filter');
    await within(select).findByRole('option', { name: 'Grocery (all)' });
    expect((select as HTMLSelectElement).options[0].textContent).toBe('All categories');
    expect(within(select).queryByRole('option', { name: '+ New category…' })).not.toBeInTheDocument();
  });
});

describe('CategoryRail (POS tiles — WP-08 places it)', () => {
  it('shows mains shown on POS, then the chosen main\'s subs; arrows move between chips', async () => {
    const user = userEvent.setup();
    function Rail() {
      const [v, setV] = useState('');
      return <CategoryRail tree={buildTree(rows)} value={v} onChange={setV} />;
    }
    render(<Rail />);
    const main = screen.getByRole('toolbar', { name: 'Categories' });
    expect(within(main).getAllByRole('button').map((b) => b.textContent)).toEqual(['All', 'Dairy & bakery', 'Grocery']);
    await user.click(within(main).getByRole('button', { name: 'Grocery' }));
    const subs = screen.getByRole('toolbar', { name: 'Grocery sub-categories' });
    expect(within(subs).getAllByRole('button').map((b) => b.textContent)).toEqual(['Snacks', 'Tea & coffee']);
    within(main).getByRole('button', { name: 'All' }).focus();
    await user.keyboard('{ArrowRight}');
    expect(within(main).getByRole('button', { name: 'Dairy & bakery' })).toHaveFocus();
  });
});

describe('Categories tab tree', () => {
  it('is an ARIA tree; ↓ / End move the selection', async () => {
    const user = userEvent.setup();
    function Tree() {
      const [sel, setSel] = useState('dairy');
      return <CategoryTreeList tree={buildTree(rows)} uncategorisedCount={4} selectedId={sel} onSelect={setSel} />;
    }
    render(<Tree />);
    const items = screen.getAllByRole('treeitem');
    expect(items.map((i) => i.getAttribute('aria-level'))).toEqual(['1', '2', '1', '1', '2', '2', '1']);
    items[0].focus();
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(screen.getAllByRole('treeitem')[1]).toHaveAttribute('aria-selected', 'true'));
    await user.keyboard('{End}');
    await waitFor(() => expect(screen.getAllByRole('treeitem').at(-1)).toHaveTextContent('Uncategorised'));
    expect(screen.getAllByRole('treeitem').at(-1)).toHaveAttribute('aria-selected', 'true');
  });
});

const items = [
  { id: 'p1', name: 'Tapal Danedar', sku: 'T1', barcode: '8961100', category: 'grocery', subcategoryId: 'tea' },
  { id: 'p2', name: 'Lays Masala', sku: 'L1', barcode: '8961501', category: 'grocery', subcategoryId: 'snacks' },
  { id: 'p3', name: 'Milkpak', sku: 'M1', barcode: '8964000', category: 'dairy', subcategoryId: 'milk' },
] as any[];

describe('Categories tab dialogs', () => {
  it('merge: the source and invalid targets are not offered; Merge posts source → kept', async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    render(
      <CategoryActionDialogs dialog={{ kind: 'merge', id: 'grocery' }} tree={buildTree(rows)} items={items} itemCount={2} onClose={() => undefined} onDone={onDone} />
    );
    const dialog = screen.getByRole('dialog', { name: 'Merge “Grocery” into…' });
    const picker = within(dialog).getByLabelText('Keep this category');
    const values = Array.from((picker as HTMLSelectElement).options).map((o) => o.value);
    expect(values).toEqual(['dairy', 'frozen']);
    await user.selectOptions(picker, 'dairy');
    await user.click(within(dialog).getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.mergeCategory).toHaveBeenCalledWith('grocery', 'dairy');
  });

  it('assign: scanning a barcode ticks the item; Assign sends the ticked ids to the chosen category', async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    render(
      <CategoryActionDialogs dialog={{ kind: 'assign', id: 'milk' }} tree={buildTree(rows)} items={items} itemCount={1} onClose={() => undefined} onDone={onDone} />
    );
    const dialog = screen.getByRole('dialog', { name: 'Assign items to a category' });
    const scan = within(dialog).getByLabelText('Scan barcode or search items');
    await waitFor(() => expect(scan).toHaveFocus());
    await user.type(scan, '8961501{Enter}');
    expect(within(dialog).getByLabelText('Select Lays Masala')).toBeChecked();
    expect(scan).toHaveValue('');
    await user.click(within(dialog).getByRole('button', { name: 'Assign' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.assignCategory).toHaveBeenCalledWith(['p2'], 'milk');
  });

  it('archive with items requires a destination that is not the archived category', async () => {
    render(
      <CategoryActionDialogs dialog={{ kind: 'archive', id: 'grocery' }} tree={buildTree(rows)} items={items} itemCount={2} onClose={() => undefined} onDone={() => undefined} />
    );
    const dialog = screen.getByRole('dialog', { name: 'Archive “Grocery”?' });
    const picker = within(dialog).getByLabelText('Move items to') as HTMLSelectElement;
    expect(picker.value).toBe('uncategorised');
    const values = Array.from(picker.options).map((o) => o.value);
    expect(values).not.toContain('grocery');
    expect(values).not.toContain('tea');
    expect(within(dialog).queryByRole('option', { name: '+ New category…' })).not.toBeInTheDocument();
  });
});
