import { hybrid } from '../services/channel';
import { history } from '../services/bridge';
import { getAuthTokenForShop } from '../services/mobileSession';
import { useEffect, useRef } from 'react';
import { useParams } from 'react-router-dom';
import { useApp } from '../context/AppContext';
import { getApiBaseUrl } from '../api';
import { customerApi } from '../api';
import {
    appendOrderNotification,
    appendFeedbackNotification,
    formatOrderEventMessage,
    formatFeedbackEventMessage,
    makeOrderNotificationId,
    makeFeedbackNotificationId,
    mergeBudgetAlerts,
} from '../services/customerNotifications';

/**
 * Keeps one EventSource open while logged in so order-related NOTIFY events
 * populate the notification inbox (bell).
 */
export default function CustomerNotificationsBridge() {
    const { shopSlug } = useParams();
    const { state } = useApp();
    const slug = shopSlug || state.shopSlug;
    const esRef = useRef<EventSource | null>(null);
    const budgetFetchedRef = useRef(false);

    useEffect(() => {
        if (!slug || !state.isLoggedIn) {
            budgetFetchedRef.current = false;
            if (esRef.current) {
                esRef.current.close();
                esRef.current = null;
            }
            return;
        }

        const token = getAuthTokenForShop(slug);
        if (!token) return;
        if (!budgetFetchedRef.current) {
            budgetFetchedRef.current = true;
            void customerApi
                .getBudgetAlerts()
                .then((data: { alerts?: { type: string; message: string; severity: string }[]; month?: number; year?: number }) => {
                    if (token !== getAuthTokenForShop(slug)) return;
                    const alerts = data.alerts || [];
                    const month = data.month ?? new Date().getMonth() + 1;
                    const year = data.year ?? new Date().getFullYear();
                    mergeBudgetAlerts(slug, alerts, month, year);
                })
                .catch(() => {
                    budgetFetchedRef.current = false;
                });
        }

        let live = true, busy = false;
        const seen = new Map<string, string>();
        const poll = async () => {
            if (!live || busy || !navigator.onLine) return;
            busy = true;
            try {
                const orders = await history(slug);
                if (!live || token !== getAuthTokenForShop(slug)) return;
                for (const o of orders) {
                    const status = o.delivery_status || o.status;
                    if (seen.has(o.id) && seen.get(o.id) !== status) appendOrderNotification(slug, {
                        id: o.id + ':' + status, kind: 'order', title: 'Order ' + o.order_number,
                        body: status.replaceAll('_', ' '), createdAt: new Date().toISOString(), orderId: o.id,
                    });
                    seen.set(o.id, status);
                }
            } catch { /* retain last confirmed state until reconnection */ }
            finally { busy = false; }
        };
        const timer = hybrid(slug) ? window.setInterval(poll, 10000) : undefined;
        if (timer) void poll();

        const base = getApiBaseUrl();
        const qs = new URLSearchParams({ access_token: token });
        const url = `${base}/mobile/notifications/stream?${qs.toString()}`;

        const es = new EventSource(url);
        esRef.current = es;

        es.onmessage = (ev) => {
            if (token !== getAuthTokenForShop(slug)) return;
            try {
                const d = JSON.parse(ev.data);
                if (d.type === 'feedback_event' && d.payload) {
                    const p = d.payload as Record<string, unknown>;
                    const { title, body } = formatFeedbackEventMessage(p);
                    const id = makeFeedbackNotificationId(p, 'sse');
                    appendFeedbackNotification(slug, {
                        id,
                        title,
                        body,
                        createdAt: new Date().toISOString(),
                        feedbackId: typeof p.feedbackId === 'string' ? p.feedbackId : String(p.feedbackId || ''),
                    });
                    return;
                }
                if (d.type !== 'order_event' || !d.payload) return;
                const p = d.payload as Record<string, unknown>;
                const { title, body } = formatOrderEventMessage(p);
                const id = makeOrderNotificationId(p, 'sse');
                appendOrderNotification(slug, {
                    id,
                    kind: 'order',
                    title,
                    body,
                    createdAt: new Date().toISOString(),
                    orderId: typeof p.orderId === 'string' ? p.orderId : String(p.orderId || ''),
                });
            } catch {
                /* ignore */
            }
        };

        es.onerror = () => {
            /* browser reconnects */
        };

        return () => {
            live = false;
            window.clearInterval(timer);
            es.close();
            if (esRef.current === es) esRef.current = null;
        };
    }, [slug, state.isLoggedIn, state.customerId]);

    return null;
}
