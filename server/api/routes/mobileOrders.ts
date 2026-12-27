import { notificationStream } from '../notificationStream.js';
import {onlineUsers,todayUsers} from '../../services/mobileActivity.js';
import { editionRouter } from '../editionRouter.js';
import express from 'express';
import { getDatabaseService } from '../../services/databaseService.js';
import { getMobileOrderService } from '../../services/mobileOrderService.js';
import { getMobileCustomerService } from '../../services/mobileCustomerService.js';
import { getCustomerIdentityService } from '../../services/customerIdentityService.js';
import { checkRole } from '../../middleware/roleMiddleware.js';
import { isCloud } from '../../config/edition.js';
import { sendPlainError } from '../../utils/plainErrors.js';
const router = editionRouter('shop/mobile-orders');

console.log('✅ Mobile-orders POS router initialized');

// ════════════════════════════════════════════════════════════════════
// ⚠️ IMPORTANT: All named routes MUST be declared BEFORE the /:id
//    wildcard route, otherwise Express will match "settings" etc as IDs.
// ════════════════════════════════════════════════════════════════════

// ─── SSE: Real-time order stream for POS (Stage 11: + order/delivery status updates) ───
router.get('/stream', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
  const tenantId = req.tenantId;
  return notificationStream(req, res, {
    pool: () => getDatabaseService().getPool(),
    connected: { tenantId },
    channels: ['new_mobile_order', 'mobile_order_updated', 'password_reset_request', 'mobile_user_activity'],
    receive(msg, send) {
      try {
          const payload = JSON.parse(msg.payload ?? '');
          if (payload.tenantId !== tenantId) return;

          if (msg.channel === 'new_mobile_order') {
              send({ type: 'new_order', ...payload });
          } else if (msg.channel === 'mobile_order_updated') {
              send({ type: 'order_updated', ...payload });
          } else if (msg.channel === 'password_reset_request') {
              send({ type: 'password_reset_request', ...payload });
          } else if (msg.channel === 'mobile_user_activity') {
              send({ type: 'mobile_user_activity', ...payload });
          }
      } catch (err) {
          console.error('SSE notification parse error:', err);
      }
    },
  });
});

// ─── Mobile Ordering Settings (Admin) ───────────────────────────────
router.get('/settings', checkRole(['admin']), async (req: any, res) => {
    try {
        const raw = await getMobileCustomerService().getMobileSettings(req.tenantId);
        const { twilio_auth_token: _tok, ...rest } = raw as Record<string, unknown>;
        const tokenSet = !!(_tok != null && String(_tok).trim() !== '');
        res.json({ ...rest, twilio_auth_token_set: tokenSet });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

router.put('/settings', checkRole(['admin']), async (req: any, res) => {
    try {
        const settings = await getMobileCustomerService().updateMobileSettings(req.tenantId, req.body);
        // Review E-2: the save answer hides the SMS auth token exactly as loading does.
        const { twilio_auth_token: tok, ...rest } = (settings || {}) as Record<string, unknown>;
        res.json({ ...rest, twilio_auth_token_set: !!(tok != null && String(tok).trim() !== '') });
    } catch (error: any) {
        res.status(error.statusCode || 500).json({ error: error.message });
    }
});

// ─── Shop Branding / Slug (Admin) ───────────────────────────────────
// Optional query: ?branchId=... to load branding for a specific branch (slug + branch info).
router.get('/branding', checkRole(['admin']), async (req: any, res) => {
    try {
        const db = getDatabaseService();
        const { getShopService } = await import('../../services/shopService.js');
        const branchId = req.query.branchId as string | undefined;

        const tenantRows = await db.query(
            'SELECT slug, company_name FROM tenants WHERE id = $1',
            [req.tenantId]
        );
        if (tenantRows.length === 0) return res.status(404).json({ error: 'Tenant not found' });

        const branding = await getShopService().getTenantBranding(req.tenantId);
        let slug = tenantRows[0].slug;
        let branch_name: string | null = null;
        let branch_location: string | null = null;

        if (branchId) {
            const branchRows = await db.query(
                'SELECT slug, name, location FROM shop_branches WHERE id = $1 AND tenant_id = $2',
                [branchId, req.tenantId]
            );
            if (branchRows.length > 0) {
                slug = branchRows[0].slug || slug;
                branch_name = branchRows[0].name;
                branch_location = branchRows[0].location;
            }
        }

        res.json({
            ...branding,
            slug,
            company_name: tenantRows[0].company_name,
            branchId: branchId || null,
            branch_name: branch_name || null,
            branch_location: branch_location || null,
        });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

router.put('/branding', checkRole(['admin']), async (req: any, res) => {
    try {
        const db = getDatabaseService();
        const { getShopService } = await import('../../services/shopService.js');
        const branchId = req.body.branchId as string | undefined;

        // uat.28 retest: a location out of range is refused in plain words (the database would say "numeric field overflow").
        for (const [key, label, max] of [['lat', 'Latitude', 90], ['lng', 'Longitude', 180]] as const) {
            const v = req.body[key];
            if (v === undefined || v === null || v === '') continue;
            const n = Number(v);
            if (!Number.isFinite(n) || Math.abs(n) > max) {
                return res.status(400).json({ error: `${label} must be a number between -${max} and ${max}. Nothing was saved.` });
            }
        }

        // UAT26 CL-N5: in Cloud the shop code (slug) and company name are set by MyShop company setup and stay permanent
        // (login and shop links depend on them). The owner saves the brand, colours, logo, location and home ads; a request
        // that would change the code or the company name is refused with a plain reason, and nothing is written to tenants.
        const cloud = isCloud();
        if (cloud) {
            const [t] = await db.query('SELECT slug, company_name FROM tenants WHERE id = $1', [req.tenantId]);
            const [b] = branchId ? await db.query('SELECT slug FROM shop_branches WHERE id = $1 AND tenant_id = $2', [branchId, req.tenantId]) : [];
            if (!t || (branchId && !b)) return res.status(404).json({ error: 'Shop or branch not found.' });
            const currentSlug = String((branchId ? b.slug : t.slug) ?? '');
            if (req.body.slug !== undefined && String(req.body.slug ?? '') !== currentSlug) {
                return res.status(400).json({ error: 'In MyShop Cloud the shop link (shop code) is permanent. Ask MyShop support to change it.' });
            }
            if (req.body.company_name !== undefined && String(req.body.company_name ?? '').trim() !== String(t.company_name ?? '').trim()) {
                return res.status(400).json({ error: 'In MyShop Cloud the company name is changed by MyShop support.' });
            }
        }

        // 1. Slug: if branchId provided, update branch slug; else update tenant slug (legacy)
        if (!cloud && req.body.slug !== undefined) {
            if (branchId) {
                await getShopService().updateBranch(req.tenantId, branchId, { slug: req.body.slug });
            } else {
                await getMobileCustomerService().updateTenantBranding(req.tenantId, {
                    slug: req.body.slug
                });
            }
        }

        // 2. Update company_name if provided
        if (!cloud && req.body.company_name !== undefined) {
            await db.execute(
                'UPDATE tenants SET company_name = $1 WHERE id = $2',
                [req.body.company_name, req.tenantId]
            );
        }

        // 3. Update detailed branding in tenant_branding table
        const brandingData = {
            ...req.body,
            logo_url: req.body.logo_url,
            primary_color: req.body.primary_color || req.body.brand_color
        };

        const updatedBranding = await getShopService().updateTenantBranding(req.tenantId, brandingData);

        if (!cloud) {
            await db.execute(
                'UPDATE tenants SET logo_url = $1, brand_color = $2 WHERE id = $3',
                [updatedBranding.logo_url, updatedBranding.primary_color, req.tenantId]
            );
        }

        const outSlug = req.body.slug !== undefined ? req.body.slug : (branchId
            ? (await db.query('SELECT slug FROM shop_branches WHERE id = $1 AND tenant_id = $2', [branchId, req.tenantId]))[0]?.slug
            : (await db.query('SELECT slug FROM tenants WHERE id = $1', [req.tenantId]))[0]?.slug);

        res.json({
            ...updatedBranding,
            slug: outSlug,
            company_name: req.body.company_name,
            branchId: branchId || null,
        });
    } catch (error: any) {
        sendPlainError(res, error, 'branding', 400); // uat.29 R-5: never the database's own words
    }
});

// ─── QR Code data ───────────────────────────────────────────────────
// Optional query: ?branchId=... to get QR for that branch's slug (for sticker at branch door).
router.get('/qr-code', checkRole(['admin']), async (req: any, res) => {
    try {
        const db = getDatabaseService();
        const branchId = req.query.branchId as string | undefined;
        let slug: string;

        if (branchId) {
            const branchRows = await db.query(
                'SELECT slug FROM shop_branches WHERE id = $1 AND tenant_id = $2',
                [branchId, req.tenantId]
            );
            if (branchRows.length === 0) return res.status(404).json({ error: 'Branch not found' });
            slug = branchRows[0].slug;
            if (!slug) {
                return res.status(400).json({ error: 'This branch has no URL slug. Set a slug in App Branding for this branch first.' });
            }
        } else {
            slug = await getMobileCustomerService().getOrCreateSlug(req.tenantId);
        }

        const baseUrl = process.env.MOBILE_APP_URL || 'http://localhost:5175';
        const shopUrl = `${baseUrl}/${slug}`;

        res.json({
            slug,
            url: shopUrl,
            qrData: shopUrl,
            branchId: branchId || null,
        });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// ─── Online Mobile Users (POS view) ─────────────────────────────────
router.get('/online-users', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
    try {
        res.json(await onlineUsers(req.tenantId,parseInt(req.query.threshold as string)||5));
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

/** Everyone who opened the app or logged in at least once today (local calendar day), with online flag from heartbeat recency. */
router.get('/active-today-users', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
    try {
        res.json(await todayUsers(req.tenantId,parseInt(req.query.threshold as string)||5));
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// ─── Unsynced orders ────────────────────────────────────────────────
router.get('/unsynced', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
    try {
        const orders = await getMobileOrderService().getUnsyncedOrders(req.tenantId);
        res.json(orders);
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// ─── Product mobile visibility (Admin) ──────────────────────────────
router.put('/products/:id/mobile', checkRole(['admin']), async (req: any, res) => {
    try {
        const db = getDatabaseService();
        await db.execute(
            `UPDATE shop_products
       SET mobile_visible = COALESCE($1, mobile_visible),
           mobile_price = $2,
           mobile_description = COALESCE($3, mobile_description),
           mobile_sort_order = COALESCE($4, mobile_sort_order),
           updated_at = NOW()
       WHERE id = $5 AND tenant_id = $6`,
            [
                req.body.mobile_visible,
                req.body.mobile_price ?? null,     // Allow explicit null to clear override
                req.body.mobile_description,
                req.body.mobile_sort_order,
                req.params.id,
                req.tenantId,
            ]
        );
        res.json({ success: true, message: 'Product mobile settings updated' });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// ─── Password reset queue (mobile → POS) — before /:id ───────────────
router.get('/password-reset-requests', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
    try {
        const rows = await getCustomerIdentityService().listPendingPasswordResets(req.tenantId);
        res.json(rows);
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

router.post('/password-reset-requests/:id/complete', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
    try {
        const result = await getCustomerIdentityService().completePasswordResetFromPOS(req.tenantId, req.params.id);
        res.json({ success: true, ...result });
    } catch (error: any) {
        res.status(400).json({ error: error.message });
    }
});

// ─── Reset mobile customer password (shop support) — before /:id ─────
router.put('/customers/:customerId/reset-password', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
    try {
        const { newPassword } = req.body;
        if (!newPassword) {
            return res.status(400).json({ error: 'newPassword is required' });
        }
        const result = await getMobileCustomerService().resetPasswordByShop(
            req.tenantId,
            req.params.customerId,
            newPassword
        );
        res.json(result);
    } catch (error: any) {
        res.status(400).json({ error: error.message });
    }
});

// ─── Mobile Orders List (POS view) ──────────────────────────────────
router.get('/', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
    try {
        const status = req.query.status as string;
        const orders = await getMobileOrderService().getMobileOrdersForPOS(req.tenantId, status);
        res.json(orders);
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// ─── Riders overview + manual assignment (POS) — before GET /:id ─────
router.get('/riders-live-locations', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
    try {
        const { getRiderService } = await import('../../services/riderService.js');
        const riders = await getRiderService().listLiveLocations(req.tenantId);
        res.json({ riders });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

router.get('/riders-overview', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
    try {
        const data = await getMobileOrderService().getPosRidersOverview(req.tenantId);
        res.json(data);
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

/** Reserved inventory snapshot for mobile pipeline (POS report). */
router.get('/reserved-stock-report', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
    try {
        const data = await getMobileOrderService().getReservedStockReport(req.tenantId);
        res.json(data);
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

router.post('/:id/assign-rider', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
    try {
        const riderId = req.body?.riderId as string | undefined;
        if (!riderId) return res.status(400).json({ error: 'riderId is required' });
        const result = await getMobileOrderService().assignRiderManually(req.tenantId, req.params.id, riderId);
        res.json(result);
    } catch (error: any) {
        res.status(400).json({ error: error.message });
    }
});

// ─── Collect Payment (Delivered → Paid) ─────────────────────────────
router.put('/:id/collect-payment', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
    try {
        const { bankAccountId, paymentType } = req.body;
        if (paymentType === 'khata') {
            const result = await getMobileOrderService().collectPaymentKhata(
                req.tenantId, req.params.id, req.userId
            );
            return res.json(result);
        }
        if (!bankAccountId) return res.status(400).json({ error: 'bankAccountId is required' });

        const result = await getMobileOrderService().collectPayment(
            req.tenantId, req.params.id, bankAccountId, req.userId
        );
        res.json(result);
    } catch (error: any) {
        res.status(400).json({ error: error.message });
    }
});

// ════════════════════════════════════════════════════════════════════
// /:id wildcard routes — MUST be LAST to avoid shadowing named routes
// ════════════════════════════════════════════════════════════════════

// ─── Order detail ───────────────────────────────────────────────────
router.get('/:id', checkRole(['admin', 'pos_cashier', 'accountant']), async (req: any, res) => {
    try {
        const order = await getMobileOrderService().getOrderDetail(req.tenantId, req.params.id);
        if (!order) return res.status(404).json({ error: 'Order not found' });
        res.json(order);
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

// ─── Update order status ────────────────────────────────────────────
router.put('/:id/status', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
    try {
        const { status, note } = req.body;
        if (!status) return res.status(400).json({ error: 'Status is required' });

        const result = await getMobileOrderService().updateOrderStatus(
            req.tenantId, req.params.id, status,
            req.userId, 'shop_user', note
        );
        res.json(result);
    } catch (error: any) {
        res.status(400).json({ error: error.message });
    }
});

// ─── Mark order as synced to POS ────────────────────────────────────
router.put('/:id/synced', checkRole(['admin', 'pos_cashier']), async (req: any, res) => {
    try {
        await getMobileOrderService().markOrderSynced(req.tenantId, req.params.id);
        res.json({ success: true });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
});

export default router;
