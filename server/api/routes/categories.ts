import { editionRouter } from '../editionRouter.js';
/**
 * WP-20 — /api/shop/categories. Every role can read (pickers, POS, reports); only the owner (admin)
 * creates, renames, moves, merges, archives, restores, assigns or deletes (owner decision 2, all editions).
 */
import express from 'express';
import { checkRole } from '../../middleware/roleMiddleware.js';
import { getCategoryService } from '../../services/categories/categoryService.js';

const router = editionRouter('shop/categories');
const ownerOnly = checkRole(['admin']);
const flag = (v: unknown) => v === '1' || v === 'true';

function fail(res: express.Response, error: any) {
  const status = error?.statusCode || 500;
  res.status(status).json({ error: error?.message || 'Category request failed' });
}

function showOnFrom(body: any) {
  const s = body?.showOn;
  if (!s || typeof s !== 'object') return undefined;
  const out: { pos?: boolean; reports?: boolean; mobile?: boolean } = {};
  for (const k of ['pos', 'reports', 'mobile'] as const) if (typeof s[k] === 'boolean') out[k] = s[k];
  return out;
}

router.get('/', async (req: any, res) => {
  try {
    res.json(
      await getCategoryService().list(req.tenantId, {
        includeArchived: flag(req.query.includeArchived),
        withCounts: flag(req.query.withCounts),
      })
    );
  } catch (e) {
    fail(res, e);
  }
});

router.get('/overview', async (req: any, res) => {
  try {
    res.json(await getCategoryService().overview(req.tenantId, flag(req.query.includeArchived)));
  } catch (e) {
    fail(res, e);
  }
});

router.get('/:id/stats', checkRole(['admin', 'accountant']), async (req: any, res) => {
  try {
    const days = Number(req.query.days) || 30;
    res.json(await getCategoryService().stats(req.tenantId, req.params.id, days));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/', ownerOnly, async (req: any, res) => {
  try {
    const id = await getCategoryService().create(req.tenantId, {
      name: req.body?.name,
      parentId: req.body?.parentId ?? null,
      mobileIconUrl: req.body?.mobileIconUrl ?? null,
      showOn: showOnFrom(req.body),
    });
    res.status(201).json({ id, message: 'Category created' });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/assign', ownerOnly, async (req: any, res) => {
  try {
    res.json(await getCategoryService().assign(req.tenantId, req.body?.productIds, req.body?.categoryId ?? null));
  } catch (e) {
    fail(res, e);
  }
});

router.put('/:id', ownerOnly, async (req: any, res) => {
  try {
    const body = req.body ?? {};
    await getCategoryService().update(
      req.tenantId,
      req.params.id,
      { name: body.name, parentId: body.parentId ?? null, mobileIconUrl: body.mobileIconUrl, showOn: showOnFrom(body) },
      Object.prototype.hasOwnProperty.call(body, 'parentId')
    );
    res.json({ success: true, message: 'Category updated' });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/:id/merge', ownerOnly, async (req: any, res) => {
  try {
    res.json(await getCategoryService().merge(req.tenantId, req.params.id, String(req.body?.intoId ?? '')));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/:id/archive', ownerOnly, async (req: any, res) => {
  try {
    const body = req.body ?? {};
    const moveItemsTo = Object.prototype.hasOwnProperty.call(body, 'moveItemsTo') ? body.moveItemsTo ?? null : undefined;
    res.json(await getCategoryService().archive(req.tenantId, req.params.id, moveItemsTo));
  } catch (e) {
    fail(res, e);
  }
});

router.post('/:id/restore', ownerOnly, async (req: any, res) => {
  try {
    await getCategoryService().restore(req.tenantId, req.params.id);
    res.json({ success: true });
  } catch (e) {
    fail(res, e);
  }
});

router.delete('/:id', ownerOnly, async (req: any, res) => {
  try {
    await getCategoryService().remove(req.tenantId, req.params.id);
    res.json({ success: true, message: 'Category deleted' });
  } catch (e) {
    fail(res, e);
  }
});

export default router;
