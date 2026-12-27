import { useCallback, useEffect, useRef, useState } from 'react';
import type { SettingsSectionId } from '../../shared/settingsAccess';
import { settingsApi, type LockHolder } from './settingsApi';

const MAX_HEARTBEAT_MS = 25_000;
const POLL_BLOCKED_MS = 5_000;
/** An editor with no activity for this long gives the section back, so an abandoned tab cannot hold it. */
export const LOCK_IDLE_MS = 10 * 60_000;

/**
 * free: nobody known to hold it · held: this tab holds it · blocked: someone else holds it ·
 * offline: the server cannot be reached (edits are kept) · idle: released after inactivity (edits kept).
 */
export type SectionLockStatus = 'free' | 'held' | 'blocked' | 'offline' | 'idle';

export interface SectionLock {
  status: SectionLockStatus;
  holder: LockHolder | null;
  /** Takes the lock (first edit, or before saving). Resolves false when someone else holds it. */
  acquire: () => Promise<boolean>;
  release: () => void;
  retry: () => Promise<void>;
}

/**
 * One edit lock per Settings section (WP-10 lock fix). Taken on the first change only, and only when
 * `canLock` (roles that can edit the section): readers never lock. Released on save, discard, unmount,
 * window close and after LOCK_IDLE_MS without activity. The server lets a lock lapse after its TTL
 * (90 s) without heartbeats, so a crashed browser or a dropped connection frees the section too. A
 * lapsed lock is re-taken automatically when this tab still has unsaved changes and nobody else took it.
 */
export function useSectionLock(section: SettingsSectionId, canLock: boolean, userName: string): SectionLock {
  const [status, setStatus] = useState<SectionLockStatus>('free');
  const [holder, setHolder] = useState<LockHolder | null>(null);
  const held = useRef(false);
  const pending = useRef<Promise<boolean> | null>(null);
  const heartbeatMs = useRef(MAX_HEARTBEAT_MS);
  const lastActivity = useRef(Date.now());

  const setInterval_ = (expiresAt?: string) => {
    const left = expiresAt ? new Date(expiresAt).getTime() - Date.now() : NaN;
    heartbeatMs.current = Number.isFinite(left) && left > 0 ? Math.max(1_000, Math.min(MAX_HEARTBEAT_MS, Math.floor(left / 3))) : MAX_HEARTBEAT_MS;
  };

  const refresh = useCallback(async () => {
    if (!canLock) return;
    try {
      const s = await settingsApi.getLock(section);
      if (held.current) return;
      if (s.locked) {
        setHolder(s.lockedBy);
        setStatus('blocked');
      } else {
        setHolder(null);
        setStatus((cur) => (cur === 'idle' ? 'idle' : 'free'));
      }
    } catch {
      /* status is informational; the next acquire decides */
    }
  }, [canLock, section]);

  const acquire = useCallback((): Promise<boolean> => {
    if (!canLock) return Promise.resolve(false);
    lastActivity.current = Date.now();
    if (held.current) return Promise.resolve(true);
    if (pending.current) return pending.current;
    pending.current = (async () => {
      try {
        const r = await settingsApi.lock(section, 'acquire', userName);
        held.current = true;
        setInterval_(r?.expiresAt);
        setHolder(null);
        setStatus('held');
        return true;
      } catch (e: any) {
        if (e?.status === 409 && e?.lockedBy) {
          setHolder(e.lockedBy as LockHolder);
          setStatus('blocked');
          return false;
        }
        if (e?.status === 0 || e?.connectivity) {
          // Unreachable server: keep the edits; saving reports its own error, the heartbeat retries.
          setStatus('offline');
          return true;
        }
        return true;
      } finally {
        pending.current = null;
      }
    })();
    return pending.current;
  }, [canLock, section, userName]);

  const release = useCallback(() => {
    if (!held.current) return;
    held.current = false;
    setStatus('free');
    void settingsApi.lock(section, 'release').catch(() => {});
  }, [section]);

  useEffect(() => {
    held.current = false;
    setStatus('free');
    setHolder(null);
    void refresh();
  }, [refresh]);

  // Activity keeps the lock alive; an idle editor gives it back.
  useEffect(() => {
    const mark = () => {
      lastActivity.current = Date.now();
    };
    window.addEventListener('keydown', mark, true);
    window.addEventListener('pointerdown', mark, true);
    return () => {
      window.removeEventListener('keydown', mark, true);
      window.removeEventListener('pointerdown', mark, true);
    };
  }, []);

  useEffect(() => {
    if (status !== 'held' && status !== 'offline') return;
    let timer = 0;
    const beat = async () => {
      if (Date.now() - lastActivity.current > LOCK_IDLE_MS) {
        if (held.current) {
          held.current = false;
          void settingsApi.lock(section, 'release').catch(() => {});
        }
        setStatus('idle');
        return;
      }
      try {
        const r = await settingsApi.lock(section, 'heartbeat');
        setInterval_(r?.expiresAt);
        held.current = true;
        setStatus('held');
      } catch (e: any) {
        if (e?.status === 409) {
          // Lapsed (e.g. after a dropped connection or a server restart): take it again if it is free.
          held.current = false;
          const ok = await acquire();
          if (!ok) return;
        } else {
          setStatus('offline');
        }
      }
      timer = window.setTimeout(beat, heartbeatMs.current);
    };
    timer = window.setTimeout(beat, heartbeatMs.current);
    return () => window.clearTimeout(timer);
  }, [status, section, acquire]);

  useEffect(() => {
    if (status !== 'blocked') return;
    const id = window.setInterval(() => void refresh(), POLL_BLOCKED_MS);
    const onEvent = () => void refresh();
    window.addEventListener('shop:settings-lock-changed', onEvent);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('shop:settings-lock-changed', onEvent);
    };
  }, [status, refresh]);

  useEffect(() => {
    const onUnload = () => {
      if (held.current) settingsApi.releaseOnUnload(section);
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      if (held.current) {
        held.current = false;
        void settingsApi.lock(section, 'release').catch(() => {});
      }
    };
  }, [section]);

  return { status, holder, acquire, release, retry: refresh };
}
