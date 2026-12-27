export type LedgerSourceFilter = 'all' | 'POS' | 'MobileApp' | 'Manual' | 'Hybrid';

export interface JournalLineRow {
  id?: string;
  accountId: string;
  accountName: string;
  accountCode: string;
  accountType?: string;
  debit: number;
  credit: number;
}

/** Journal entry shape from paginated ledger API */
export interface LedgerJournalEntry {
  id: string;
  date: string;
  reference: string;
  description?: string | null;
  status?: string | null;
  sourceModule?: string | null;
  selectedLine?:{debit:number;credit:number;opening:number;closing:number};
  orderRef?: string;
  sourceId?: string | null;
  createdAt?: string | null;
  lines: JournalLineRow[];
}

export type LedgerSortId = 'date-desc' | 'date-asc' | 'reference-asc' | 'debit-desc';
