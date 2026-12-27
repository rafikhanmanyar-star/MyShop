import { useCallback, useEffect, useState } from 'react';
import { canReachServer } from '../config/connectivity';
import { accountingApi } from '../services/shopApi';
import { shopApi } from '../services/shopApi';
import { getTenantId } from '../services/posOfflineDb';
import {
  filterPayFromChartAccounts,
  pickDefaultPayFromAccountId,
  type PayFromAccountOption,
} from '../utils/payFromAccounts';

/**
 * The till keeps the last pay-from list it loaded (per shop), so a till that opens Sell or reloads while the MyShop
 * service is unreachable can still take a cash sale offline (UAT F17: it showed "No payment account" and "Set up cash
 * or bank accounts"). The kept list is used only when the service cannot be reached, never instead of a real answer.
 */
const cacheKey = () => `myshop:payFromAccounts:v1:${getTenantId() ?? 'none'}`;
function readCached(): PayFromAccountOption[] | null {
  try {
    const raw = localStorage.getItem(cacheKey());
    const list = raw ? JSON.parse(raw) : null;
    return Array.isArray(list) && list.length > 0 ? list : null;
  } catch {
    return null;
  }
}
function writeCached(list: PayFromAccountOption[]) {
  try {
    localStorage.setItem(cacheKey(), JSON.stringify(list));
  } catch {
    /* storage unavailable: the till works online as before */
  }
}
const unreachable = (e: any) =>
  !!e?.connectivity || e?.status === 0 || e instanceof TypeError || !canReachServer();

export function usePayFromAccounts() {
  const [payFromAccounts, setPayFromAccounts] = useState<PayFromAccountOption[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      let offline = false;
      const soft = (e: any) => {
        if (unreachable(e)) offline = true;
        return [];
      };
      const [coa, banks] = await Promise.all([
        // Pay-from candidates (Asset accounts, no balances): allowed for cashiers, unlike the full chart.
        accountingApi.getPayFromAccounts().catch(soft),
        shopApi.getBankAccounts(true).catch(soft),
      ]);
      const linkedChartIds = (Array.isArray(banks) ? banks : [])
        .map((b: any) => b.chart_account_id ?? b.chartAccountId)
        .filter((id: unknown): id is string => Boolean(id));
      let list = filterPayFromChartAccounts(Array.isArray(coa) ? coa : [], linkedChartIds);
      if (list.length > 0 && !offline) writeCached(list);
      else if (offline) list = readCached() ?? list;
      setPayFromAccounts(list);
      return list;
    } catch {
      const cached = readCached() ?? [];
      setPayFromAccounts(cached);
      return cached;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return {
    payFromAccounts,
    loading,
    reload: load,
    pickDefaultId: () => pickDefaultPayFromAccountId(payFromAccounts),
  };
}
