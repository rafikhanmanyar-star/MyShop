import type { BadgeTone } from '../../../components/ui/Badge';

/** Payload of the desktop updater's `update-status` event (electron/main.js `sendUpdateStatus`). */
export interface UpdatePayload {
  status: string;
  message?: string;
  version?: string;
  percent?: number;
}

export type UpdateState = 'none' | 'checking' | 'available' | 'downloading' | 'ready' | 'error';

/** Maps updater events onto the prototype's four update states (plus checking and error). */
export function updateView(p: UpdatePayload | null): { state: UpdateState; badge: string; tone: BadgeTone; percent: number } {
  const percent = Math.round(Math.min(100, Math.max(0, p?.percent ?? 0)));
  switch (p?.status) {
    case 'checking':
      return { state: 'checking', badge: 'Checking…', tone: 'muted', percent };
    case 'available':
      return { state: 'available', badge: `${p.version ?? 'Update'} available`, tone: 'info', percent };
    case 'downloading':
      return { state: 'downloading', badge: 'Downloading…', tone: 'warn', percent };
    case 'downloaded':
    case 'downloaded-later':
      return { state: 'ready', badge: 'Ready to install', tone: 'ok', percent: 100 };
    case 'error':
    case 'unavailable':
      return { state: 'error', badge: p.status === 'unavailable' ? 'Not available' : 'Check failed', tone: 'warn', percent };
    case 'not-available':
      return { state: 'none', badge: 'Up to date', tone: 'ok', percent };
    default:
      // No answer from the updater yet: do not claim the app is up to date.
      return { state: 'none', badge: 'Not checked yet', tone: 'muted', percent };
  }
}
