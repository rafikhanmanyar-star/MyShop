import {monthlySpend,mergeActuals,summarize} from './budgetSpend.js';
import {tenantTodayYmd} from '../utils/shopTimezone.js';
import { verifiedPosContact } from './verifiedBuyer.js';
import { getDatabaseService } from './databaseService.js';

export interface BudgetItemInput {
    productId: string;
    plannedQuantity: number;
    plannedPrice?: number;
}

export interface BudgetCreateInput {
    month: number;
    year: number;
    type: 'Fixed' | 'Flexible';
    items: BudgetItemInput[];
    revision?: string;
    confirmation?: { previous: number; next: number; action: 'switch' | 'revise' };
    saveOverTarget?: boolean;
}

export interface SuggestedItem {
    product_id: string;
    product_name: string;
    product_sku: string;
    image_url: string | null;
    retail_price: number;
    suggested_qty: number;
    suggested_amount: number;
    last_month_qty: number;
    last_month_amount: number;
    purchase_count: number;
    is_frequent: boolean;
}

type BudgetPurchase = { productId: string, quantity: number, subtotal: number };

export class BudgetService {
    private db = getDatabaseService();

    async createOrUpdateBudget(tenantId: string, customerId: string, input: BudgetCreateInput) {
        return this.db.transaction(async (client) => {
            const {month,year,type,confirmation} = input;
            if (!Number.isInteger(month) || month<1 || month>12 || !Number.isInteger(year)
                || !['Flexible','Fixed'].includes(type) || !Array.isArray(input.items) || !input.items.length)
                throw Error('Check the plan month, mode and products.');
            if (new Set(input.items.map(item => item.productId)).size !== input.items.length)
                throw Error('Duplicate product. Keep each product on one line and retry with the corrected quantity.');
            const [old] = await client.query(
                'SELECT *,updated_at::text AS revision FROM budgets WHERE tenant_id=$1 AND customer_id=$2 AND month=$3 AND year=$4 FOR UPDATE',
                [tenantId,customerId,month,year]);
            if (old?.revision !== input.revision || (old && old.status !== 'active'))
                throw Error('The saved plan changed or is closed. Reopen it before saving.');
            let totalAmount = 0;
            const itemsToInsert: any[] = [];

            for (const item of input.items) {
                const product = await client.query('SELECT retail_price FROM shop_products WHERE id = $1 AND tenant_id = $2',[item.productId,tenantId]);
                if (!product.length) throw Error('This product is unavailable for saved plans. Keep your draft.');
                let price = item.plannedPrice;
                if (price === undefined || price === null || isNaN(Number(price))) {
                    price = parseFloat(product[0].retail_price);
                }
                const p = Number(price) || 0;
                const q = Number(item.plannedQuantity) || 0;
                if (!Number.isFinite(p+q) || p < 0 || q <= 0 || p!==Number(p.toFixed(2)) || q!==Number(q.toFixed(2)))
                    throw Error('Use a nonnegative price and positive quantity with at most two decimals.');
                const cents = Math.round(Math.round(p*100)*Math.round(q*100)/100);
                if (!Number.isSafeInteger(cents*100)) throw Error('Check the line amount.');
                const itemTotal = cents / 100;
                totalAmount += cents;

                itemsToInsert.push({
                    productId: item.productId,
                    plannedQuantity: q,
                    plannedPrice: p,
                    plannedTotal: itemTotal
                });
            }

            const planned = totalAmount / 100;
            const prior = Number(old?.total_budget_amount);
            const switching = old && old.budget_type !== type;
            let target = old && !switching && type==='Fixed' ? prior : planned;
            if (confirmation?.action==='revise') {
                if (!old || switching || type!=='Fixed' || !Number.isFinite(confirmation.next)
                    || confirmation.next<0 || confirmation.next!==Number(confirmation.next.toFixed(2)))
                    throw Error('Review the new Fixed target.');
                target = confirmation.next;
            }
            if (confirmation || (switching && target!==prior)) {
                if (!old || confirmation?.previous!==prior || confirmation.next!==target ||
                    confirmation.action!==(switching?'switch':'revise'))
                    throw Error('Confirm the old and new targets first.');
            }
            if (planned>target && input.saveOverTarget!==true) throw Error('Plan exceeds target. Choose Save anyway to continue.');
            const budgetRes = await client.query(`
                INSERT INTO budgets (
                    tenant_id, customer_id, month, year, total_budget_amount, budget_type, status
                ) VALUES ($1, $2, $3, $4, $5, $6, 'active')
                ON CONFLICT (tenant_id, customer_id, month, year)
                DO UPDATE SET total_budget_amount = EXCLUDED.total_budget_amount,
                    budget_type = EXCLUDED.budget_type, updated_at = clock_timestamp()
                WHERE budgets.updated_at::text = $7 AND budgets.status='active'
                RETURNING id, updated_at::text AS revision
            `, [tenantId, customerId, month, year, target, type, input.revision ?? null]);
            if (!budgetRes.length) throw Error('A plan exists for this month. Reopen it before editing.');
            const budgetId = budgetRes[0].id;

            await client.query('DELETE FROM budget_items WHERE budget_id = $1 AND tenant_id = $2', [budgetId, tenantId]);

            for (const item of itemsToInsert) {
                await client.query(`
                    INSERT INTO budget_items (
                        tenant_id, budget_id, product_id, planned_quantity, planned_price, planned_total
                    ) VALUES ($1, $2, $3, $4, $5, $6)
                `, [tenantId, budgetId, item.productId, item.plannedQuantity, item.plannedPrice, item.plannedTotal]);
            }

            await this.reconcileBudgetActuals(client, tenantId, customerId, input.month, input.year, budgetId);

            return { id: budgetId, revision:budgetRes[0].revision, total_budget_amount: target, planned };
        });
    }

    async getBudgets(tenantId: string, customerId: string) {
        return this.db.query(
            `SELECT * FROM budgets WHERE tenant_id = $1 AND customer_id = $2 ORDER BY year DESC, month DESC`,
            [tenantId, customerId]
        );
    }

    async getBudgetDetail(tenantId: string, budgetId: string) {
        const budgets = await this.db.query(
            `SELECT *,updated_at::text AS revision FROM budgets WHERE id = $1 AND tenant_id = $2`,
            [budgetId, tenantId]
        );
        if (budgets.length === 0) return null;

        const items = await this.db.query(
            // Read through the runtime role's existing tenant policies. The legacy view
            // joins products on their local ID alone and isn't granted to the API.
            `SELECT bi.id AS budget_item_id, bi.budget_id, bi.tenant_id, bi.product_id,
                    p.name AS product_name, p.sku AS product_sku, p.image_url, p.unit,
                    bi.planned_quantity, bi.actual_quantity, bi.planned_price,
                    bi.planned_total, bi.actual_amount,
                    (bi.planned_total - bi.actual_amount) AS variance_amount,
                    CASE WHEN bi.planned_total = 0 THEN 0
                         ELSE ((bi.actual_amount - bi.planned_total) / bi.planned_total) * 100
                    END AS variance_percentage
             FROM budget_items bi
             JOIN shop_products p ON p.tenant_id=bi.tenant_id AND p.id=bi.product_id
             WHERE bi.budget_id=$1 AND bi.tenant_id=$2
             ORDER BY bi.id`,
            [budgetId, tenantId]
        );

        const plan=budgets[0];
        const spend=await monthlySpend(this.db,tenantId,plan.customer_id,plan.month,plan.year);
        return {...plan,items:mergeActuals(items,spend),actualAvailable:spend.lines!==null,actualSource:spend.source};
    }

    async getMonthlySummary(tenantId: string, customerId: string, month: number, year: number) {
        const budgets = await this.db.query(
            `SELECT * FROM budgets WHERE tenant_id = $1 AND customer_id = $2 AND month = $3 AND year = $4`,
            [tenantId, customerId, month, year]
        );
        if (budgets.length === 0) return null;

        const detail=await this.getBudgetDetail(tenantId,budgets[0].id);
        return detail?.customer_id===customerId?summarize(detail):null;
    }

    /**
     * Generate auto-suggested budget based on last month's actual purchases.
     * Uses +10% buffer on quantities and amounts.
     * Also flags frequently purchased items (bought 2+ of last 3 months).
     */
    async getAutoSuggestedBudget(tenantId: string, customerId: string, targetMonth: number, targetYear: number): Promise<{ suggestions: SuggestedItem[], hasData: boolean }> {
        const seen=new Map<string,number>();
        let salesData:any[]=[];
        for(let i=1;i<=3;i++){
            const day=new Date(Date.UTC(targetYear,targetMonth-1-i,1));
            const {lines}=await monthlySpend(this.db,tenantId,customerId,day.getUTCMonth()+1,day.getUTCFullYear());
            if(i===1){
                if(!lines?.length)return {suggestions:[],hasData:false};
                salesData=lines.map(l=>({...l,total_qty:l.quantity,total_amount:l.subtotal}))
                  .sort((a,b)=>b.total_amount-a.total_amount||a.product_id.localeCompare(b.product_id));
            }
            for(const l of lines??[])seen.set(l.product_id,(seen.get(l.product_id)??0)+1);
        }
        const frequentSet=new Set([...seen].filter(([,n])=>n>=2).map(([id])=>id));

        const productIds = salesData.map((s: any) => s.product_id);
        const placeholders = productIds.map((_: string, i: number) => `$${i + 2}`).join(',');
        const productsResult = await this.db.query(
            `SELECT id, name, sku, retail_price, mobile_price, image_url, unit
             FROM shop_products
             WHERE id IN (${placeholders}) AND tenant_id = $1
               AND COALESCE(mobile_price, retail_price) > 0`,
            [tenantId, ...productIds]
        );

        const productMap = new Map(productsResult.map((p: any) => [p.id, p]));

        const suggestions: SuggestedItem[] = salesData
            .filter((s: any) => productMap.has(s.product_id))
            .map((s: any) => {
                const product = productMap.get(s.product_id)!;
                const lastQty = parseFloat(s.total_qty) || 0;
                const lastAmt = parseFloat(s.total_amount) || 0;
                const suggestedQty = Math.ceil(lastQty * 1.1);
                const currentPrice =
                    product.mobile_price != null && String(product.mobile_price) !== ''
                        ? parseFloat(product.mobile_price) || 0
                        : parseFloat(product.retail_price) || 0;
                return {
                    product_id: s.product_id,
                    product_name: product.name,
                    product_sku: product.sku,
                    image_url: product.image_url,
                    unit: product.unit,
                    retail_price: currentPrice,
                    suggested_qty: suggestedQty,
                    suggested_amount: currentPrice * suggestedQty,
                    last_month_qty: lastQty,
                    last_month_amount: lastAmt,
                    purchase_count: parseInt(s.purchase_count) || 0,
                    is_frequent: frequentSet.has(s.product_id),
                };
            });

        return { suggestions, hasData: true };
    }

    /**
     * Get a budget alert/notification status for the customer.
     */
    async getBudgetAlerts(tenantId: string, customerId: string) {
        const [year,month,dayOfMonth]=(await tenantTodayYmd(tenantId)).split('-').map(Number);
        const daysInMonth = new Date(year, month, 0).getDate();

        const alerts: { type: string; message: string; severity: 'info' | 'warning' | 'danger' }[] = [];

        const summary = await this.getMonthlySummary(tenantId, customerId, month, year);

        if (summary?.actualAvailable && summary.totalActual!==null && summary.progress!==null) {
            if (summary.totalActual === summary.totalBudget) {
                alerts.push({ type:'reached',message:'Monthly target reached',severity:'info' });
            } else if (summary.totalActual > summary.totalBudget) {
                alerts.push({ type: 'exceeded', message: `You have exceeded your monthly budget by Rs. ${(summary.totalActual-summary.totalBudget).toFixed(2)}`, severity: 'danger' });
            } else if (summary.progress >= 80) {
                alerts.push({ type: 'near_limit', message: `You have used ${Math.floor(summary.progress)}% of your monthly budget`, severity: 'warning' });
            }

            if (dayOfMonth >= 25 && summary.progress < 100) {
                const projectedSpend = (summary.totalActual / dayOfMonth) * daysInMonth;
                if (projectedSpend > summary.totalBudget) {
                    alerts.push({ type: 'projected_exceed', message: `At this rate, you may exceed your budget by month end`, severity: 'warning' });
                }
            }
        }

        if (!summary && dayOfMonth <= 5) {
            let prevMonth = month - 1;
            let prevYear = year;
            if (prevMonth < 1) { prevMonth = 12; prevYear--; }
            const prevBudget = await this.getMonthlySummary(tenantId, customerId, prevMonth, prevYear);
            if (prevBudget) {
                alerts.push({ type: 'new_month', message: `Create your budget for this month based on last month's spending`, severity: 'info' });
            }
        }

        if (dayOfMonth >= daysInMonth - 2 && summary) {
            alerts.push({ type: 'month_end', message: `Your monthly budget is ready for review`, severity: 'info' });
        }

        return { alerts, hasBudget: !!summary, month, year };
    }

    async updatePosActuals(client: any, tenantId: string, contactId: string, items: BudgetPurchase[]) {
        const linked = await client.query(verifiedPosContact, [tenantId, contactId]);
        if (linked.length === 1) await this.updateActualsFromOrder(client, tenantId, contactId, items);
    }

    async updateActualsFromOrder(client: any, tenantId: string, customerId: string, items: BudgetPurchase[]) {
        // Legacy cache for current active plans only. Reads always reconcile from
        // signed source documents, including returns and late or duplicate delivery.
        const [year,month]=(await tenantTodayYmd(tenantId)).split('-').map(Number);
        const [plan]=await client.query(
            "SELECT id FROM budgets WHERE tenant_id=$1 AND customer_id=$2 AND month=$3 AND year=$4 AND status='active' FOR UPDATE",
            [tenantId,customerId,month,year]);
        if(plan)await this.reconcileBudgetActuals(client,tenantId,customerId,month,year,plan.id);
    }

    private async reconcileBudgetActuals(client:any, tenantId:string, customerId:string, month:number, year:number, budgetId:string) {
        const spend=await monthlySpend(client,tenantId,customerId,month,year);
        if (!spend.lines) return;
        await client.query('UPDATE budget_items SET actual_amount=0,actual_quantity=0 WHERE tenant_id=$1 AND budget_id=$2',[tenantId,budgetId]);
        for(const l of spend.lines){
            const args=[tenantId,budgetId,l.product_id,l.quantity,l.subtotal];
            const found=await client.query(`UPDATE budget_items SET actual_quantity=$4,actual_amount=$5
                WHERE tenant_id=$1 AND budget_id=$2 AND product_id=$3 RETURNING id`,args);
            if(!found.length)await client.query(`INSERT INTO budget_items
                (tenant_id,budget_id,product_id,planned_quantity,planned_price,planned_total,actual_quantity,actual_amount)
                VALUES($1,$2,$3,0,0,0,$4,$5)`,args);
        }
    }

    async cloneBudget(tenantId: string, customerId: string, sourceBudgetId: string, targetMonth: number, targetYear: number) {
        return this.db.transaction(async (client) => {
            const sourceBudget = await client.query(
                'SELECT * FROM budgets WHERE id = $1 AND tenant_id = $2 AND customer_id = $3',
                [sourceBudgetId, tenantId, customerId]
            );
            if (sourceBudget.length === 0) throw new Error('Source budget not found');

            const sourceItems = await client.query(
                'SELECT * FROM budget_items WHERE budget_id = $1 AND tenant_id = $2 AND planned_quantity > 0',
                [sourceBudgetId, tenantId]
            );

            const input: BudgetCreateInput = {
                month: targetMonth,
                year: targetYear,
                type: sourceBudget[0].budget_type,
                items: sourceItems.map((i: any) => ({
                    productId: i.product_id,
                    plannedQuantity: i.planned_quantity,
                    plannedPrice: i.planned_price
                }))
            };

            return this.createOrUpdateBudget(tenantId, customerId, input);
        });
    }

    /**
     * Close previous month's budget if still active.
     */
    async closePreviousMonthBudget(tenantId: string, customerId: string) {
        const [year,month]=(await tenantTodayYmd(tenantId)).split('-').map(Number);
        let prevMonth=month-1,prevYear=year;
        if (prevMonth < 1) { prevMonth = 12; prevYear--; }

        await this.db.query(
            `UPDATE budgets SET status = 'closed', updated_at = NOW() 
             WHERE tenant_id = $1 AND customer_id = $2 AND month = $3 AND year = $4 AND status = 'active'`,
            [tenantId, customerId, prevMonth, prevYear]
        );
    }
}

let budgetServiceInstance: BudgetService | null = null;
export function getBudgetService(): BudgetService {
    if (!budgetServiceInstance) {
        budgetServiceInstance = new BudgetService();
    }
    return budgetServiceInstance;
}
