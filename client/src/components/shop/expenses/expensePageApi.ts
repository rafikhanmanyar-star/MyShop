/**
 * Expense page calls that shopApi does not wrap yet. Existing server endpoints only
 * (server/api/routes/expenses.ts): GET /shop/expenses/recurring/list, POST /shop/expenses/recurring.
 */
import { apiClient } from '../../../services/apiClient';

export interface RecurringExpense {
  id: string;
  categoryId: string;
  categoryName: string;
  amount: number;
  frequency: 'weekly' | 'monthly' | 'yearly' | string;
  nextRunDate: string;
  autoGenerate: boolean;
  ended?: boolean; endDay?: string;
  lastGeneratedAt: string | null;
  payeeName: string | null;
  paymentAccountId: string | null;
  paymentMethod: string | null;
  description: string | null;
}

export const recurringApi = {
  change: (x:object)=>apiClient.post('/shop/expenses/recurring/change', {...x,confirmed:true}),
  list: () => apiClient.get<RecurringExpense[]>('/shop/expenses/recurring/list'),
  /** A reminder only: `autoGenerate: false` so nothing posts until someone confirms it as an expense. */
  create: (data: { categoryId: string; amount: number; frequency: 'weekly' | 'monthly' | 'yearly'; nextRunDate: string; description?: string; payeeName?: string }) =>
    apiClient.post<{ id: string }>('/shop/expenses/recurring', { ...data, autoGenerate: false }),
};

/** Local calendar date YYYY-MM-DD. */
export const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** First and last day of the month `offset` months from now (0 = this month). */
export const monthRange = (offset = 0) => {
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth() + offset, 1);
  const to = new Date(now.getFullYear(), now.getMonth() + offset + 1, 0);
  return { from: ymd(from), to: ymd(to), label: from.toLocaleDateString(undefined, { month: 'long' }) };
};

export const money = (n: number) => Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 2 });
export const shortMoney = (n: number) => (Math.abs(n) >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(Math.round(n)));

export const frequencyLabel = (f: string) => (f === 'weekly' ? 'Week' : f === 'yearly' ? 'Year' : f === 'monthly' ? 'Month' : f);
