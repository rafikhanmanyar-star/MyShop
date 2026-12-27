import React from 'react';
import Modal from '../ui/Modal';

/** `?` overlay: global keys plus the POS key map as it exists today (WP-08 extends it). */
const GROUPS: { title: string; keys: [string, string][] }[] = [
  {
    title: 'Anywhere',
    keys: [
      ['Ctrl K', 'Search pages and actions'],
      ['?', 'Show this list'],
      ['Ctrl B', 'Collapse or expand the sidebar'],
      ['F1', 'Go to POS (focus the scan box when already there)'],
      ['Esc', 'Close dialog or menu'],
    ],
  },
  {
    title: 'POS',
    keys: [
      ['F1', 'Search / scan'],
      ['F4', 'Hold sale'],
      ['F6', 'Customer'],
      ['F8', 'On Khata'],
      ['F10', 'Cash'],
      ['F11', 'Clear cart'],
      ['F12', 'Complete sale'],
      ['Ctrl G', 'Picture tiles'],
      ['Del', 'Remove last line'],
      ['Esc', 'Close tender / clear search'],
    ],
  },
];

export default function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal isOpen={open} onClose={onClose} title="Keyboard shortcuts" size="md">
      <div className="grid gap-6 sm:grid-cols-2">
        {GROUPS.map((g) => (
          <section key={g.title} aria-label={g.title}>
            <h3 className="mb-2 text-sm font-semibold text-fg">{g.title}</h3>
            <dl className="space-y-1.5">
              {g.keys.map(([key, what]) => (
                <div key={`${g.title}-${key}`} className="flex items-center justify-between gap-4 text-sm">
                  <dt className="text-fg-muted">{what}</dt>
                  <dd>
                    <kbd>{key}</kbd>
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Modal>
  );
}
