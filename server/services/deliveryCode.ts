import { randomInt, timingSafeEqual } from 'node:crypto';

/**
 * UAT25 D-05 (Cloud fulfilment): the customer's delivery code. Server authority only: the code is issued with the
 * delivery task, shown to the customer of that order, and checked here when the rider completes the delivery. It is
 * never sent to the rider app. Five wrong entries lock the task: the rider records a failed delivery and returns the
 * goods (the existing failed-delivery flow); nothing is posted.
 */
export const MAX_CODE_ATTEMPTS = 5;

export function newDeliveryCode(): string {
  return String(randomInt(0, 100_000_000)).padStart(8, '0');
}

export class DeliveryCodeRefused extends Error {
  statusCode = 409;
  constructor(message: string, public code: string) { super(message); }
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Check the rider's entry for this tenant, rider and order before anything is posted. A wrong entry is counted in its
 * own statement (so it stays counted even though the delivery is refused) and changes nothing else.
 */
export async function verifyDeliveryCode(db: any, tenantId: string, riderId: string, orderId: string, entered: unknown): Promise<void> {
  const code = typeof entered === 'string' ? entered.trim() : '';
  if (!/^\d{8}$/.test(code)) throw new DeliveryCodeRefused('Enter the 8-digit delivery code from the customer.', 'CODE_FORMAT');
  const task = await db.query(
    `SELECT delivery_code FROM delivery_orders
      WHERE tenant_id=$1 AND rider_id=$2 AND order_id=$3 AND status IN ('PICKED','ON_THE_WAY')`,
    [tenantId, riderId, orderId]);
  if (task.length !== 1) throw new DeliveryCodeRefused('Delivery task not found or not picked up.', 'CODE_TASK');
  if (!task[0].delivery_code) {
    throw new DeliveryCodeRefused('Ask the customer to open the order in the app to see the delivery code, then try again.', 'CODE_NOT_ISSUED');
  }
  // Review B-2: every check claims one of the 5 attempts atomically before comparing, so concurrent guesses cannot
  // exceed the limit (the correct code may use the last attempt).
  const rows = await db.query(
    `UPDATE delivery_orders SET delivery_code_attempts = delivery_code_attempts + 1, updated_at = NOW()
      WHERE tenant_id=$1 AND rider_id=$2 AND order_id=$3 AND status IN ('PICKED','ON_THE_WAY') AND delivery_code_attempts < $4
      RETURNING delivery_code, delivery_code_attempts`, [tenantId, riderId, orderId, MAX_CODE_ATTEMPTS]);
  if (rows.length !== 1) {
    throw new DeliveryCodeRefused('Too many wrong codes. Record a failed delivery and return the goods to the shop.', 'CODE_LOCKED');
  }
  const row = rows[0];
  if (!same(String(row.delivery_code ?? ''), code)) {
    const left = MAX_CODE_ATTEMPTS - Number(row.delivery_code_attempts);
    throw new DeliveryCodeRefused(left > 0 ? `Incorrect delivery code. ${left} attempt${left === 1 ? '' : 's'} left.` : 'Incorrect delivery code. This delivery is now locked: record a failed delivery and return the goods.', 'CODE_WRONG');
  }
}

/** The code for the customer of this order while the delivery is active; issued once if a task predates codes. */
export async function customerDeliveryCode(db: any, tenantId: string, orderId: string): Promise<string | null> {
  const rows = await db.query(
    `UPDATE delivery_orders SET delivery_code = COALESCE(delivery_code, $3), updated_at = NOW()
      WHERE tenant_id=$1 AND order_id=$2 AND status IN ('ASSIGNED','PICKED','ON_THE_WAY')
      RETURNING delivery_code`, [tenantId, orderId, newDeliveryCode()]);
  return rows[0]?.delivery_code ?? null;
}
