import { RegisterOptions,useRowWindow,RegisterSearch,downloadCsv,printRegister } from '../../reports/RegisterControls'
import { useAuth } from '../../../context/AuthContext'
import { roleHasReportPermission } from '../../../lib/reportPermissions'

import React, { useState, useMemo, useRef, useEffect } from 'react';
import { useAccounting } from '../../../context/AccountingContext';
import { CURRENCY, ICONS } from '../../../constants';
import Modal from '../../ui/Modal';
import Input from '../../ui/Input';
import Select from '../../ui/Select';
import Button from '../../ui/Button';
import { useConfirm } from '../../ui/ConfirmDialog';
import { useToast } from '../../ui/Toast';
import { accountingApi } from '../../../services/shopApi';

type AccountRow = {
    id: string;
    code: string;
    name: string;
    type: string;
    description?: string;
    isControlAccount?: boolean;
    structuralLocked?: boolean;
    expenseEligible?: boolean;
    level?: number | null;
    balance: number;
    isActive?: boolean;
};

const CHUNK = 50;

const categoryColors: Record<string, { bg: string; text: string; border: string }> = {
    Asset: { bg: 'bg-success-soft', text: 'text-success', border: 'border-success' },
    Liability: { bg: 'bg-danger-soft', text: 'text-danger', border: 'border-danger' },
    Equity: { bg: 'bg-warning-soft', text: 'text-warning', border: 'border-warning' },
    Income: { bg: 'bg-brand-soft', text: 'text-brand', border: 'border-brand' },
    Expense: { bg: 'bg-info-soft', text: 'text-info', border: 'border-info' },
};

const chipColors: Record<string, { active: string; dot: string }> = {
    All: { active: 'bg-brand text-brand-fg', dot: '' },
    Asset: { active: 'bg-success text-white', dot: 'bg-success' },
    Liability: { active: 'bg-danger text-white', dot: 'bg-danger' },
    Equity: { active: 'bg-warning text-white', dot: 'bg-warning' },
    Income: { active: 'bg-brand text-brand-fg', dot: 'bg-brand' },
    Expense: { active: 'bg-info text-white', dot: 'bg-info' },
};

const summaryCardBorders: Record<string, string> = {
    total: 'border-t-brand',
    assets: 'border-t-success',
    liabilities: 'border-t-danger',
    net: 'border-t-brand',
};

function formatCompact(value: number): string {
    const abs = Math.abs(value);
    if (abs >= 1_000_000) return `${CURRENCY} ${(value / 1_000_000).toFixed(1)}M`;
    if (abs >= 1_000) return `${CURRENCY} ${(value / 1_000).toFixed(1)}K`;
    return `${CURRENCY} ${value.toLocaleString()}`;
}

const ChartOfAccounts: React.FC<{onLedger?:(id:string)=>void}> = ({onLedger}) => {
    const { accounts,journalEntries, createAccount, updateAccount, deleteAccount, refreshAccounts } = useAccounting();
    // UAT25 MD-03: approve an expense head for expense entry, or withdraw it (owner or accountant, note required).
    const [approval, setApproval] = useState<{ acc: AccountRow; approve: boolean } | null>(null);
    const [approvalNote, setApprovalNote] = useState('');
    const [approvalError, setApprovalError] = useState('');
    const [approving, setApproving] = useState(false);
    const canApproveHead = (acc: AccountRow) => acc.type === 'Expense' && acc.isActive !== false && (acc.level == null || acc.level === 4) && !String(acc.code).startsWith('5');
    const submitApproval = async () => {
        if (!approval || approving) return;
        if (approvalNote.trim().length < 5) { setApprovalError('Add a note of at least 5 characters.'); return; }
        setApproving(true);
        setApprovalError('');
        try {
            await accountingApi.setExpenseApproval(approval.acc.id, approval.approve, approvalNote.trim());
            toast.success(approval.approve ? `${approval.acc.name} can now be used for expenses.` : `${approval.acc.name} is no longer offered for expenses.`);
            setApproval(null);
            setApprovalNote('');
            await refreshAccounts();
        } catch (e: any) {
            setApprovalError(e?.error || e?.message || 'Not changed.');
        } finally {
            setApproving(false);
        }
    };
    const confirm = useConfirm();
    const toast = useToast();
    const [filter, setFilter] = useState<string>('All');
    const [balances,setBalances]=useState('all');
    const [query, setQuery] = useState('');
    const [sort, setSort] = useState<{key:'code'|'name'|'type'|'balance';dir:number}>();
    const header = (key:NonNullable<typeof sort>['key'], label:string) => (
        <button type="button" onClick={()=>setSort({key,dir:sort?.key===key?-sort.dir:1})}>
            {label}{sort?.key===key?(sort.dir===1?' ↑':' ↓'):''}
        </button>
    );
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const [expandedId, setExpandedId] = useState<string | null>(null);
    const [openMenuId, setOpenMenuId] = useState<string | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);

    const [isModalOpen, setIsModalOpen] = useState(false);
    const [editingAccount, setEditingAccount] = useState<AccountRow | null>(null);
    const [formError, setFormError] = useState<string>('');
    const [creating, setCreating] = useState(false);
    const [saving, setSaving] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [newAccount, setNewAccount] = useState({
        code: '',
        name: '',
        type: 'Asset' as any,
        description: '',
        isControlAccount: false,
    });

    useEffect(() => {
        const handler = (e: MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
                setOpenMenuId(null);
            }
        };
        document.addEventListener('mousedown', handler);
        return () => document.removeEventListener('mousedown', handler);
    }, []);

    const categories = ['All', 'Asset', 'Liability', 'Equity', 'Income', 'Expense'];

    const categoryCounts = useMemo(() => {
        const counts: Record<string, number> = { All: accounts.length };
        categories.forEach(c => { if (c !== 'All') counts[c] = 0; });
        accounts.forEach(a => { if (counts[a.type] !== undefined) counts[a.type]++; });
        return counts;
    }, [accounts]);

    const stats = useMemo(() => {
        let totalAssets = 0;
        let totalLiabilities = 0;
        accounts.forEach(a => {
            if (a.type === 'Asset') totalAssets += a.balance;
            else if (a.type === 'Liability') totalLiabilities += a.balance;
        });
        return {
            totalAccounts: accounts.length,
            totalAssets,
            totalLiabilities,
            netBalance: totalAssets - totalLiabilities,
        };
    }, [accounts]);

    const filteredAccounts = useMemo(() => {
        const q=query.trim().toLowerCase();
        const rows=accounts.filter(a=>(balances==='all'||(balances==='zero'?a.balance===0:a.balance!==0))&&(filter==='All'||a.type===filter) &&
            (!q || [a.code,a.name,a.description,a.type].some(v=>v?.toLowerCase().includes(q))));
        if(sort) rows.sort((a,b)=>sort.dir*(sort.key==='balance'?a.balance-b.balance:
            String(a[sort.key]).localeCompare(String(b[sort.key]),undefined,{numeric:true})));
        return rows;
    }, [accounts,filter,query,sort,balances]);
    const {user}=useAuth()
    const accountRows=()=>[['Code','Name','Type','Balance (PKR)'],...filteredAccounts.map(a=>[a.code,a.name,a.type,String(a.balance)])]
    const view=useRowWindow(filteredAccounts.length,JSON.stringify([filter,query,sort,balances]),CHUNK)
    const visibleAccounts = filteredAccounts.slice(view.start,view.end);
    useEffect(() => {
        setExpandedId(null);
        setOpenMenuId(null);
        setSelectedIds(new Set());
    }, [filter,query,sort,balances]);

    const clientSideDuplicateCheck = (excludeId?: string): string | null => {
        const trimmedName = newAccount.name.trim().toLowerCase();
        const trimmedCode = newAccount.code.trim();
        if (accounts.some(a => a.name.toLowerCase() === trimmedName && a.id !== excludeId)) {
            return `An account with the name "${newAccount.name.trim()}" already exists`;
        }
        if (trimmedCode && accounts.some(a => a.code === trimmedCode && a.id !== excludeId)) {
            return `An account with the code "${trimmedCode}" already exists`;
        }
        return null;
    };

    const openCreateModal = () => {
        setEditingAccount(null);
        setNewAccount({ code: '', name: '', type: 'Asset', description: '', isControlAccount: false });
        setFormError('');
        setIsModalOpen(true);
    };

    const openEditModal = (acc: AccountRow) => {
        setEditingAccount(acc);
        setNewAccount({
            code: acc.code || '',
            name: acc.name,
            type: (acc.type || 'Asset') as any,
            description: (acc as any).description || '',
            isControlAccount: !!(acc as any).isControlAccount,
        });
        setFormError('');
        setIsModalOpen(true);
        setOpenMenuId(null);
    };

    const closeModal = () => {
        setIsModalOpen(false);
        setEditingAccount(null);
        setFormError('');
        setNewAccount({ code: '', name: '', type: 'Asset', description: '', isControlAccount: false });
    };

    const handleCreate = async () => {
        setFormError('');
        const localErr = clientSideDuplicateCheck();
        if (localErr) { setFormError(localErr); return; }
        setCreating(true);
        try {
            const ret = await createAccount({
                ...newAccount,
                name: newAccount.name.trim(),
                code: newAccount.code.trim(),
                balance: 0,
                isActive: true,
            });
            if (ret && typeof ret === 'object' && 'synced' in ret && !ret.synced) return;
            closeModal();
        } catch (e: any) {
            setFormError(e?.error || e?.message || 'Failed to create account');
        } finally {
            setCreating(false);
        }
    };

    const locked = (a:any)=> a?.structuralLocked !== false;
    const handleUpdate = async () => {
        if (!editingAccount) return;
        setFormError('');
        const localErr = !locked(editingAccount) && clientSideDuplicateCheck(editingAccount.id);
        if (localErr) { setFormError(localErr); return; }
        setSaving(true);
        try {
            const ret = await updateAccount(editingAccount.id,locked(editingAccount)?{description:newAccount.description}: {
                name: newAccount.name.trim(),
                code: newAccount.code.trim(),
                type: newAccount.type,
                description: newAccount.description || undefined,
                isActive: true,
            });
            if (ret && typeof ret === 'object' && 'synced' in ret && !ret.synced) return;
            closeModal();
        } catch (e: any) {
            setFormError(e?.error || e?.message || 'Failed to update account');
        } finally {
            setSaving(false);
        }
    };

    const handleDelete = async () => {
        if (!editingAccount) return;
        if (!(await confirm({ title: `Delete account "${editingAccount.name}"?`, body: 'This cannot be undone.', confirmLabel: 'Delete', tone: 'danger' }))) return;
        setFormError('');
        setDeleting(true);
        try {
            const ret = await deleteAccount(editingAccount.id);
            if (ret && typeof ret === 'object' && 'synced' in ret && !ret.synced) return;
            closeModal();
        } catch (e: any) {
            setFormError(e?.error || e?.message || 'Failed to delete account');
        } finally {
            setDeleting(false);
        }
    };

    const handleBulkDelete = async () => {
        if (selectedIds.size === 0) return;
        const names = accounts.filter(a => selectedIds.has(a.id)).map(a => a.name).join(', ');
        if (!(await confirm({ title: `Delete ${selectedIds.size} account(s)?`, body: `${names}. This cannot be undone.`, confirmLabel: 'Delete', tone: 'danger' }))) return;
        for (const id of selectedIds) {
            try { await deleteAccount(id); } catch { /* continue */ }
        }
        setSelectedIds(new Set());
    };

    const toggleSelect = (id: string) => {
        setSelectedIds(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
        });
    };

    const toggleSelectAll = () => {
        if (visibleAccounts.filter(a=>!locked(a)).every(a=>selectedIds.has(a.id))) {
            setSelectedIds(new Set());
        } else {
            setSelectedIds(new Set(visibleAccounts.filter(a=>!locked(a)).map(a => a.id)));
        }
    };

    const handleDeleteDirect = async (acc: AccountRow) => {
        if (!(await confirm({ title: `Delete account "${acc.name}"?`, body: 'This cannot be undone.', confirmLabel: 'Delete', tone: 'danger' }))) return;
        try {
            await deleteAccount(acc.id);
        } catch (e: any) {
            toast.error(e?.error || e?.message || 'Could not delete the account');
        }
    };

    return (
        <div className="space-y-5 animate-fade-in h-full flex flex-col">
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-bold text-foreground tracking-tight">Chart of Accounts</h1>
                    <p className="text-sm text-muted-foreground mt-1">Manage your financial structure with precision and clarity.</p>
                </div>
                <div className="flex items-center gap-3">
                    <button
                        className="flex items-center gap-2 px-4 py-2.5 border border-border rounded-lg text-sm font-medium text-foreground hover:bg-muted/50 transition-colors"
                    >
                        <span className="w-4 h-4">{ICONS.filter}</span>
                        Filter
                    </button>
                    <button
                        onClick={openCreateModal}
                        className="flex items-center gap-2 px-5 py-2.5 bg-brand hover:bg-brand-hover text-white rounded-lg text-sm font-semibold transition-colors shadow-sm"
                    >
                        <span className="w-4 h-4">{ICONS.plus}</span>
                        New Account
                    </button>
                </div>
            </div>

            {/* Summary cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <div className={`bg-card border border-border rounded-xl p-4 border-t-4 ${summaryCardBorders.total}`}>
                    <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Total Accounts</p>
                    <p className="text-2xl font-bold text-foreground mt-1">{stats.totalAccounts}</p>
                </div>
                <div className={`bg-card border border-border rounded-xl p-4 border-t-4 ${summaryCardBorders.assets}`}>
                    <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Total Assets Value</p>
                    <div className="flex items-baseline gap-2 mt-1">
                        <p className="text-2xl font-bold text-foreground">{formatCompact(stats.totalAssets)}</p>
                        <span className="text-xs font-medium text-success">Active</span>
                    </div>
                </div>
                <div className={`bg-card border border-border rounded-xl p-4 border-t-4 ${summaryCardBorders.liabilities}`}>
                    <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Total Liabilities</p>
                    <div className="flex items-baseline gap-2 mt-1">
                        <p className="text-2xl font-bold text-danger">{formatCompact(stats.totalLiabilities)}</p>
                    </div>
                </div>
                <div className={`bg-card border border-border rounded-xl p-4 border-t-4 ${summaryCardBorders.net}`}>
                    <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Net Balance</p>
                    <div className="flex items-baseline gap-2 mt-1">
                        <p className="text-2xl font-bold text-foreground">{formatCompact(stats.netBalance)}</p>
                        
                    </div>
                </div>
            </div>

            {/* Category filter chips */}
            <div className="flex flex-wrap gap-2">
                <RegisterOptions>
                    <label>Balance filter <select className="input" value={balances} onChange={e=>setBalances(e.target.value)}>
                        <option value="all">All balances</option><option value="nonzero">Non-zero balances</option><option value="zero">Zero balances</option>
                    </select></label>
                </RegisterOptions>
                <RegisterSearch name="accounts" value={query} change={setQuery}/>
                <button type="button" onClick={()=>{setFilter('All');setQuery('');setSort(undefined);setBalances('all')}}>Reset filters</button>
                <button type="button" disabled={!filteredAccounts.length} onClick={()=>printRegister('Chart of accounts · '+filteredAccounts.length+' accounts',accountRows())}>Print accounts</button>
                {roleHasReportPermission(user?.role,'reports.export')&&<button type="button" disabled={!filteredAccounts.length} onClick={()=>downloadCsv('accounts.csv',accountRows())}>Export accounts</button>}
                {categories.map(cat => {
                    const isActive = filter === cat;
                    const count = categoryCounts[cat] || 0;
                    const chip = chipColors[cat] || chipColors.All;
                    return (
                        <button
                            key={cat}
                            onClick={() => setFilter(cat)}
                            className={`flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium transition-all ${
                                isActive
                                    ? chip.active
                                    : 'bg-muted/60 text-muted-foreground hover:bg-muted'
                            }`}
                        >
                            {cat === 'All' ? cat : cat === 'Liability' ? 'Liabilities' : cat === 'Equity' ? 'Equity' : `${cat}s`}
                            <span className={`text-xs font-bold px-1.5 py-0.5 rounded-full min-w-[20px] text-center ${
                                isActive
                                    ? 'bg-white/25'
                                    : 'bg-muted'
                            }`}>
                                {count}
                            </span>
                        </button>
                    );
                })}
            </div>

            {/* Bulk action bar */}
            {selectedIds.size > 0 && (
                <div className="flex items-center justify-between bg-success text-white rounded-xl px-5 py-3 text-sm font-medium animate-fade-in">
                    <div className="flex items-center gap-4">
                        <span>{selectedIds.size} item{selectedIds.size > 1 ? 's' : ''} selected</span>
                        <button className="flex items-center gap-1.5 px-3 py-1.5 bg-white/20 hover:bg-white/30 rounded-lg transition-colors text-xs font-semibold">
                            <span className="w-3.5 h-3.5">{ICONS.edit}</span>
                            Change Category
                        </button>
                        <button
                            onClick={handleBulkDelete}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-white/20 hover:bg-white/30 rounded-lg transition-colors text-xs font-semibold"
                        >
                            <span className="w-3.5 h-3.5">{ICONS.trash}</span>
                            Delete
                        </button>
                    </div>
                    <button
                        onClick={() => setSelectedIds(new Set())}
                        className="text-white/80 hover:text-white font-semibold text-sm transition-colors"
                    >
                        Dismiss
                    </button>
                </div>
            )}

            {/* Table */}
            <div className="bg-card border border-border rounded-xl overflow-hidden flex-1 min-h-[18rem] flex flex-col shadow-sm">
                <div className="overflow-auto flex-1 max-h-[60vh]" {...view.scroll} aria-label="Account list">
                    <table className="w-full text-left">
                        <thead className="sticky top-0 z-10 bg-muted">
                            <tr className="text-xs font-semibold uppercase text-muted-foreground tracking-wider">
                                <th className="px-5 py-4 w-12">
                                    <input
                                        type="checkbox"
                                        checked={visibleAccounts.length > 0 && visibleAccounts.every(a=>selectedIds.has(a.id))}
                                        onChange={toggleSelectAll}
                                        title="Select displayed accounts"
                                        className="rounded border-border-strong text-brand focus:ring-brand w-4 h-4"
                                    />
                                </th>
                                <th className="px-4 py-4">{header('code','Account Code')}</th>
                                <th className="px-4 py-4">{header('name','Name & Description')}</th>
                                <th className="px-4 py-4">{header('type','Category')}</th>
                                <th className="px-4 py-4 text-right">{header('balance',`Balance (${CURRENCY})`)}</th>
                                <th className="px-4 py-4">Status</th>
                                <th className="px-4 py-4 w-10"></th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-border">
                            {visibleAccounts.map(acc => {
                                const isSelected = selectedIds.has(acc.id);
                                const isExpanded = expandedId === acc.id;
                                const colors = categoryColors[acc.type] || categoryColors.Asset;
                                return (
                                    <React.Fragment key={acc.id}>
                                        <tr data-register-row
                                            className={`group transition-colors cursor-pointer ${
                                                isSelected
                                                    ? 'bg-brand-soft'
                                                    : 'hover:bg-muted/40'
                                            }`}
                                        >
                                            <td className="px-5 py-4">
                                                <input
                                                    type="checkbox"
                                                    disabled={locked(acc)} checked={isSelected}
                                                    onChange={() => toggleSelect(acc.id)}
                                                    title={`Select ${acc.name}`}
                                                    className="rounded border-border-strong text-brand focus:ring-brand w-4 h-4"
                                                />
                                            </td>
                                            <td className="px-4 py-4 whitespace-nowrap">
                                                <span className="font-mono font-bold text-muted-foreground text-sm">{acc.code}</span>
                                            </td>
                                            <td className="px-4 py-4">
                                                <div className="font-semibold text-foreground text-sm">{acc.name}</div>
                                                {acc.type === 'Expense' && acc.expenseEligible && (
                                                    <div className="text-xs text-success mt-0.5" data-testid="expense-entry-approved">Approved for expense entry</div>
                                                )}
                                                {acc.description && (
                                                    <div className="text-xs text-muted-foreground mt-0.5">{acc.description}</div>
                                                )}
                                                {acc.isControlAccount && (
                                                    <div className="text-xs text-brand font-semibold mt-0.5">Control Account</div>
                                                )}
                                            </td>
                                            <td className="px-4 py-4">
                                                <span className={`inline-flex items-center px-2.5 py-1 rounded-md text-xs font-bold uppercase border ${colors.bg} ${colors.text} ${colors.border}`}>
                                                    {acc.type}
                                                </span>
                                            </td>
                                            <td className="px-4 py-4 text-right">
                                                <span className="text-sm font-semibold text-foreground font-mono">
                                                    {acc.balance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                                </span>
                                            </td>
                                            <td className="px-4 py-4">
                                                <div className="flex items-center gap-1.5">
                                                    <div className="w-2 h-2 rounded-full bg-success"></div>
                                                    <span className="text-xs font-semibold text-success">Active</span>
                                                </div>
                                            </td>
                                            <td className="px-4 py-4 text-right relative">
                                                <div className="flex items-center gap-1">
                                                    <button
                                                        onClick={(e) => { e.stopPropagation(); setExpandedId(isExpanded ? null : acc.id); }}
                                                        className={`p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-all ${isExpanded ? 'rotate-180' : ''}`}
                                                        aria-label={isExpanded ? 'Collapse' : 'Expand'}
                                                    >
                                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
                                                    </button>
                                                    <button
                                                        onClick={(e) => { e.stopPropagation(); setOpenMenuId(openMenuId === acc.id ? null : acc.id); }}
                                                        className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
                                                        aria-label="Actions"
                                                    >
                                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="5" r="1"></circle><circle cx="12" cy="12" r="1"></circle><circle cx="12" cy="19" r="1"></circle></svg>
                                                    </button>
                                                    {openMenuId === acc.id && (
                                                        <div onClick={e=>e.stopPropagation()} ref={menuRef} className="absolute right-4 top-full z-20 mt-1 w-44 bg-card border border-border rounded-xl shadow-xl py-1.5 animate-fade-in">
                                                            <button
                                                                onClick={() => openEditModal(acc)}
                                                                className="w-full flex items-center gap-2 px-4 py-2.5 text-sm text-foreground hover:bg-muted transition-colors"
                                                            >
                                                                <span className="w-4 h-4">{ICONS.edit}</span>
                                                                Edit Account
                                                            </button>
                                                            <button
                                                                onClick={() => { onLedger?.(acc.id); setOpenMenuId(null); }}
                                                                className="w-full flex items-center gap-2 px-4 py-2.5 text-sm text-foreground hover:bg-muted transition-colors"
                                                            >
                                                                <span className="w-4 h-4">{ICONS.list}</span>
                                                                View Transactions
                                                            </button>
                                                            {canApproveHead(acc) && (
                                                                <button
                                                                    onClick={() => { setOpenMenuId(null); setApprovalNote(''); setApprovalError(''); setApproval({ acc, approve: !acc.expenseEligible }); }}
                                                                    className="w-full flex items-center gap-2 px-4 py-2.5 text-sm text-foreground hover:bg-muted transition-colors"
                                                                >
                                                                    {acc.expenseEligible ? 'Withdraw expense approval' : 'Approve for expenses'}
                                                                </button>
                                                            )}
                                                            <div className="border-t border-border my-1" />
                                                            <button disabled={locked(acc)}
                                                                onClick={() => {
                                                                    setOpenMenuId(null);
                                                                    setEditingAccount(acc);
                                                                    handleDeleteDirect(acc);
                                                                }}
                                                                className="w-full flex items-center gap-2 px-4 py-2.5 text-sm text-danger hover:bg-danger-soft transition-colors"
                                                            >
                                                                <span className="w-4 h-4">{ICONS.trash}</span>
                                                                Delete Account
                                                            </button>
                                                        </div>
                                                    )}
                                                </div>
                                            </td>
                                        </tr>
                                        {isExpanded && (
                                            <tr>
                                                <td colSpan={7} className="bg-muted/30 px-5 py-4 border-b border-border">
                                                    <div className="ml-10">
                                                        <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">Last Transactions Preview</p>
                                                        <div className="space-y-2.5">
                                                            {journalEntries.flatMap(e=>(e.lines??[]).filter((l:any)=>l.accountId===acc.id).map((l:any,i:number)=>
    <p className="text-xs" key={e.id+'-'+i}>{e.date?.slice(0,10)} · {e.reference} · Dr {l.debit} · Cr {l.credit}</p>)).slice(0,4)}
    <small>Preview from recent journals</small>
                                                        </div>
                                                        <button onClick={e=>{e.stopPropagation();onLedger?.(acc.id)}} className="mt-3 text-xs font-semibold text-brand hover:underline">
                                                            View all transactions for this account
                                                        </button>
                                                    </div>
                                                </td>
                                            </tr>
                                        )}
                                    </React.Fragment>
                                );
                            })}
                            {visibleAccounts.length === 0 && (
                                <tr>
                                    <td colSpan={7} className="px-6 py-12 text-center text-muted-foreground">
                                        <p className="text-sm font-medium">No accounts found</p>
                                        <p className="text-xs mt-1">{query || filter!=='All' ? 'Clear search or change category.' : 'Create a new account to get started.'}</p>
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>

                <p className="px-5 py-3 text-sm" role="status">{visibleAccounts.length} of {filteredAccounts.length} accounts</p>
            </div>

            <Modal isOpen={!!approval} onClose={() => !approving && setApproval(null)} title={approval?.approve ? 'Approve for expense entry' : 'Withdraw expense approval'} size="sm">
                {approval && (
                    <div className="grid gap-3 text-sm">
                        <p>
                            <b>{approval.acc.code} {approval.acc.name}</b>{' '}
                            {approval.approve
                                ? 'will be offered when recording expenses and creating expense categories. Cost of sales, stock and payment accounts can never be approved.'
                                : 'will no longer be offered for new expenses. Past expenses are not changed.'}
                        </p>
                        <label className="grid gap-1">
                            <span className="text-fg-muted">Note for the audit trail</span>
                            <input className="input" value={approvalNote} onChange={(e) => setApprovalNote(e.target.value)} maxLength={300} autoFocus />
                        </label>
                        {approvalError && <p role="alert" className="text-danger">{approvalError}</p>}
                        <div className="flex justify-end gap-2">
                            <Button variant="secondary" onClick={() => setApproval(null)} disabled={approving}>Cancel</Button>
                            <Button onClick={() => void submitApproval()} disabled={approving}>{approval.approve ? 'Approve' : 'Withdraw'}</Button>
                        </div>
                    </div>
                )}
            </Modal>

            {/* Create/Edit Modal */}
            <Modal
                isOpen={isModalOpen}
                onClose={closeModal}
                title={editingAccount ? 'Edit Account' : 'Create New Account'}
            >
                <div className="space-y-4">
                    <div className="grid grid-cols-2 gap-4">
                        <Input
                            label="Account Code"
                            placeholder="e.g. 1001-00"
                            disabled={!!editingAccount && locked(editingAccount)} value={newAccount.code}
                            onChange={(e) => setNewAccount({ ...newAccount, code: e.target.value })}
                        />
                        <Select
                            label="Account Type"
                            disabled={!!editingAccount && locked(editingAccount)} value={newAccount.type}
                            onChange={(e) => setNewAccount({ ...newAccount, type: e.target.value as any })}
                        >
                            <option value="Asset">Asset</option>
                            <option value="Liability">Liability</option>
                            <option value="Equity">Equity</option>
                            <option value="Income">Income</option>
                            <option value="Expense">Expense</option>
                        </Select>
                    </div>
                    <Input
                        label="Account Name"
                        placeholder="e.g. Cash on Hand"
                        disabled={!!editingAccount && locked(editingAccount)} value={newAccount.name}
                        onChange={(e) => setNewAccount({ ...newAccount, name: e.target.value })}
                    />
                    <Input
                        label="Description"
                        placeholder="Optional description"
                        value={newAccount.description}
                        onChange={(e) => setNewAccount({ ...newAccount, description: e.target.value })}
                    />

                    {editingAccount && locked(editingAccount) && <p>Protected, linked or awaiting accountant mapping. Only the description can change.</p>}

                    {formError && (
                        <div className="bg-danger-soft border border-danger text-danger px-4 py-3 rounded-lg text-sm font-medium">
                            {formError}
                        </div>
                    )}

                    <div className="flex justify-between gap-3 mt-4">
                        <div>
                            {editingAccount && !locked(editingAccount) && (
                                <Button
                                    variant="danger"
                                    onClick={handleDelete}
                                    disabled={deleting || saving}
                                >
                                    {deleting ? 'Deleting...' : 'Delete Account'}
                                </Button>
                            )}
                        </div>
                        <div className="flex gap-3">
                            <Button variant="secondary" onClick={closeModal}>Cancel</Button>
                            {editingAccount ? (
                                <Button onClick={handleUpdate} disabled={!newAccount.code.trim() || !newAccount.name.trim() || saving}>
                                    {saving ? 'Saving...' : 'Save Changes'}
                                </Button>
                            ) : (
                                <Button onClick={handleCreate} disabled={!newAccount.code.trim() || !newAccount.name.trim() || creating}>
                                    {creating ? 'Creating...' : 'Create Account'}
                                </Button>
                            )}
                        </div>
                    </div>
                </div>
            </Modal>
        </div>
    );

};

export default ChartOfAccounts;
