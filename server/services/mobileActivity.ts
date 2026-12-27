import {getDatabaseService} from './databaseService.js';
import {
    calendarDayBoundsIso,
    resolveTenantTimezone,
    todayYmdInTimezone,
} from '../utils/shopTimezone.js';

async function shopCalendarDayBoundsIso(tenantId: string): Promise<{ startIso: string; endIso: string }> {
    const tz = await resolveTenantTimezone(tenantId);
    const ymd = todayYmdInTimezone(tz);
    const { start, end } = calendarDayBoundsIso(tz, ymd);
    return { startIso: start, endIso: end };
}

export async function onlineUsers(tenantId:string,thresholdMinutes=5){
        const db = getDatabaseService();
        const onlineAfterIso = new Date(Date.now() - thresholdMinutes * 60_000).toISOString();
        const { startIso, endIso } = await shopCalendarDayBoundsIso(tenantId);

        const users = await db.query(
            `SELECT
                h.customer_id,
                h.last_seen_at,
                h.current_page,
                h.cart_item_count,
                h.cart_total,
                c.name AS customer_name,
                c.phone AS customer_phone,
                c.created_at AS registered_at,
                c.last_login_at
             FROM mobile_customer_heartbeats h
             INNER JOIN mobile_customers c ON c.id = h.customer_id AND c.tenant_id = h.tenant_id
             WHERE h.tenant_id = $1
               AND h.last_seen_at > $2
             ORDER BY h.last_seen_at DESC`,
            [tenantId, onlineAfterIso]
        );

        const totalRegistered = await db.query(
            'SELECT COUNT(*) AS count FROM mobile_customers WHERE tenant_id = $1',
            [tenantId]
        );

        const todayActive = await db.query(
            `SELECT COUNT(*) AS count FROM (
                SELECT h.customer_id FROM mobile_customer_heartbeats h
                WHERE h.tenant_id = $1 AND h.last_seen_at >= $2 AND h.last_seen_at < $3
                UNION
                SELECT c.id AS customer_id FROM mobile_customers c
                WHERE c.tenant_id = $1 AND c.last_login_at IS NOT NULL
                  AND c.last_login_at >= $2 AND c.last_login_at < $3
            ) u`,
            [tenantId, startIso, endIso]
        );

        const withCarts = users.filter((u: any) => (parseInt(u.cart_item_count) || 0) > 0);

        return ({
            users,
            stats: {
                online_now: users.length,
                active_today: parseInt(String(todayActive[0]?.count ?? '0'), 10) || 0,
                total_registered: parseInt(totalRegistered[0]?.count) || 0,
                browsing: users.filter((u: any) => (parseInt(u.cart_item_count) || 0) === 0).length,
                shopping: withCarts.length,
                total_cart_value: withCarts.reduce((s: number, u: any) => s + (parseFloat(u.cart_total) || 0), 0),
            },
        });
}
export async function todayUsers(tenantId:string,thresholdMinutes=5){
        const db = getDatabaseService();
        const onlineAfterIso = new Date(Date.now() - thresholdMinutes * 60_000).toISOString();
        const { startIso, endIso } = await shopCalendarDayBoundsIso(tenantId);

        const users = await db.query(
            `WITH active AS (
                SELECT customer_id FROM (
                    SELECT h.customer_id FROM mobile_customer_heartbeats h
                    WHERE h.tenant_id = $1 AND h.last_seen_at >= $2 AND h.last_seen_at < $3
                    UNION
                    SELECT c.id AS customer_id FROM mobile_customers c
                    WHERE c.tenant_id = $1 AND c.last_login_at IS NOT NULL
                      AND c.last_login_at >= $2 AND c.last_login_at < $3
                ) u
            )
            SELECT
                c.id AS customer_id,
                c.name AS customer_name,
                c.phone AS customer_phone,
                c.created_at AS registered_at,
                c.last_login_at,
                h.last_seen_at,
                h.current_page,
                h.cart_item_count,
                h.cart_total,
                CASE WHEN h.last_seen_at IS NOT NULL AND h.last_seen_at > $4 THEN 1 ELSE 0 END AS is_online
            FROM mobile_customers c
            INNER JOIN active a ON a.customer_id = c.id
            LEFT JOIN mobile_customer_heartbeats h ON h.customer_id = c.id AND h.tenant_id = c.tenant_id
            WHERE c.tenant_id = $1
            ORDER BY
                CASE
                    WHEN h.last_seen_at IS NULL THEN c.last_login_at
                    WHEN c.last_login_at IS NULL THEN h.last_seen_at
                    WHEN h.last_seen_at >= c.last_login_at THEN h.last_seen_at
                    ELSE c.last_login_at
                END DESC`,
            [tenantId, startIso, endIso, onlineAfterIso]
        );

        const countRow = await db.query(
            `SELECT COUNT(*) AS count FROM (
                SELECT h.customer_id FROM mobile_customer_heartbeats h
                WHERE h.tenant_id = $1 AND h.last_seen_at >= $2 AND h.last_seen_at < $3
                UNION
                SELECT c.id AS customer_id FROM mobile_customers c
                WHERE c.tenant_id = $1 AND c.last_login_at IS NOT NULL
                  AND c.last_login_at >= $2 AND c.last_login_at < $3
            ) u`,
            [tenantId, startIso, endIso]
        );

        return ({
            users: users.map((u: any) => ({
                customer_id: u.customer_id,
                customer_name: u.customer_name,
                customer_phone: u.customer_phone,
                registered_at: u.registered_at,
                last_login_at: u.last_login_at,
                last_seen_at: u.last_seen_at,
                current_page: u.current_page,
                cart_item_count: parseInt(String(u.cart_item_count ?? '0'), 10) || 0,
                cart_total: parseFloat(String(u.cart_total ?? '0')) || 0,
                is_online: Boolean(parseInt(String(u.is_online ?? '0'), 10)),
            })),
            stats: {
                active_today: parseInt(String(countRow[0]?.count ?? '0'), 10) || 0,
            },
        });
}
