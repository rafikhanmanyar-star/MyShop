import { editionRouter } from '../editionRouter.js';
import { idempotent } from '../../services/idempotency.js';
import express from 'express';
import { getProcurementService } from '../../services/procurementService.js';
import { checkRole } from '../../middleware/roleMiddleware.js';
import { errorBody } from '../../services/corrections/types.js';

const router = editionRouter('shop/procurement');

/** WP-21-D7: the payer and the drawer/safe they named, from the session (a counterCash field in the body is ignored). */
const counterCashOf = (req: any) => ({ reserved:req.app.locals.hybridAccountRoles,userId: req.userId ?? null, role: req.userRole ?? null, request: req.body?.cashSource ?? null });

function procurementWriteErrorStatus(e: any): number {
  // A refusal that carries its own status (e.g. the drawer rules, WP-21-D7) keeps it.
  if (Number.isInteger(e?.statusCode) && e.statusCode >= 400 && e.statusCode < 500) return e.statusCode;
  const m = String(e?.message || '');
  if (
    /line \d|expiry|quantity|required|must be|cannot (change|reverse)|negative|no warehouse|not found|paid|outstanding balance/i.test(
      m
    )
  ) {
    return 400;
  }
  return 500;
}

router.get('/purchase-bills', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const supplierId = req.query.supplierId as string | undefined;
    const list = await getProcurementService().getPurchaseBills(req.tenantId, supplierId);
    res.json(list);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/purchase-bills/:id', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const bill = await getProcurementService().getPurchaseBillById(req.tenantId, req.params.id);
    if (!bill) return res.status(404).json({ error: 'Purchase bill not found' });
    res.json(bill);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/purchase-bills', checkRole(['admin', 'accountant']), idempotent('purchase_bill.create'), async (req: any, res) => {
  try {
    const id = await getProcurementService().createPurchaseBill(req.tenantId, { ...req.body, counterCash: counterCashOf(req) });
    res.status(201).json({ id, message: 'Purchase bill created' });
  } catch (e: any) {
    res.status(procurementWriteErrorStatus(e)).json(errorBody(e));
  }
});

router.patch('/purchase-bills/:id', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    await getProcurementService().updatePurchaseBill(req.tenantId, req.params.id, req.body);
    res.json({ message: 'Purchase bill updated' });
  } catch (e: any) {
    res.status(procurementWriteErrorStatus(e)).json(errorBody(e));
  }
});

router.post('/purchase-bills/:id/post', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    await getProcurementService().postPurchaseBill(req.tenantId, req.params.id, { ...req.body, counterCash: counterCashOf(req) });
    res.json({ message: 'Purchase bill posted' });
  } catch (e: any) {
    res.status(procurementWriteErrorStatus(e)).json(errorBody(e));
  }
});

router.delete('/purchase-bills/:id', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    await getProcurementService().deletePurchaseBill(req.tenantId, req.params.id);
    res.json({ message: 'Purchase bill deleted' });
  } catch (e: any) {
    res.status(procurementWriteErrorStatus(e)).json(errorBody(e));
  }
});

router.get('/supplier-payments', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const supplierId = req.query.supplierId as string | undefined;
    const list = await getProcurementService().getSupplierPayments(req.tenantId, supplierId);
    res.json(list);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/supplier-payments', checkRole(['admin', 'accountant']), idempotent('supplier_payment.create'), async (req: any, res) => {
  try {
    const id = await getProcurementService().recordSupplierPayment(req.tenantId, req.body, { counterCash: counterCashOf(req) });
    res.status(201).json({ id, message: 'Supplier payment recorded' });
  } catch (e: any) {
    res.status(procurementWriteErrorStatus(e)).json(errorBody(e));
  }
});

router.get('/supplier-payments/:id', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const payment = await getProcurementService().getSupplierPaymentById(req.tenantId, req.params.id);
    if (!payment) return res.status(404).json({ error: 'Supplier payment not found' });
    res.json(payment);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.put('/supplier-payments/:id', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    await getProcurementService().updateSupplierPayment(req.tenantId, req.params.id, req.body);
    res.json({ message: 'Supplier payment updated' });
  } catch (e: any) {
    res.status(procurementWriteErrorStatus(e)).json(errorBody(e));
  }
});

router.delete('/supplier-payments/:id', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    await getProcurementService().deleteSupplierPayment(req.tenantId, req.params.id);
    res.json({ message: 'Supplier payment deleted' });
  } catch (e: any) {
    res.status(procurementWriteErrorStatus(e)).json(errorBody(e));
  }
});

router.get('/supplier-ledger', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const supplierId = req.query.supplierId as string | undefined;
    const data = await getProcurementService().getSupplierLedger(req.tenantId, supplierId);
    res.json(data);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/bills-with-balance/:supplierId', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const list = await getProcurementService().getBillsWithBalance(req.tenantId, req.params.supplierId);
    res.json(list);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/reports/ap-aging', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const data = await getProcurementService().getAPAgingReport(req.tenantId);
    res.json(data);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/reports/inventory-valuation', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const data = await getProcurementService().getInventoryValuationReport(req.tenantId);
    res.json(data);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
