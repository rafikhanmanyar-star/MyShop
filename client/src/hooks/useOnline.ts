import { useState, useEffect } from 'react';
import { isOffline } from '../config/edition';
import { browserOnline, canReachServer } from '../config/connectivity';

/**
 * "May this screen talk to its server?" Cloud: follows the browser's online/offline events. Simple / Network: always true — the server is this
 * PC (or the shop's Main PC); Wi-Fi going away must not switch local screens off (see config/connectivity.ts).
 */
export function useOnline(): boolean {
  const [online, setOnline] = useState(canReachServer());
  useEffect(() => {
    if (isOffline()) return undefined;
    const handleOnline = () => setOnline(browserOnline());
    const handleOffline = () => setOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);
  return isOffline() ? true : online;
}
