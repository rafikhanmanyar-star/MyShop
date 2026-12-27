import React, { useEffect, useId, useRef, useState } from 'react';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Chip from '../ui/Chip';
import { shopApi } from '../../services/shopApi';
import { createCategoryOfflineFirst } from '../../services/categorySyncService';
import { isCloud } from '../../config/edition';
import { useToast } from '../ui/Toast';
import { findNode, type CategoryNode, type CategoryRecord } from './categoryTree';
import { notifyCategoriesChanged } from './useCategoryTree';

/**
 * WP-20 — create / edit a product category (prototype v11 captures c03 new main, c04 new sub, c05 edit).
 * `kind: 'any'` is the shared picker's "+ New category…": the same dialog with a Main category select whose
 * first option makes it a main category. On save it returns the new id to the caller.
 */
export type CategoryDialogKind = 'main' | 'sub' | 'edit' | 'any';

interface Props {
  open: boolean;
  kind: CategoryDialogKind;
  tree: CategoryNode[];
  /** Parent for `sub` / default parent for `any`; the category being edited for `edit`. */
  targetId?: string | null;
  onClose: () => void;
  /** New or edited id, and the main it sits under (null for a main category). */
  onSaved?: (id: string, parentId: string | null) => void;
}

export default function CategoryDialog({ open, kind, tree, targetId, onClose, onSaved }: Props) {
  const toast = useToast();
  const nameRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const nameId = useId();
  const parentId = useId();
  const cloud = isCloud();
  const editing = kind === 'edit' && targetId ? findNode(tree, targetId) : null;
  const editingRecord: CategoryRecord | null = editing?.node ?? null;
  const [name, setName] = useState('');
  const [parent, setParent] = useState<string>('');
  const [icon, setIcon] = useState<string | null>(null);
  const [showOn, setShowOn] = useState({ pos: true, reports: true, mobile: cloud });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setBusy(false);
    if (editingRecord) {
      setName(editingRecord.name);
      setParent(editing?.isSub ? editing.main.id : '');
      setIcon(editingRecord.mobile_icon_url ?? null);
      setShowOn({
        pos: editingRecord.show_on_pos !== false,
        reports: editingRecord.show_on_reports !== false,
        mobile: editingRecord.show_on_mobile !== false,
      });
    } else {
      setName('');
      const main = targetId ? findNode(tree, targetId)?.main.id ?? '' : '';
      setParent(kind === 'main' ? '' : main);
      setIcon(null);
      setShowOn({ pos: true, reports: true, mobile: cloud });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, kind, targetId]);

  const title =
    kind === 'main'
      ? 'New main category'
      : kind === 'sub'
        ? `New sub-category under ${findNode(tree, targetId ?? '')?.main.name ?? ''}`
        : kind === 'edit'
          ? `Edit ${editing ? (editing.isSub ? `${editing.main.name} › ${editing.node.name}` : editing.node.name) : ''}`
          : 'New category';

  const showParent = kind === 'sub' || kind === 'any' || (kind === 'edit' && editing?.isSub);
  const mains = tree.filter((m) => m.id !== editingRecord?.id);

  const upload = async (file: File | undefined) => {
    if (!file) return;
    try {
      setBusy(true);
      const { imageUrl } = await shopApi.uploadCategoryIcon(file);
      setIcon(imageUrl);
    } catch (e: any) {
      setError(e?.error || e?.message || 'Could not upload the image.');
    } finally {
      setBusy(false);
    }
  };

  const save = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Enter a name.');
      nameRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    const showOnBody = cloud ? showOn : { pos: showOn.pos, reports: showOn.reports };
    try {
      let id: string;
      if (editingRecord) {
        await shopApi.updateShopCategory(editingRecord.id, {
          name: trimmed,
          ...(editing?.isSub ? { parentId: parent } : {}),
          mobileIconUrl: icon,
          showOn: showOnBody,
        });
        id = editingRecord.id;
        toast.success('Category saved');
      } else {
        const created = await createCategoryOfflineFirst(trimmed, parent || null);
        id = created.id ?? created.localId ?? '';
        const nonDefault = icon || !showOn.pos || !showOn.reports || (cloud && !showOn.mobile);
        if (created.synced && id && nonDefault) {
          await shopApi.updateShopCategory(id, { mobileIconUrl: icon, showOn: showOnBody });
        }
        toast.success(created.synced ? `Category “${trimmed}” created` : `Category “${trimmed}” saved offline — syncs when online`);
      }
      notifyCategoriesChanged();
      onSaved?.(id, parent || null);
      onClose();
    } catch (err: any) {
      setError(err?.error || err?.message || 'Could not save the category.');
      setBusy(false);
    }
  };

  return (
    <Modal isOpen={open} onClose={onClose} title={title} size="sm" hideClose initialFocusRef={nameRef}>
      <form className="grid gap-3.5" onSubmit={save}>
        <div className="flex flex-col gap-[5px]">
          <label htmlFor={nameId} className="text-meta font-medium text-fg-muted">
            Name
          </label>
          <input
            id={nameId}
            ref={nameRef}
            className="input"
            value={name}
            maxLength={80}
            placeholder="e.g. Baby care"
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        {showParent && (
          <div className="flex flex-col gap-[5px]">
            <label htmlFor={parentId} className="text-meta font-medium text-fg-muted">
              Main category
            </label>
            <select id={parentId} className="input" value={parent} onChange={(e) => setParent(e.target.value)}>
              {kind === 'any' && <option value="">— None: this is a main category</option>}
              {mains.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="grid gap-3.5 sm:grid-cols-2">
          <div className="flex flex-col gap-[5px]">
            <span className="text-meta font-medium text-fg-muted">
              Icon <span className="text-fg-subtle">(POS tiles{cloud ? ', mobile app' : ''})</span>
            </span>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
              {icon && <img src={icon} alt="" className="size-8 rounded-[7px] border border-border object-cover" />}
              <Button type="button" variant="secondary" disabled={busy} onClick={() => fileRef.current?.click()}>
                {icon ? 'Replace image…' : 'Upload square image…'}
              </Button>
              <span className="whitespace-nowrap text-xs text-fg-subtle">WebP, 256×256</span>
              <input
                ref={fileRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,image/gif"
                className="hidden"
                tabIndex={-1}
                aria-hidden
                onChange={(e) => {
                  void upload(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
            </div>
          </div>
          <div className="flex flex-col gap-[5px]">
            <span className="text-meta font-medium text-fg-muted" id={`${nameId}-show`}>
              Show on
            </span>
            <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby={`${nameId}-show`}>
              <Chip selected={showOn.pos} onToggle={() => setShowOn((s) => ({ ...s, pos: !s.pos }))}>
                POS tiles
              </Chip>
              <Chip selected={showOn.reports} onToggle={() => setShowOn((s) => ({ ...s, reports: !s.reports }))}>
                Reports
              </Chip>
              {cloud && (
                <Chip selected={showOn.mobile} onToggle={() => setShowOn((s) => ({ ...s, mobile: !s.mobile }))}>
                  Mobile app
                </Chip>
              )}
            </div>
          </div>
        </div>
        {error && (
          <div role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-meta text-danger">
            {error}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            {editingRecord ? 'Save' : 'Create'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
