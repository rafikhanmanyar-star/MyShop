/**
 * Manual journal entry (Advanced). Same fields, balance check and posting call as before
 * (`postJournalEntry`, sourceModule 'Manual'); only the layout moved here and uses Modern tokens.
 */
import React, { useState } from 'react';
import { useAccounting } from '../../../../context/AccountingContext';
import { ICONS } from '../../../../constants';
import Modal from '../../../ui/Modal';
import Input from '../../../ui/Input';
import Select from '../../../ui/Select';
import Button from '../../../ui/Button';

const blankLine = () => ({ accountId: '', description: '', debit: 0, credit: 0 });
const blank = () => ({
  date: new Date().toISOString().split('T')[0],
  reference: '',
  description: '',
  lines: [blankLine(), blankLine()],
});

export default function ManualJournalModal({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { accounts, postJournalEntry } = useAccounting();
  const [journalData, setJournalData] = useState(blank);

  const handleAddLine = () => setJournalData((prev) => ({ ...prev, lines: [...prev.lines, blankLine()] }));

  const handleLineChange = (index: number, field: string, value: any) => {
    const newLines = [...journalData.lines];
    newLines[index] = { ...newLines[index], [field]: value };
    setJournalData((prev) => ({ ...prev, lines: newLines }));
  };

  const handleRemoveLine = (index: number) => {
    if (journalData.lines.length <= 2) return;
    setJournalData((prev) => ({ ...prev, lines: prev.lines.filter((_, i) => i !== index) }));
  };

  const totalDebit = journalData.lines.reduce((sum, line) => sum + Number(line.debit || 0), 0);
  const totalCredit = journalData.lines.reduce((sum, line) => sum + Number(line.credit || 0), 0);
  const isBalanced = Math.abs(totalDebit - totalCredit) < 0.01 && totalDebit > 0;

  const handlePostJournal = async () => {
    if (!isBalanced) {
      alert('Journal entry must be balanced!');
      return;
    }
    try {
      const ret = await postJournalEntry({
        date: journalData.date,
        reference: journalData.reference,
        description: journalData.description,
        lines: journalData.lines.map((l) => {
          const acc = accounts.find((a) => a.id === l.accountId);
          return {
            accountId: l.accountId,
            accountName: acc ? acc.name : 'Unknown',
            description: l.description || journalData.description,
            debit: Number(l.debit),
            credit: Number(l.credit),
          };
        }),
        sourceModule: 'Manual',
      });
      if (ret && typeof ret === 'object' && 'synced' in ret && !ret.synced) return;
      onClose();
      setJournalData(blank());
    } catch (e) {
      alert('Error posting journal entry');
    }
  };

  const cellInput = 'w-full border-none bg-transparent text-fg focus:ring-0 placeholder:text-fg-subtle';

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="New manual journal entry" size="xl">
      <div className="space-y-6">
        <div className="grid grid-cols-3 gap-4">
          <Input label="Date" type="date" value={journalData.date} onChange={(e) => setJournalData((prev) => ({ ...prev, date: e.target.value }))} />
          <Input
            label="Reference #"
            placeholder="e.g. ADJ-001"
            value={journalData.reference}
            onChange={(e) => setJournalData((prev) => ({ ...prev, reference: e.target.value }))}
          />
          <Input
            label="Description"
            placeholder="Reason for entry..."
            value={journalData.description}
            onChange={(e) => setJournalData((prev) => ({ ...prev, description: e.target.value }))}
          />
        </div>

        <div className="overflow-hidden rounded-xl border border-border bg-surface-2">
          <table className="w-full text-left">
            <thead className="bg-surface-3 text-xs font-semibold uppercase text-fg-muted">
              <tr>
                <th className="w-[30%] px-4 py-3">Account</th>
                <th className="w-[30%] px-4 py-3">Description</th>
                <th className="w-[15%] px-4 py-3 text-right">Debit</th>
                <th className="w-[15%] px-4 py-3 text-right">Credit</th>
                <th className="w-[5%] px-4 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {journalData.lines.map((line, idx) => (
                <tr key={idx}>
                  <td className="px-4 py-2">
                    <Select
                      value={line.accountId}
                      onChange={(e) => handleLineChange(idx, 'accountId', e.target.value)}
                      className="w-full border-none bg-transparent text-xs font-bold focus:ring-0"
                      hideIcon
                    >
                      <option value="">Select Account</option>
                      {accounts.map((acc) => (
                        <option key={acc.id} value={acc.id}>
                          {acc.code} - {acc.name}
                        </option>
                      ))}
                    </Select>
                  </td>
                  <td className="px-4 py-2">
                    <input
                      type="text"
                      placeholder="Line description"
                      className={`${cellInput} text-xs`}
                      value={line.description}
                      onChange={(e) => handleLineChange(idx, 'description', e.target.value)}
                    />
                  </td>
                  <td className="px-4 py-2">
                    <input
                      type="number"
                      aria-label={`Debit line ${idx + 1}`}
                      className={`${cellInput} num text-right text-sm`}
                      value={line.debit}
                      onChange={(e) => handleLineChange(idx, 'debit', e.target.value)}
                      onFocus={(e) => e.target.select()}
                    />
                  </td>
                  <td className="px-4 py-2">
                    <input
                      type="number"
                      aria-label={`Credit line ${idx + 1}`}
                      className={`${cellInput} num text-right text-sm`}
                      value={line.credit}
                      onChange={(e) => handleLineChange(idx, 'credit', e.target.value)}
                      onFocus={(e) => e.target.select()}
                    />
                  </td>
                  <td className="px-4 py-2 text-center">
                    <button
                      type="button"
                      aria-label={`Remove line ${idx + 1}`}
                      onClick={() => handleRemoveLine(idx)}
                      className="text-fg-subtle transition-colors hover:text-danger disabled:opacity-40"
                      disabled={journalData.lines.length <= 2}
                    >
                      {ICONS.x}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot className="border-t border-border bg-surface-2 text-xs font-bold text-fg">
              <tr>
                <td colSpan={2} className="px-4 py-3">
                  <button type="button" onClick={handleAddLine} className="flex items-center gap-1 text-brand hover:underline">
                    {ICONS.plus} Add Line
                  </button>
                </td>
                <td className="num px-4 py-3 text-right">{totalDebit.toFixed(2)}</td>
                <td className="num px-4 py-3 text-right">{totalCredit.toFixed(2)}</td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>

        <div className="flex items-center justify-between">
          <div className={`text-sm font-bold ${isBalanced ? 'text-success' : 'text-danger'}`}>
            {isBalanced ? 'Balanced' : `Unbalanced Difference: ${Math.abs(totalDebit - totalCredit).toFixed(2)}`}
          </div>
          <div className="flex gap-3">
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={handlePostJournal} disabled={!isBalanced || journalData.lines.some((l) => !l.accountId)}>
              Post Journal
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
