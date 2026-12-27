import {occurrence} from '../../services/expenseSchedule.js';
import {tenantTodayYmd} from '../../utils/shopTimezone.js';
import {recordReceipt,receiptInventory} from '../../services/postingRoles.js';
import {getDatabaseService} from '../../services/databaseService.js';
import { editionRouter } from '../editionRouter.js';
import { idempotent } from '../../services/idempotency.js';
import express from 'express';
import { getExpenseService } from '../../services/expenseService.js';
import { checkRole } from '../../middleware/roleMiddleware.js';
import { errorBody } from '../../services/corrections/types.js';
import * as fs from 'fs';
import {createHash,randomUUID} from 'node:crypto';
import {isOffline} from '../../config/edition.js';
import multer from 'multer';
import path from 'path';

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const uploadDir = path.resolve(process.cwd(), 'uploads/expense');
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (_req, file, cb) => {
    const unique = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, 'expense-' + unique + path.extname(file.originalname || ''));
  },
});
const upload = multer({ storage });

const router = editionRouter('shop/expenses');

// Roles: admin full, accountant/manager create+view, cashier view only
const canCreate = ['admin', 'accountant'];
const canManage = ['admin', 'accountant'];
const canView = ['admin', 'accountant', 'pos_cashier'];

// Standalone receipts are content-addressed within a shop. Use an authenticated
// expense read for preview. Dotfiles are never served by the static upload mount.
const photo=multer({storage:multer.memoryStorage(),limits:{files:1,fileSize:5*1024*1024}}).single('attachment');
const ownerTag=(tenant:string)=>createHash('sha256').update(tenant).digest('hex');
const receiptDir=()=>path.resolve(process.cwd(),'uploads/expense');
function receiptFile(tenant:string,url:unknown){
  if(!tenant || typeof url!=='string' || !url.startsWith('/uploads/expense/.r8-'+ownerTag(tenant)+'-') ||
    !/^\/uploads\/expense\/\.r8-[a-f0-9]{64}-[a-f0-9]{64}\.(png|jpg)$/.test(url))return;
  return path.join(receiptDir(),path.basename(url));
}
const receivePhoto: express.RequestHandler=(req:any,res,next)=>{
  if(!isOffline() || req.query.receipt!=='1')return upload.single('attachment')(req,res,next);
  photo(req,res,async err=>{
    const bytes:Buffer|undefined=req.file?.buffer;
    if(err||!req.tenantId||!bytes)return res.status(400).json({error:'Select one receipt image up to 5 MB.'});
    const ext=bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))?'png':
      bytes.subarray(0,3).equals(Buffer.from('ffd8ff','hex'))?'jpg':null;
    if(!ext)return res.status(400).json({error:'Use a JPEG or PNG receipt.'});
    const name='.r8-'+ownerTag(req.tenantId)+'-'+createHash('sha256').update(bytes).digest('hex')+'.'+ext;
    const dest=path.join(receiptDir(),name);
    const tmp=path.join(receiptDir(),'.partial-'+randomUUID());
    try{
      await fs.promises.mkdir(receiptDir(),{recursive:true});
      await fs.promises.writeFile(tmp,bytes,{flag:'wx',mode:0o600});
      try{await fs.promises.link(tmp,dest)}
      catch(e:any){if(e.code!=='EEXIST'||!(await fs.promises.readFile(dest)).equals(bytes))throw e}
      await recordReceipt(getDatabaseService(),req.tenantId,'/uploads/expense/'+name,req.user?.userId);
      res.json({attachmentUrl:'/uploads/expense/'+name});
    }catch{res.status(500).json({error:'Photo upload failed. Retry before saving.'})}
    finally{await fs.promises.unlink(tmp).catch(()=>{})}
  });
};
router.post('/upload-attachment', checkRole(canCreate), receivePhoto, (req: any, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  res.json({ attachmentUrl: `/uploads/expense/${req.file.filename}` });
});

router.get('/receipt-review',checkRole(['admin']),async(req:any,res)=>{
  try{res.set('Cache-Control','no-store').json(await receiptInventory(getDatabaseService(),req.tenantId))}
  catch{res.status(503).json({error:'Receipt inventory unavailable. Retain all files.'})}
});
router.get('/categories', checkRole(canView), async (req: any, res) => {
  try {
    const includeInactive = req.query.includeInactive === 'true' || req.query.includeInactive === '1';
    const categories = await getExpenseService().getCategories(req.tenantId, includeInactive);
    res.json(categories);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.post('/categories', checkRole(['admin']), async (req: any, res) => {
  try {
    const category = await getExpenseService().createCategory(req.tenantId, req.body);
    res.status(201).json(category);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.put('/categories/:id', checkRole(['admin']), async (req: any, res) => {
  try {
    const updated = await getExpenseService().updateCategory(req.tenantId, req.params.id, req.body);
    res.json(updated);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

export function normalizeExpenseBody(body: any) {
  const pm = body?.paymentMethod;
  let paymentMethod = pm;
  if (typeof pm === 'string') {
    const u = pm.toUpperCase();
    if (u === 'CASH' || u === 'BANK' || u === 'OTHER') paymentMethod = u;
    else if (pm === 'Cash') paymentMethod = 'CASH';
    else if (pm === 'Bank') paymentMethod = 'BANK';
    else if (pm === 'Credit') paymentMethod = 'OTHER';
  }
  return { ...body, paymentMethod };
}

router.post('/', checkRole(canCreate), idempotent('expense.create'), async (req: any, res) => {
  try {
    if(isOffline() && req.body?.attachmentUrl){
      const file=receiptFile(req.tenantId,req.body.attachmentUrl);
      if(!file||!fs.existsSync(file))return res.status(400).json({error:'Select your receipt again.'});
    }
    const created = await getExpenseService().createExpense(req.tenantId, {
      ...normalizeExpenseBody(req.body),
      createdBy: req.user?.userId,
      counterCash: { reserved:req.app.locals.hybridAccountRoles,role: req.userRole, request: req.body?.cashSource ?? null },
    });
    res.status(201).json(created);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
  }
});

router.get('/', checkRole(canView), async (req: any, res) => {
  try {
    const filters: any = {
      fromDate: req.query.fromDate as string,
      toDate: req.query.toDate as string,
      categoryId: req.query.categoryId as string,
      accountId: req.query.accountId as string,
      vendorId: req.query.vendorId as string,
      paymentMethod: req.query.paymentMethod as string,
      search: req.query.search as string,
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
      offset: req.query.offset ? parseInt(req.query.offset as string, 10) : undefined,
    };
    const result = await getExpenseService().listExpenses(req.tenantId, filters);
    res.json(result);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

// Recurring (must be before /:id)
router.get('/recurring/list', checkRole(canView), async (req: any, res) => {
  try {
    const list = await getExpenseService().listRecurring(req.tenantId);
    res.json(list);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.post('/recurring', checkRole(canCreate), async (req: any, res) => {
  try {
    const created = await getExpenseService().createRecurring(req.tenantId, req.body);
    res.status(201).json(created);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.post('/recurring/change',checkRole(canManage),async(req:any,res)=>{
  try{
    if(req.body?.confirmed!==true||!['edit','future','skip'].includes(req.body.action))return res.status(400).json({error:'Confirm the schedule change.'})
    await getDatabaseService().transaction(async c=>occurrence(c,req.tenantId,req.user.userId,req.body))
    res.json({ok:true})
  }catch(e:any){res.status(e.statusCode||500).json({error:e.message})}
});
router.post('/recurring/process-due', checkRole(canManage), async (req: any, res) => {
  try {
    const upToDate = (req.body.upToDate as string) || await tenantTodayYmd(req.tenantId);
    const result = await getExpenseService().processDueRecurring(
      req.tenantId,
      upToDate,
      req.user?.userId,
      req.userRole ?? null
    );
    res.json(result);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

// Reports (must be before /:id)
router.get('/reports/monthly-summary', checkRole(canView), async (req: any, res) => {
  try {
    const year = parseInt(req.query.year as string, 10) || new Date().getFullYear();
    const month = parseInt(req.query.month as string, 10) || new Date().getMonth() + 1;
    const data = await getExpenseService().getMonthlySummary(req.tenantId, year, month);
    res.json(data);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.get('/reports/summary', checkRole(canView), async (req: any, res) => {
  try {
    const from = (req.query.fromDate as string) || new Date(new Date().setMonth(new Date().getMonth() - 1)).toISOString().slice(0, 10);
    const to = (req.query.toDate as string) || new Date().toISOString().slice(0, 10);
    const categoryId = req.query.categoryId as string | undefined;
    const accountId = req.query.accountId as string | undefined;
    const data = await getExpenseService().getExpenseSummary(req.tenantId, from, to, { categoryId, accountId });
    res.json(data);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.get('/reports/monthly-trend', checkRole(canView), async (req: any, res) => {
  try {
    const from = (req.query.fromDate as string) || new Date(new Date().setMonth(new Date().getMonth() - 11)).toISOString().slice(0, 10);
    const to = (req.query.toDate as string) || new Date().toISOString().slice(0, 10);
    const categoryId = req.query.categoryId as string | undefined;
    const accountId = req.query.accountId as string | undefined;
    const data = await getExpenseService().getMonthlyExpenseTrend(req.tenantId, from, to, { categoryId, accountId });
    res.json(data);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.get('/reports/category-wise', checkRole(canView), async (req: any, res) => {
  try {
    const from = (req.query.fromDate as string) || new Date(new Date().setMonth(new Date().getMonth() - 1)).toISOString().slice(0, 10);
    const to = (req.query.toDate as string) || new Date().toISOString().slice(0, 10);
    const accountId = req.query.accountId as string | undefined;
    const data = await getExpenseService().getCategoryWiseReport(req.tenantId, from, to, accountId);
    res.json(data);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.get('/reports/expense-vs-revenue', checkRole(canView), async (req: any, res) => {
  try {
    const from = (req.query.fromDate as string) || new Date(new Date().setMonth(new Date().getMonth() - 1)).toISOString().slice(0, 10);
    const to = (req.query.toDate as string) || new Date().toISOString().slice(0, 10);
    const data = await getExpenseService().getExpenseVsRevenue(req.tenantId, from, to);
    res.json(data);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.get('/reports/vendor', checkRole(canView), async (req: any, res) => {
  try {
    const from = req.query.fromDate as string | undefined;
    const to = req.query.toDate as string | undefined;
    const data = await getExpenseService().getVendorExpenseReport(req.tenantId, from, to);
    res.json(data);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.get('/:id', checkRole(canView), async (req: any, res) => {
  try {
    const expense = await getExpenseService().getExpenseById(req.tenantId, req.params.id);
    if (!expense) return res.status(404).json({ error: 'Expense not found' });
    if(req.query.receipt==='1' && isOffline()){
      const file=receiptFile(req.tenantId,expense.attachmentUrl);
      if(!file||!fs.existsSync(file))return res.sendStatus(404);
      res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
      return res.sendFile(file,{dotfiles:'allow'});
    }
    res.json(expense);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

router.delete('/:id', checkRole(canManage), async (req: any, res) => {
  try {
    await getExpenseService().deleteExpense(req.tenantId, req.params.id);
    res.json({ success: true });
  } catch (e: any) {
    res.status(e.statusCode || 500).json(errorBody(e));
  }
});

export default router;
