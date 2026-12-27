/**
 * UAT25 D-05 / MD-10 (Cloud fulfilment service layer, real PostgreSQL schema, synthetic order): the rider must enter
 * the customer's code; a wrong, malformed, other-order or other-rider code changes no status, stock or ledger; the
 * correct code delivers once, posts once and records one invoice reference; a retry posts nothing; five wrong codes
 * lock the task. Service-level evidence only: the Cloud API and phones are exercised by independent QA.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createShop, dropShop, purchase, services, Shop } from '../corrections/test/kit.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('UAT25 D-05 / MD-10: Cloud delivery code and single invoice', () => {
  let S: Awaited<ReturnType<typeof services>>;
  let s: Shop;
  let riders: ReturnType<typeof import('../riderDeliveryService.js').getRiderDeliveryService>;
  let code: typeof import('../deliveryCode.js');
  let product = '';
  let seq = 0;
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    S = await services();
    riders = (await import('../riderDeliveryService.js')).getRiderDeliveryService();
    code = await import('../deliveryCode.js');
    s = await createShop(S.db, 'uat25-otp');
    product = await s.product('Rice', 100);
    await purchase(S.procurement, s, [{ productId: product, qty: 20, cost: 100 }]);
    await S.db.query(`INSERT INTO customers (id, tenant_id, name, phone_number, created_from) VALUES ($1, $2, 'Synthetic Buyer', '03000000001', 'MOBILE')`, [`${s.tenantId}-mc`, s.tenantId]);
    await S.db.query(`INSERT INTO mobile_customers (id, tenant_id, phone, name) VALUES ($1, $2, '03000000001', 'Synthetic Buyer')`, [`${s.tenantId}-mc`, s.tenantId]);
    await S.db.query(`INSERT INTO shop_branches (id, tenant_id, name, code, is_active) VALUES ($1, $2, 'Main', 'MAIN', TRUE)`, [`${s.tenantId}-br`, s.tenantId]);
    for (const r of ['r1', 'r2']) {
      await S.db.query(`INSERT INTO riders (id, tenant_id, name, phone_number, status) VALUES ($1, $2, $3, $4, 'BUSY')`, [`${s.tenantId}-${r}`, s.tenantId, r, `0300000000${r === 'r1' ? 2 : 3}`]);
    }
  });
  afterAll(async () => { await dropShop(S.db, s); });

  /** A COD order of 2 x 150 out for delivery, picked by rider r1, with a known code. */
  async function pickedOrder() {
    seq += 1;
    const id = `${s.tenantId}-o${seq}`;
    await S.db.query(`INSERT INTO mobile_orders (id, tenant_id, customer_id, order_number, status, subtotal, grand_total, payment_method, branch_id)
      VALUES ($1, $2, $3, $4, 'OutForDelivery', 300, 300, 'COD', $5)`, [id, s.tenantId, `${s.tenantId}-mc`, `MO-UAT25-${seq}`, `${s.tenantId}-br`]);
    await S.db.query(`INSERT INTO mobile_order_items (tenant_id, order_id, product_id, product_name, product_sku, quantity, unit_price, subtotal)
      SELECT $1, $2, id, name, sku, 2, 150, 300 FROM shop_products WHERE id = $3`, [s.tenantId, id, product]);
    // The stock hold an order placed in the app makes (as placeOrder does).
    await S.db.query(`UPDATE shop_inventory SET quantity_reserved = COALESCE(quantity_reserved,0) + 2 WHERE tenant_id=$1 AND product_id=$2 AND warehouse_id=$3`, [s.tenantId, product, s.warehouseId]);
    await S.db.query(`INSERT INTO shop_inventory_movements (tenant_id, product_id, warehouse_id, type, quantity, reference_id) VALUES ($1, $2, $3, 'Reserve', 2, $4)`, [s.tenantId, product, s.warehouseId, id]);
    await S.db.query(`INSERT INTO delivery_orders (tenant_id, order_id, rider_id, status, picked_at, delivery_code) VALUES ($1, $2, $3, 'PICKED', NOW(), '12345678')`,
      [s.tenantId, id, `${s.tenantId}-r1`]);
    return id;
  }
  const state = async (id: string) => ({
    status: (await S.db.query(`SELECT status, invoice_number FROM mobile_orders WHERE id=$1`, [id]))[0],
    task: (await S.db.query(`SELECT status, delivery_code_attempts FROM delivery_orders WHERE order_id=$1`, [id]))[0],
    journals: (await S.db.query(`SELECT count(*)::int n FROM journal_entries WHERE tenant_id=$1`, [s.tenantId]))[0].n,
    stock: Number((await S.db.query(`SELECT COALESCE(SUM(quantity_on_hand),0) q FROM shop_inventory WHERE tenant_id=$1`, [s.tenantId]))[0].q),
  });
  const deliver = (id: string, proofData: string, rider = 'r1', proofType = 'otp') =>
    riders.markDelivered(s.tenantId, `${s.tenantId}-${rider}`, id, { proofType, proofData, codCollected: 300 });

  it('wrong, malformed, photo/signature and other-rider attempts change nothing but the wrong-code count', async () => {
    const id = await pickedOrder();
    const before = await state(id);
    await expect(deliver(id, '00000000')).rejects.toMatchObject({ code: 'CODE_WRONG' });
    await expect(deliver(id, '000000')).rejects.toMatchObject({ code: 'CODE_FORMAT' });
    await expect(deliver(id, 'Signed by Ali', 'r1', 'signature')).rejects.toMatchObject({ code: 'CODE_REQUIRED' });
    await expect(deliver(id, '12345678', 'r2')).rejects.toThrow(/not found/); // another rider's order
    const after = await state(id);
    expect(after).toEqual({ ...before, task: { ...before.task, delivery_code_attempts: 1 } });
  });

  it('the correct code delivers once, posts once and records one invoice; a retry posts nothing', async () => {
    const id = await pickedOrder();
    const before = await state(id);
    await deliver(id, '12345678');
    const after = await state(id);
    expect(after.status).toEqual({ status: 'Delivered', invoice_number: `INV-MO-UAT25-${seq}` });
    expect(after.task.status).toBe('DELIVERED');
    expect(after.journals).toBeGreaterThan(before.journals);
    expect((await S.db.query(`SELECT delivery_code, delivery_proof_data FROM delivery_orders WHERE order_id=$1`, [id]))[0])
      .toEqual({ delivery_code: null, delivery_proof_data: 'customer code verified' });
    // UAT26 CL-replay: the repeat says plainly that the order is already delivered.
    await expect(deliver(id, '12345678')).rejects.toThrow(/already delivered/);
    expect(await state(id)).toEqual(after);
  });

  it('five wrong codes lock the task; the right code is then refused too', async () => {
    const id = await pickedOrder();
    for (let i = 0; i < 5; i++) await expect(deliver(id, '87654321')).rejects.toMatchObject({ code: 'CODE_WRONG' });
    await expect(deliver(id, '12345678')).rejects.toMatchObject({ code: 'CODE_LOCKED' });
    expect((await state(id)).status.status).toBe('OutForDelivery');
  });

  it('Review B-2: 30 wrong codes at once are checked at most 5 times; the order stays undelivered', async () => {
    const id = await pickedOrder();
    await Promise.allSettled(Array.from({ length: 30 }, () => deliver(id, '87654321')));
    expect((await state(id)).task.delivery_code_attempts).toBe(5);
    await expect(deliver(id, '12345678')).rejects.toMatchObject({ code: 'CODE_LOCKED' });
    expect((await state(id)).status.status).toBe('OutForDelivery');
  });

  it('the customer sees the code only while the delivery is active; a task without a code gets one once', async () => {
    const id = await pickedOrder();
    await S.db.query(`UPDATE delivery_orders SET delivery_code=NULL WHERE order_id=$1`, [id]);
    const first = await code.customerDeliveryCode(S.db, s.tenantId, id);
    expect(first).toMatch(/^\d{8}$/);
    expect(await code.customerDeliveryCode(S.db, s.tenantId, id)).toBe(first);
    await deliver(id, first!);
    expect(await code.customerDeliveryCode(S.db, s.tenantId, id)).toBeNull();
  });
});
