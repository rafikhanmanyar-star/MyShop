import React from 'react';
import Badge from '../../../components/ui/Badge';
import Card from '../../../components/ui/Card';
import type { ApprovalKey, Approvals } from '../../../shared/settingsAccess';
import { APPROVAL_ENFORCEMENT } from '../../../shared/settingsAccess';
import { Notice } from '../SettingsKit';

const ROWS: { key: ApprovalKey; title: string; body: string; notYet: string }[] = [
  {
    key: 'expenses',
    title: 'Cashier expenses need approval',
    body: 'Expenses entered by a cashier stay pending until an owner or accountant approves. Off: they post immediately.',
    notYet: 'Not available yet: cashier expenses post immediately in this version.',
  },
  {
    key: 'corrections',
    title: 'Cashier edits and reversals need approval',
    body: 'A cashier reversing or editing a khata payment needs an owner or accountant to sign at the counter, or the request waits on the Approvals page. Off: the correction posts at once, still with a reason and audit trail.',
    notYet: 'Not available yet: this approval step is not part of this version.',
  },
  {
    key: 'priceOverride',
    title: 'Price override at POS needs approval',
    body: 'Selling below the set price asks for an owner PIN. Off: any cashier can override.',
    notYet: 'Not available yet: price changes at the till do not ask for an owner PIN in this version.',
  },
  {
    key: 'discountsAbovePct',
    title: 'Discounts above 10% need approval',
    body: 'Line or bill discounts over the limit ask for an owner PIN. Off: no limit.',
    notYet: 'Not available yet: discounts do not ask for an owner PIN in this version.',
  },
];

const isOn = (key: ApprovalKey, a: Approvals) => (key === 'discountsAbovePct' ? a.discountsAbovePct != null : a[key] === true);

/**
 * Approvals (brief §5.13, prototype `approvalsCard`). Owner decision Q2: each switch is shown but
 * cannot be turned on until the WP that enforces it ships; the server refuses as well.
 */
export default function ApprovalsCard({
  approvals,
  enforcement = APPROVAL_ENFORCEMENT,
  onChange,
  readOnly,
}: {
  approvals: Approvals;
  enforcement?: Record<ApprovalKey, { enforcedBy: string; enforced: boolean }>;
  onChange: (next: Approvals) => void;
  readOnly: boolean;
}) {
  return (
    <Card title={<>Approvals <span className="ml-2 text-xs font-normal text-fg-subtle">who needs a second pair of eyes</span></>} className="mt-3.5 max-w-[820px]">
      <div className="-mt-1">
        {ROWS.map(({ key, title, body, notYet }) => {
          const on = isOn(key, approvals);
          const e = enforcement[key];
          const locked = readOnly || (!e.enforced && !on);
          return (
            <label
              key={key}
              className={`flex items-start gap-2.5 border-b border-border py-2 ${locked ? 'cursor-not-allowed' : 'cursor-pointer'}`}
            >
              <input
                type="checkbox"
                className="mt-[3px] size-4 shrink-0 accent-[var(--brand)] dark:[color-scheme:dark]"
                checked={on}
                disabled={locked}
                aria-describedby={`appr-${key}-note`}
                onChange={(ev) => {
                  if (locked) return; // never enable a switch whose enforcement has not shipped
                  onChange({ ...approvals, [key]: key === 'discountsAbovePct' ? (ev.target.checked ? 10 : null) : ev.target.checked });
                }}
              />
              <div className="min-w-0 flex-1">
                <b className={`text-sm ${locked ? 'text-fg-muted' : ''}`}>{title}</b>
                <div className="text-xs text-fg-muted">{body}</div>
                {!e.enforced && (
                  <div id={`appr-${key}-note`} data-owner={e.enforcedBy} className="mt-0.5 text-caption text-fg-subtle">
                    {notYet}
                  </div>
                )}
              </div>
              <Badge tone={on ? 'ok' : 'muted'} className="ml-auto shrink-0">
                {on ? 'On' : 'Off'}
              </Badge>
            </label>
          );
        })}
        <Notice className="mt-2.5">
          Owners and accountants are never asked for approval on their own entries. In a one-person shop leave all four off.
        </Notice>
      </div>
    </Card>
  );
}
