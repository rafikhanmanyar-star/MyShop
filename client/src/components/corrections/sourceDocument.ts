/**
 * System journals (posted by a document) are read-only in Accounting (WP-17 owner decision 9); this is where
 * their source document can be viewed. Mirrors server `isSystemJournal` in accountingService.ts.
 */
export function isSystemJournal(sourceModule: string | null | undefined): boolean {
  return sourceModule != null && sourceModule !== '' && sourceModule !== 'Manual';
}

export function sourceDocumentLink(sourceModule: string | null | undefined, sourceId: string | null | undefined): { to: string; label: string } | null {
  if (!isSystemJournal(sourceModule)) return null;
  const id = sourceId ? encodeURIComponent(sourceId) : '';
  switch (sourceModule) {
    case 'Purchases':
      return { to: id ? `/accounting/source/purchases/${id}` : '/procurement', label: 'Open source document' };
    case 'Expense':
      return { to: id ? `/accounting/source/expense/${id}` : '/expenses', label: 'Open source document' };
    case 'Khata':
      return { to: id ? `/accounting/source/khata_payment/${id}` : '/khata', label: 'Open source document' };
    case 'Hybrid':
      return {to:'/sales-returns?hybrid='+id,label:'Find related Hybrid invoice'};
    case 'POS':
      return { to: id ? `/accounting/source/sale/${id}` : '/sales-returns', label: 'Open source document' };
    case 'SALES_RETURN':
      return { to: id ? `/accounting/source/sales_return/${id}` : '/sales-returns', label: 'Open source document' };
    case 'ShiftClose':
      return { to: '/shifts', label: 'Open shifts' };
    default:
      return { to: '/sales-returns', label: 'Open Sales & Returns' };
  }
}
