import React from 'react';
import Card from '../../../components/ui/Card';
import { CheckRow, Field } from '../SettingsKit';
import type { MobileSettingsCardProps } from './MobileFormTypes';

function NumberField({
  id,
  label,
  value,
  suffix,
  hint,
  readOnly,
  min,
  max,
  placeholder,
  onChange,
}: {
  id: string;
  label: string;
  value: number | string;
  suffix?: string;
  hint?: string;
  readOnly: boolean;
  min?: number;
  max?: number;
  placeholder?: string;
  onChange: (raw: string) => void;
}) {
  return (
    <Field label={label} htmlFor={id} hint={hint}>
      <div className="relative">
        <input
          id={id}
          type="number"
          min={min}
          max={max}
          className={`input tabular-nums ${suffix ? 'pr-12' : ''}`}
          value={value}
          placeholder={placeholder}
          disabled={readOnly}
          onChange={(e) => onChange(e.target.value)}
        />
        {suffix && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-caption text-fg-subtle">{suffix}</span>}
      </div>
    </Field>
  );
}

/** Fees & timing: minimum order, delivery fee, free-delivery threshold, ETA, pending hold, order hours. */
export function MobileFeesTiming({ settings: s, readOnly, onSettings, hybrid=false }: MobileSettingsCardProps&{hybrid?:boolean}) {
  return (
    <Card title="Fees & timing" subtitle="What an order costs and when orders are accepted">
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <NumberField
          id="mobile-order-min"
          label="Minimum order"
          value={s.minimum_order_amount ?? 0}
          readOnly={readOnly}
          onChange={(v) => onSettings({ minimum_order_amount: parseFloat(v) })}
        />
        <NumberField
          id="mobile-order-delivery-fee"
          label="Delivery fee"
          value={s.delivery_fee ?? 0}
          readOnly={readOnly}
          onChange={(v) => onSettings({ delivery_fee: parseFloat(v) })}
        />
        <NumberField
          id="mobile-order-free-threshold"
          label="Free delivery above"
          value={s.free_delivery_above ?? ''}
          placeholder="No free delivery"
          readOnly={readOnly}
          onChange={(v) => onSettings({ free_delivery_above: v ? parseFloat(v) : null })}
        />
        <NumberField
          id="mobile-order-est-mins"
          label="Estimated delivery time"
          value={s.estimated_delivery_minutes ?? 45}
          min={1}
          suffix="min"
          readOnly={readOnly}
          onChange={(v) => onSettings({ estimated_delivery_minutes: parseInt(v, 10) || 0 })}
        />
        {!hybrid&&<>
        <NumberField
          id="mobile-pending-reservation-ttl"
          label="Pending hold timeout"
          value={s.pending_reservation_ttl_minutes ?? 30}
          min={5}
          max={10080}
          suffix="min"
          hint="Orders nobody confirms are cancelled after this time and their stock is released (5–10080)."
          readOnly={readOnly}
          onChange={(v) => onSettings({ pending_reservation_ttl_minutes: parseInt(v, 10) || 30 })}
        />
        <div className="hidden sm:block" />
        <Field label="Accept orders from" htmlFor="mobile-order-from">
          <input
            id="mobile-order-from"
            type="time"
            className="input tabular-nums"
            value={s.order_acceptance_start || '09:00'}
            disabled={readOnly}
            onChange={(e) => onSettings({ order_acceptance_start: e.target.value })}
          />
        </Field>
        <Field label="Orders until" htmlFor="mobile-order-until">
          <input
            id="mobile-order-until"
            type="time"
            className="input tabular-nums"
            value={s.order_acceptance_end || '22:00'}
            disabled={readOnly}
            onChange={(e) => onSettings({ order_acceptance_end: e.target.value })}
          />
        </Field>
        </>}
      </div>
    </Card>
  );
}

const RIDER_MODES = [
  { id: 'auto' as const, title: 'Automatic', sub: 'The nearest rider is told about the order' },
  { id: 'manual' as const, title: 'Manual', sub: 'You assign each delivery' },
  { id: 'third_party' as const, title: 'Third party', sub: 'Outside couriers deliver' },
];

/** How deliveries are given to riders. */
export function MobileRiderAssignment({ settings: s, readOnly, onSettings }: MobileSettingsCardProps) {
  const mode = s.rider_assignment_mode || 'auto';
  return (
    <Card title="Rider assignment" subtitle="How deliveries are given to riders" className="self-start">
      <div role="radiogroup" aria-label="Rider assignment" className="grid gap-2">
        {RIDER_MODES.map((o) => (
          <label
            key={o.id}
            className={`flex gap-2.5 rounded-md border px-3 py-2.5 ${mode === o.id ? 'border-brand bg-brand-soft' : 'border-border bg-surface-1'} ${
              readOnly ? 'cursor-not-allowed' : 'cursor-pointer hover:border-border-strong'
            }`}
          >
            <input
              type="radio"
              name="rider_mode_settings"
              className="mt-0.5 size-4 shrink-0 accent-[var(--brand)] dark:[color-scheme:dark]"
              checked={mode === o.id}
              disabled={readOnly}
              onChange={() => onSettings({ rider_assignment_mode: o.id })}
            />
            <span>
              <span className={`block text-xs font-semibold ${mode === o.id ? 'text-brand-soft-fg' : 'text-fg'}`}>{o.title}</span>
              <span className="block text-caption text-fg-muted">{o.sub}</span>
            </span>
          </label>
        ))}
      </div>
    </Card>
  );
}

/** SMS code at sign-up (Twilio). The stored auth token is never shown; a new one replaces it. */
export function MobileSmsVerification({
  settings: s,
  authDraft,
  readOnly,
  onSettings,
  onAuthDraft,
}: MobileSettingsCardProps & { authDraft: string; onAuthDraft: (v: string) => void }) {
  return (
    <Card title="SMS code at sign-up (Twilio)" subtitle="Customers get a one-time code by SMS when they register">
      <div className="grid gap-3.5">
        <CheckRow checked={!!s.signup_otp_enabled} disabled={readOnly} onChange={(val) => onSettings({ signup_otp_enabled: val })}>
          Require an SMS code for new registrations
        </CheckRow>
        <div className="grid grid-cols-1 gap-3.5 min-[901px]:grid-cols-2">
          <Field label="Account SID" htmlFor="twilio-account-sid">
            <input
              id="twilio-account-sid"
              type="text"
              autoComplete="off"
              className="input font-mono"
              value={s.twilio_account_sid ?? ''}
              placeholder="ACxxxxxxxx…"
              disabled={readOnly}
              onChange={(e) => onSettings({ twilio_account_sid: e.target.value })}
            />
          </Field>
          <Field
            label={s.twilio_auth_token_set ? 'Auth token (saved)' : 'Auth token'}
            htmlFor="twilio-auth-token"
            hint={
              !readOnly && (
                <button
                  type="button"
                  className="font-medium text-danger hover:underline"
                  onClick={() => {
                    onAuthDraft('');
                    onSettings({ twilio_auth_token: '' });
                  }}
                >
                  Clear stored auth token
                </button>
              )
            }
          >
            <input
              id="twilio-auth-token"
              type="password"
              autoComplete="new-password"
              className="input font-mono"
              value={authDraft}
              placeholder={s.twilio_auth_token_set ? 'Leave blank to keep the saved token' : 'Paste the auth token'}
              disabled={readOnly}
              onChange={(e) => onAuthDraft(e.target.value)}
            />
          </Field>
          <Field label="Messaging Service SID (optional)" htmlFor="twilio-ms-sid">
            <input
              id="twilio-ms-sid"
              type="text"
              className="input font-mono"
              value={s.twilio_messaging_service_sid ?? ''}
              placeholder="MGxxxxxxxx…"
              disabled={readOnly}
              onChange={(e) => onSettings({ twilio_messaging_service_sid: e.target.value })}
            />
          </Field>
          <Field label="From number (if no Messaging Service)" htmlFor="twilio-from" hint="International format, for example +923001234567">
            <input
              id="twilio-from"
              type="text"
              className="input font-mono"
              value={s.twilio_from_number ?? ''}
              placeholder="+923001234567"
              disabled={readOnly}
              onChange={(e) => onSettings({ twilio_from_number: e.target.value })}
            />
          </Field>
        </div>
        <p className="text-caption text-fg-subtle">
          The code is only sent when this is on and the Account SID, the auth token and either a Messaging Service SID or a From number are
          set. A Twilio trial account must first{' '}
          <a
            href="https://console.twilio.com/us1/develop/phone-numbers/manage/verified"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-brand hover:underline"
          >
            verify each customer number
          </a>{' '}
          before SMS arrive.
        </p>
      </div>
    </Card>
  );
}
