import stickerFont from '@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2?inline';
import React, { useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import Button from '../../../components/ui/Button';
import Card from '../../../components/ui/Card';
import { useToast } from '../../../components/ui/Toast';
import { Field } from '../SettingsKit';
import type { MobileCardProps } from './MobileFormTypes';
import { DEFAULT_PRIMARY } from './MobileFormTypes';

export interface BranchOption {
  id: string;
  name: string;
  code?: string;
}

export type QrState = { slug: string; url: string } | 'loading' | 'error';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);

/** Opens the printable counter sticker (same layout as before: shop name, QR, "Scan to order online", URL). */
function printSticker(svg: SVGElement, url: string, shopName: string, brandColor: string) {
  const svgData = new XMLSerializer().serializeToString(svg);
  const svgBase64 = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svgData)));
  const w = window.open('', '_blank', 'width=400,height=600');
  if (!w) return false;
  w.document.write(`<!DOCTYPE html><html><head><title>QR Sticker - ${esc(shopName)}</title><style>
    @font-face {font-family: 'Plus Jakarta Sans';src:url('${stickerFont}') format('woff2');font-weight:200 800;}
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family:'Plus Jakarta Sans', sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; background: #f8f9fa; }
    .sticker { width: 80mm; padding: 6mm; background: white; border-radius: 4mm; text-align: center; border: 0.3mm dashed #ccc; }
    .sticker h2 { font-size: 16pt; font-weight: 800; margin-bottom: 3mm; color: ${esc(brandColor)}; }
    .sticker img { width: 50mm; height: 50mm; margin: 3mm auto; display: block; }
    .sticker .scan-text { font-size: 11pt; font-weight: 600; color: #333; margin: 2mm 0; }
    .sticker .url { font-size: 7pt; color: #999; word-break: break-all; margin-top: 2mm; }
    @media print { body { background: none; } .sticker { border: none; page-break-inside: avoid; } }
  </style></head><body><div class="sticker"><h2>${esc(shopName)}</h2><img src="${svgBase64}" alt="QR Code" />
  <p class="scan-text">&#128241; Scan to Order Online</p><p class="url">${esc(url)}</p></div>
  <script>setTimeout(() => { window.print(); }, 500);</script></body></html>`);
  w.document.close();
  return true;
}

/** Shop access: QR code for the counter, branch that receives the orders, public shop URL. */
export default function MobileShopAccess({
  branding,
  qr,
  branches,
  branchId,
  branchLocked,
  readOnly,
  onBranch,
  onBranding,
  onRetryQr,
  slugLocked = false,
}: MobileCardProps & {
  /** Review E-3: Cloud shop links are permanent. */
  slugLocked?: boolean;
  qr: QrState;
  branches: BranchOption[];
  branchId: string;
  /** Unsaved changes: switching branch would load another branch's branding over them. */
  branchLocked: boolean;
  onBranch: (id: string) => void;
  onRetryQr: () => void;
}) {
  const toast = useToast();
  const qrRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const ready = typeof qr === 'object';

  const urlPrefix = (() => {
    if (!ready) return '';
    try {
      return `${new URL(qr.url).host}/`;
    } catch {
      return '';
    }
  })();

  const copy = () => {
    if (!ready) return;
    void navigator.clipboard?.writeText(qr.url);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const print = () => {
    const svg = qrRef.current?.querySelector('svg');
    if (!svg || !ready) return;
    const ok = printSticker(svg, qr.url, branding.company_name || 'Our Shop', branding.brand_color || DEFAULT_PRIMARY);
    if (!ok) toast.error('Could not open the sticker. Allow pop-ups for MyShop and try again.');
  };

  return (
    <Card title="Shop access" subtitle="QR code for the counter, the branch that gets the orders, and the shop link">
      <div className="grid gap-3.5">
        <div className="flex flex-col gap-3 border-b border-border pb-3.5 sm:flex-row sm:items-center">
          <div ref={qrRef} className="flex size-[124px] shrink-0 items-center justify-center rounded-md border border-border bg-white p-2">
            {ready ? (
              <QRCodeSVG value={qr.url} size={108} level="H" includeMargin={false} bgColor="#FFFFFF" fgColor="#0f172a" />
            ) : (
              <span className="text-center text-caption text-fg-subtle">{qr === 'loading' ? 'Loading QR code…' : 'No QR code'}</span>
            )}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            {ready && <div className="truncate font-mono text-caption text-fg-muted">{qr.url}</div>}
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="primary" disabled={!ready} onClick={print}>
                Print sticker
              </Button>
              <Button type="button" size="sm" variant="secondary" disabled={!ready} onClick={copy}>
                {copied ? 'Copied' : 'Copy link'}
              </Button>
              {qr === 'error' && (
                <Button type="button" size="sm" variant="secondary" onClick={onRetryQr}>
                  Retry
                </Button>
              )}
            </div>
            {qr === 'error' && <div className="text-caption text-danger">Could not load the QR code.</div>}
          </div>
        </div>
        <Field
          label="Branch (QR and orders)"
          htmlFor="mobile-branding-branch"
          hint={
            branchLocked
              ? 'Save or discard your changes before choosing another branch.'
              : [branding.branch_name, branding.branch_location].filter(Boolean).join(' · ') || undefined
          }
        >
          <select id="mobile-branding-branch" className="input" value={branchId} disabled={branchLocked} onChange={(e) => onBranch(e.target.value)}>
            <option value="">Default (first branch)</option>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
                {b.code ? ` (${b.code})` : ''}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Shop URL" htmlFor="mobile-branding-shop-slug" hint={slugLocked ? "The shop link is permanent in MyShop Cloud. Orders from it go to the chosen branch's POS." : "Orders from this link go to the chosen branch's POS."}>
          <div className="flex overflow-hidden rounded-md border border-border-input bg-surface-1 focus-within:border-brand">
            {urlPrefix && <span className="shrink-0 border-r border-border bg-surface-2 px-2.5 py-2 text-caption text-fg-muted">{urlPrefix}</span>}
            <input
              id="mobile-branding-shop-slug"
              type="text"
              className="min-w-0 flex-1 border-0 bg-transparent px-2.5 py-2 font-mono text-sm text-fg outline-none"
              value={branding.slug || ''}
              placeholder="your-shop-slug"
              disabled={readOnly || slugLocked}
              onChange={(e) => onBranding({ slug: e.target.value })}
            />
          </div>
        </Field>
      </div>
    </Card>
  );
}
