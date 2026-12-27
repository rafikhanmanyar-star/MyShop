/** Loads what the Khata page shows: the per-customer summary, every ledger row, the customer list, and the selected ledger. */
import { useCallback, useEffect, useState } from 'react';
import { khataApi, type KhataLedgerEntry, type KhataSummaryRow } from '../../../services/shopApi';
import type { KhataContact } from './khataModel';

export function useKhataData(selectedId: string | null) {
  const [summary, setSummary] = useState<KhataSummaryRow[]>([]);
  const [allLedger, setAllLedger] = useState<KhataLedgerEntry[]>([]);
  const [contacts, setContacts] = useState<KhataContact[]>([]);
  const [ledger, setLedger] = useState<KhataLedgerEntry[]>([]);
  const [balance, setBalance] = useState<{ totalDebit: number; totalCredit: number; balance: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadContacts = useCallback(async () => {
    try {
      const c = await khataApi.getCustomers();
      setContacts(Array.isArray(c) ? c : []);
    } catch {
      setContacts([]);
    }
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const [s, l] = await Promise.all([khataApi.getSummary(), khataApi.getLedger()]);
      setSummary(Array.isArray(s) ? s : []);
      setAllLedger(Array.isArray(l) ? l : []);
      setError(null);
    } catch (e: any) {
      setError(e?.error || e?.message || 'Could not load the khata.');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadSelected = useCallback(async (id: string | null) => {
    if (!id) {
      setLedger([]);
      setBalance(null);
      return;
    }
    const [l, b] = await Promise.all([khataApi.getLedger(id).catch(() => []), khataApi.getCustomerSummary(id).catch(() => null)]);
    setLedger(Array.isArray(l) ? l : []);
    setBalance(b ?? null);
  }, []);

  useEffect(() => {
    void loadAll();
    void loadContacts();
  }, [loadAll, loadContacts]);

  useEffect(() => {
    void loadSelected(selectedId);
  }, [selectedId, loadSelected]);

  const refresh = useCallback(async () => {
    await Promise.all([loadAll(), loadContacts(), loadSelected(selectedId)]);
  }, [loadAll, loadContacts, loadSelected, selectedId]);

  return { summary, allLedger, contacts, ledger, balance, loading, error, refresh };
}
