/**
 * POS offline product sync: queue product when offline, upload image then create when online.
 */

import { writeQueueAllowed } from '../offline/browserQueue';
import { canReachServer } from '../config/connectivity';
import { withOutboxLock } from '../offline/outboxLock';
import { shopApi } from './shopApi';
import {
  addPendingProduct,
  getAllPendingProducts,
  setProductStatus,
  removePendingProduct,
  getInterruptedProducts,
  getLocalImageBlob,
  removeLocalImageBlob,
  type PendingProductPayload,
} from './productSyncStore';

export function isOnline(): boolean {
  return canReachServer();
}

export function processPendingProductQueue(): Promise<{ processed: number; succeeded: number; failed: number }> {
  if (!writeQueueAllowed()) return Promise.resolve({ processed: 0, succeeded: 0, failed: 0 }); // offline editions never replay
  return withOutboxLock('products', processPendingProductQueueLocked);
}

async function processPendingProductQueueLocked(): Promise<{ processed: number; succeeded: number; failed: number }> {
  for (const i of await getInterruptedProducts()) await setProductStatus(i.localId, 'failed', undefined, 'Interrupted while sending; will retry.');
  const pending = await getAllPendingProducts();
  let succeeded = 0;
  let failed = 0;
  for (const item of pending) {
    if (!isOnline()) break;
    await setProductStatus(item.localId, 'syncing');
    try {
      let imageUrl: string | undefined;
      const { localImageId, ...rest } = item.payload;
      if (localImageId) {
        const blob = await getLocalImageBlob(localImageId);
        if (blob) {
          const file = new File([blob], 'product-image', { type: blob.type || 'image/jpeg' });
          const res = await shopApi.uploadImage(file);
          imageUrl = res.imageUrl;
          await removeLocalImageBlob(localImageId);
        }
      }
      const payload: any = {
        ...rest,
        image_url: imageUrl || null,
        mobile_description: rest.description ?? null,
      };
      const result = await shopApi.createProduct(payload) as {
        success?: boolean;
        message?: string;
        data?: { id?: string };
        id?: string;
      };
      const serverId = result?.data?.id ?? result?.id;
      if (!result?.success || !serverId) {
        await setProductStatus(item.localId, 'failed', undefined, result?.message ?? 'Create rejected');
        failed++;
        continue;
      }
      await setProductStatus(item.localId, 'synced', serverId);
      await removePendingProduct(item.localId);
      succeeded++;
    } catch (err: any) {
      await setProductStatus(item.localId, 'failed', undefined, err?.message ?? 'Sync failed');
      failed++;
    }
  }
  return { processed: pending.length, succeeded, failed };
}

export function subscribeToOnline(callback: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = () => callback();
  window.addEventListener('online', handler);
  return () => window.removeEventListener('online', handler);
}
