import {hybrid} from '../../lib/hybrid';
import { useState } from 'react';
import type { DeliveryProofPayload } from '../../api';

type Props = {
  expectedCod: number;
  isCod: boolean;
  onClose: () => void;
  onConfirm: (payload: DeliveryProofPayload) => void;
  busy: boolean;
};

export function DeliveryProofSheet({ expectedCod, isCod, onClose, onConfirm, busy }: Props) {
  const [proofType, setProofType] = useState<'otp' | 'photo' | 'signature'>('otp');
  const [proofData, setProofData] = useState('');
  const [codCollected, setCodCollected] = useState('');
  // UAT25 D-05: Cloud deliveries need the customer's 8-digit code too (checked by the server), like Hybrid.
  const ready = /^\d{8}$/.test(proofData) && (!isCod || (/^\d+(\.\d{1,2})?$/.test(codCollected) &&
    Number.isSafeInteger(Math.round(Number(codCollected) * 100))));

  const difference=Math.round(Number(codCollected)*100)-Math.round(expectedCod*100);
  const submit = () => {
    if (!ready) {
      return;
    }
    if(hybrid() && isCod && difference!==0 && !window.confirm('Confirm actual collection of PKR '+Number(codCollected).toFixed(2)+'? The difference will remain under review.'))return;
    onConfirm({
      proofType,
      proofData: proofData.trim() || undefined,
      codCollected: isCod ? Number(codCollected) : undefined,
    });
  };

  return (
    <div className="r-sheet-overlay" role="dialog" aria-modal="true">
      <div className="r-sheet">
        <h2>Confirm delivery</h2>
        <p style={{ color: 'var(--r-muted)', marginTop: 0 }}>Proof of delivery required</p>

        <div className="r-tabs" style={{ marginTop: 12 }}>
          {(['otp'] as const).map((t) => (
            <button
              key={t}
              type="button"
              className={`r-tab ${proofType === t ? 'is-active' : ''}`}
              onClick={() => { if (t !== proofType) setProofData(''); setProofType(t); }}
            >
              {t === 'otp' ? 'OTP' : t === 'photo' ? 'Photo' : 'Signature'}
            </button>
          ))}
        </div>

        <p>Use the customer delivery code. A photo description or typed name cannot verify this handover.</p>
        {proofType === 'otp' ? (
          <div className="r-field">
            <label htmlFor="customer-proof">Customer OTP</label>
            <input
              id="customer-proof" aria-describedby="proof-length"
              inputMode="numeric"
              placeholder="8-digit customer delivery code"
              value={proofData} maxLength={8}
              onChange={(e) => setProofData(e.target.value.replace(/\D/g,'').slice(0,8))}
            />
            {<small id="proof-length" role="status">{proofData.length===8?'Eight digits entered.':'Enter all 8 digits from the customer.'}</small>}
          </div>
        ) : proofType === 'signature' ? (
          <div className="r-field">
            <label>Customer name (signature)</label>
            <input value={proofData} onChange={(e) => setProofData(e.target.value)} placeholder="Signed by…" />
          </div>
        ) : (
          <div className="r-field">
            <label>Photo note / reference</label>
            <input
              value={proofData}
              onChange={(e) => setProofData(e.target.value)}
              placeholder="Describe photo taken at door"
            />
            <input
              type="file"
              accept="image/*"
              capture="environment"
              style={{ marginTop: 8 }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                const r = new FileReader();
                r.onload = () => setProofData(String(r.result || '').slice(0, 50000));
                r.readAsDataURL(f);
              }}
            />
          </div>
        )}

        {isCod ? (
          <div className="r-field">
            <label>COD collected (PKR)</label>
            {hybrid()&&<p aria-live="polite">Expected PKR {Number(expectedCod).toFixed(2)} {codCollected&&Number.isFinite(difference)&&difference!==0&&<> · {difference<0?'Short':'Excess'} PKR {(Math.abs(difference)/100).toFixed(2)} · Review required</>}</p>}
            <input
              inputMode="decimal"
              placeholder={'Expected ' + Number(expectedCod).toFixed(2)}
              value={codCollected}
              onChange={(e) => setCodCollected(e.target.value)}
            />
          </div>
        ) : null}

        <button type="button" className="r-btn r-btn--primary" disabled={busy || !ready} onClick={submit}>
          {busy ? 'Saving…' : 'Complete delivery'}
        </button>
        <button type="button" className="r-btn r-btn--ghost" style={{ marginTop: 8 }} onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}
