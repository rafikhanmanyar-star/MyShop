
import {getSetupStatus} from '../../../config/edition';
import React, { useState } from 'react';
import {useAuth} from '../../../context/AuthContext';
import { useAccounting } from '../../../context/AccountingContext';
import { CURRENCY, ICONS } from '../../../constants';
import Card from '../../ui/Card';

export function allZero(a:any){
  return [a.balance,a.totalDebit,a.totalCredit].every(v=>v===0);
}

const FinancialStatements: React.FC = () => {
    const {
        totalRevenue, grossProfit, netMargin, totalCOGS, totalExpenses,
        netProfit, accounts, totalAssets, totalLiabilities, totalEquity,
        receivablesTotal, customerAdvances, inventoryEquityAdjustment, inventoryBookDifference, salesBySource, loading
    } = useAccounting();

    const [statementType, setStatementType] = useState<'pnl' | 'balanceSheet'>('pnl');

    const {tenant}=useAuth();
    const [hidden,setHidden]=useState({pnl:false,balanceSheet:false});
    const hide=hidden[statementType];
    const visible=(a:any)=>!hide||!allZero(a);
    const advances = Math.max(0, Number(customerAdvances) || 0);
    const invAdj = Number(inventoryEquityAdjustment) || 0; // 0 since uat.30: inventory is shown as booked
    const invDiff = Number(inventoryBookDifference) || 0;
    const isTradeReceivable = (a: any) =>
        a?.code === '11201' || a?.code === 'AST-120' ||
        (a?.type === 'Asset' && /^trade\s+receivable/i.test(String(a?.name || '')));
    const isInventoryAcct = (a: any) =>
        a?.type === 'Asset' && (/^113\d{2}$/.test(String(a?.code || '')) || a?.code === 'AST-110');

    // Expense accounts
    const expenseAccounts = accounts.filter((a: any) => a.type === 'Expense' && visible(a));
    const incomeAccounts = accounts.filter((a: any) => a.type === 'Income' && visible(a));
    const assetAccounts = accounts.filter((a: any) => a.type === 'Asset');
    // Primary inventory account that absorbs the live-valuation adjustment (so the asset line
    // items still foot to Total Assets when there are several 113xx accounts).
    const primaryInventoryId =
        (assetAccounts.find((a: any) => a.code === '11301' || a.code === 'AST-110') ||
            assetAccounts.find((a: any) => isInventoryAcct(a)))?.id ?? null;

    const posRevenue = salesBySource?.pos?.totalRevenue || 0;
    const mobileRevenue = salesBySource?.mobile?.netRevenue ?? salesBySource?.mobile?.totalRevenue ?? 0;

    return (
        <div className="space-y-6 animate-fade-in flex flex-col h-full shadow-inner">
            <div className="flex flex-wrap justify-between items-center mb-4 print:hidden">
                <div className="flex gap-2 p-1 bg-card dark:bg-slate-900 border border-border dark:border-slate-700 rounded-xl">
                    <button
                        onClick={() => setStatementType('pnl')}
                        className={`px-6 py-2 rounded-lg text-xs font-bold transition-all ${statementType === 'pnl' ? 'bg-slate-900 dark:bg-indigo-600 text-white shadow-xl' : 'text-muted-foreground hover:bg-muted/50 dark:hover:bg-slate-800'
                            }`}
                    >
                        Profit & Loss
                    </button>
                    <button
                        onClick={() => setStatementType('balanceSheet')}
                        className={`px-6 py-2 rounded-lg text-xs font-bold transition-all ${statementType === 'balanceSheet' ? 'bg-slate-900 dark:bg-indigo-600 text-white shadow-xl' : 'text-muted-foreground hover:bg-muted/50 dark:hover:bg-slate-800'
                            }`}
                    >
                        Balance Sheet
                    </button>
                </div>
                <div className="flex gap-2">
                    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={hide} onChange={e=>setHidden({...hidden,[statementType]:e.target.checked})}/>Hide zero-value accounts</label>
                    <button onClick={()=>window.print()} className="px-4 py-2 bg-card dark:bg-slate-900 border border-border dark:border-slate-700 rounded-xl text-xs font-bold text-muted-foreground hover:bg-muted/50 dark:hover:bg-slate-800 transition-all flex items-center gap-2">
                        {ICONS.print} Print PDF
                    </button>
                </div>
            </div>

            {loading && (
                <div className="text-center py-4">
                    <div className="animate-spin inline-block w-6 h-6 border-2 border-indigo-600 border-t-transparent rounded-full"></div>
                </div>
            )}

            <style>{'@media print {body:has(.financial-print) *:not(:has(.financial-print)):not(.financial-print):not(.financial-print *){display:none!important} body:has(.financial-print), body *:has(.financial-print), .financial-print{display:block!important;height:auto!important;max-height:none!important;overflow:visible!important;position:static!important;box-shadow:none!important;animation:none!important} .financial-print *{color:#111!important;background:white!important}}'}</style>
            <Card className="financial-print border-none dark:border dark:border-slate-700/80 shadow-sm flex-1 overflow-y-auto bg-card dark:bg-slate-900/50 p-6 sm:p-12 w-full min-w-0 max-w-none font-serif border-t-8 border-slate-900 dark:border-t-slate-600 rounded-none shadow-2xl">
                <div className="text-center mb-12">
                    <h2 className="text-2xl font-semibold text-foreground uppercase tracking-[0.2em]">{getSetupStatus()?.shopName||tenant?.company_name||'Shop'}</h2>
                    <p className="text-xs font-bold text-muted-foreground uppercase tracking-widest mt-2">
                        {statementType === 'pnl' ? 'Statement of Comprehensive Income' : 'Statement of Financial Position'}
                    </p>
                    <p className="text-xs text-muted-foreground italic mt-1">All recorded periods · Generated {new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}</p>
                </div>

                {statementType === 'pnl' ? (
                    <div className="space-y-8">
                        {/* Revenue Section */}
                        <div>
                            <div className="flex justify-between border-b-2 border-slate-900 dark:border-slate-600 pb-2 mb-4">
                                <span className="text-sm font-semibold uppercase text-foreground">1. Revenue / Turnover</span>
                                <span className="text-sm font-semibold text-foreground">PKR</span>
                            </div>
                            {incomeAccounts.map((acc: any) => (
                                <div key={acc.id} className="flex justify-between px-4 mb-2 italic">
                                    <span className="text-sm text-muted-foreground">{acc.code} — {acc.name}</span>
                                    <span className="text-sm font-bold text-foreground">{Number(acc.balance).toLocaleString()}</span>
                                </div>
                            ))}
                            {incomeAccounts.length === 0 && (
                                <div className="flex justify-between px-4 mb-2 italic">
                                    <span className="text-sm text-muted-foreground">Total Sales Revenue</span>
                                    <span className="text-sm font-bold text-foreground underline decoration-slate-300 dark:decoration-slate-600">{totalRevenue.toLocaleString()}</span>
                                </div>
                            )}

                            {/* POS vs Mobile Breakdown */}
                            {(posRevenue > 0 || mobileRevenue > 0) && (
                                <div className="mt-3 ml-8 space-y-1 border-l-2 border-border pl-4">
                                    <div className="flex justify-between text-xs">
                                        <span className="text-muted-foreground italic">— POS Sales</span>
                                        <span className="font-mono text-muted-foreground">{posRevenue.toLocaleString()}</span>
                                    </div>
                                    <div className="flex justify-between text-xs">
                                        <span className="text-muted-foreground italic">— Mobile App Orders</span>
                                        <span className="font-mono text-muted-foreground">{mobileRevenue.toLocaleString()}</span>
                                    </div>
                                </div>
                            )}

                            <div className="flex justify-between px-4 font-semibold border-y border-border dark:border-slate-700 py-3 mt-4 bg-muted/80/50 dark:bg-slate-800/50">
                                <span className="text-sm uppercase text-foreground">Total Revenue</span>
                                <span className="text-sm font-mono">{totalRevenue.toLocaleString()}</span>
                            </div>
                        </div>

                        {/* COGS Section */}
                        <div>
                            <div className="flex justify-between border-b-2 border-slate-900 dark:border-slate-600 pb-2 mb-4">
                                <span className="text-sm font-semibold uppercase text-foreground">2. Cost of Sales</span>
                                <span className="text-sm font-semibold text-muted-foreground italic font-mono">(Direct)</span>
                            </div>
                            <div className="flex justify-between px-4 mb-2 italic">
                                <span className="text-sm text-muted-foreground">Direct Cost of Goods Sold</span>
                                <span className="text-sm font-bold text-rose-600">({totalCOGS.toLocaleString()})</span>
                            </div>
                            <div className="flex justify-between px-4 font-semibold uppercase bg-indigo-50/30 dark:bg-indigo-950/40 py-4 border-y-2 border-indigo-100/50 dark:border-indigo-800/50 mt-4 rounded">
                                <span className="text-sm text-indigo-900 dark:text-indigo-200">Gross Profit (Margin: {netMargin.toFixed(1)}%)</span>
                                <span className="text-lg font-mono text-indigo-900 dark:text-indigo-200 tracking-tight">{grossProfit.toLocaleString()}</span>
                            </div>
                        </div>

                        {/* Expenses Section */}
                        <div>
                            <div className="flex justify-between border-b-2 border-slate-900 dark:border-slate-600 pb-2 mb-4">
                                <span className="text-sm font-semibold uppercase text-foreground">3. Operating Expenses</span>
                                <span className="text-sm font-semibold text-muted-foreground italic font-mono">(Indirect)</span>
                            </div>
                            {expenseAccounts.filter(a => !['EXP-500','51001'].includes(a.code)).map((acc: any) => (
                                <div key={acc.id} className="flex justify-between px-4 mb-3 italic group">
                                    <span className="text-sm text-muted-foreground group-hover:pl-2 transition-all">{acc.code} — {acc.name}</span>
                                    <span className="text-sm font-bold text-muted-foreground group-hover:text-foreground">{Number(acc.balance).toLocaleString()}</span>
                                </div>
                            ))}
                            {expenseAccounts.filter(a => !['EXP-500','51001'].includes(a.code)).length === 0 && (
                                <div className="px-4 mb-3 italic text-sm text-slate-300 dark:text-slate-500">No indirect expenses recorded</div>
                            )}
                            <div className="flex justify-between px-4 font-semibold border-y border-dashed border-border py-3 mt-4">
                                <span className="text-sm uppercase text-muted-foreground italic">Total Indirect Costs</span>
                                <span className="text-sm font-mono">({(totalExpenses - totalCOGS).toLocaleString()})</span>
                            </div>
                        </div>

                        {/* Net Profit Section */}
                        <div className="pt-10">
                            <div className="flex justify-between px-8 py-8 bg-slate-900 dark:bg-slate-950 text-white rounded-3xl shadow-2xl relative overflow-hidden group">
                                <div className="absolute top-0 right-0 w-32 h-32 bg-indigo-500/10 rounded-full blur-3xl -mr-16 -mt-16 group-hover:scale-150 transition-transform"></div>
                                <div className="relative z-10">
                                    <p className="text-xs font-semibold uppercase tracking-[0.3em] opacity-60">Net profit</p>
                                    <p className="text-xs italic opacity-40 mt-1">Shop books</p>
                                </div>
                                <div className="relative z-10 text-right">
                                    <p className="text-3xl font-semibold font-mono tracking-tighter">{CURRENCY} {netProfit.toLocaleString()}</p>
                                    <div className="w-full h-1 bg-card/20 mt-2 rounded-full overflow-hidden">
                                        <div className="h-full bg-indigo-400" style={{ width: `${Math.min(100, netMargin)}%` }}></div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                ) : (
                    /* Balance Sheet */
                    <div className="space-y-8">
                        {/* Assets */}
                        <div>
                            <div className="flex justify-between border-b-2 border-slate-900 dark:border-slate-600 pb-2 mb-4">
                                <span className="text-sm font-semibold uppercase text-foreground">Assets</span>
                                <span className="text-sm font-semibold text-foreground">PKR</span>
                            </div>
                            {assetAccounts.map((acc: any) => {
                                // Show Trade Receivables at GROSS debtors (matches Khata Ledger);
                                // the netted customer credit balances are reclassified to liabilities below.
                                let shown = Number(acc.balance) || 0;
                                if (isTradeReceivable(acc)) shown += advances;
                                // Show inventory at live valuation (GL misses opening stock / adjustments);
                                // the gap is offset to equity below so the statement stays balanced.
                                if (acc.id === primaryInventoryId) shown += invAdj;
                                if (!visible(acc)&&shown===0)return null;
                                return (
                                    <div key={acc.id} className="flex justify-between px-4 mb-2 italic">
                                        <span className="text-sm text-muted-foreground">{acc.code} — {acc.name}</span>
                                        <span className="text-sm font-bold text-foreground">{shown.toLocaleString()}</span>
                                    </div>
                                );
                            })}
                            {assetAccounts.length === 0 && (
                                <div className="px-4 text-sm text-slate-300 dark:text-slate-500 italic">No asset accounts</div>
                            )}
                            <div className="flex justify-between px-4 font-semibold border-y border-border dark:border-slate-700 py-3 mt-4 bg-muted/80/50 dark:bg-slate-800/50">
                                <span className="text-sm uppercase text-foreground">Total Assets</span>
                                <span className="text-sm font-mono">{totalAssets.toLocaleString()}</span>
                            </div>
                        </div>

                        {/* Liabilities */}
                        <div>
                            <div className="flex justify-between border-b-2 border-slate-900 dark:border-slate-600 pb-2 mb-4">
                                <span className="text-sm font-semibold uppercase text-foreground">Liabilities</span>
                            </div>
                            {accounts.filter((a: any) => a.type === 'Liability' && visible(a)).map((acc: any) => (
                                <div key={acc.id} className="flex justify-between px-4 mb-2 italic">
                                    <span className="text-sm text-muted-foreground">{acc.code} — {acc.name}</span>
                                    <span className="text-sm font-bold text-foreground">{Number(acc.balance).toLocaleString()}</span>
                                </div>
                            ))}
                            {advances > 0.005 && (
                                <div className="flex justify-between px-4 mb-2 italic">
                                    <span className="text-sm text-muted-foreground">Customer Advances (Khata credit balances)</span>
                                    <span className="text-sm font-bold text-foreground">{advances.toLocaleString()}</span>
                                </div>
                            )}
                            {accounts.filter((a: any) => a.type === 'Liability' && visible(a)).length === 0 && advances <= 0.005 && (
                                <div className="px-4 text-sm text-slate-300 dark:text-slate-500 italic">No liabilities recorded</div>
                            )}
                            <div className="flex justify-between px-4 font-semibold border-y border-border dark:border-slate-700 py-3 mt-4 bg-muted/80/50 dark:bg-slate-800/50">
                                <span className="text-sm uppercase text-foreground">Total Liabilities</span>
                                <span className="text-sm font-mono">{totalLiabilities.toLocaleString()}</span>
                            </div>
                        </div>

                        {/* Equity */}
                        <div>
                            <div className="flex justify-between border-b-2 border-slate-900 dark:border-slate-600 pb-2 mb-4">
                                <span className="text-sm font-semibold uppercase text-foreground">Equity</span>
                            </div>
                            <div className="flex justify-between px-4 mb-2 italic">
                                <span className="text-sm text-muted-foreground">Current earnings (net profit)</span>
                                <span className="text-sm font-bold text-emerald-700 dark:text-emerald-400">{netProfit.toLocaleString()}</span>
                            </div>
                            {Math.abs(invDiff) > 0.005 && (
                                <div className="mx-4 mb-2 rounded-md border border-warning bg-warning-soft px-3 py-2 text-sm text-fg" role="status" data-testid="inventory-book-difference">
                                    Stock on hand at its cost differs from Merchandise Inventory in the books by {invDiff.toLocaleString()}. The balance sheet shows the books; the difference is not added to assets or equity.
                                </div>
                            )}
                            {Math.abs(invAdj) > 0.005 && (
                                <div className="flex justify-between px-4 mb-2 italic">
                                    <span className="text-sm text-muted-foreground">Opening Balance Equity (un-journaled inventory)</span>
                                    <span className="text-sm font-bold text-foreground">{invAdj.toLocaleString()}</span>
                                </div>
                            )}
                            {accounts.filter((a: any) => a.type === 'Equity' && visible(a)).map((acc: any) => (
                                <div key={acc.id} className="flex justify-between px-4 mb-2 italic">
                                    <span className="text-sm text-muted-foreground">{acc.code} — {acc.name}</span>
                                    <span className="text-sm font-bold text-foreground">{Number(acc.balance).toLocaleString()}</span>
                                </div>
                            ))}
                            <div className="flex justify-between px-4 font-semibold border-y border-border dark:border-slate-700 py-3 mt-4 bg-indigo-50/30 dark:bg-indigo-950/40">
                                <span className="text-sm uppercase text-indigo-900 dark:text-indigo-200">Total Equity</span>
                                <span className="text-lg font-mono text-indigo-900 dark:text-indigo-200">{(totalEquity + netProfit).toLocaleString()}</span>
                            </div>
                        </div>

                        <p className="flex justify-between px-4 font-semibold">Total liabilities and equity <span>{(totalLiabilities+totalEquity+netProfit).toLocaleString()}</span></p>
                        {/* Receivables Summary */}
                        {receivablesTotal > 0 && (
                            <div className="p-4 bg-rose-50 dark:bg-rose-950/40 border border-rose-100 dark:border-rose-800/50 rounded-2xl flex items-center gap-4">
                                <div className="p-2 bg-rose-100 dark:bg-rose-900/80 text-rose-600 dark:text-rose-400 rounded-lg">
                                    {ICONS.alertTriangle}
                                </div>
                                <div>
                                    <p className="text-sm font-bold text-rose-900 dark:text-rose-200">Outstanding Receivables</p>
                                    <p className="text-xs text-rose-700 dark:text-rose-300/90">{CURRENCY} {receivablesTotal.toLocaleString()} in accounts receivable from credit sales.</p>
                                </div>
                            </div>
                        )}
                    </div>
                )}

                <div className="mt-20 pt-10 border-t border-border dark:border-slate-700 flex justify-between text-xs font-bold text-slate-300 dark:text-slate-500 uppercase tracking-widest">
                    <span>Generated by MyShop Financial Engine</span>
                    <span>{CURRENCY} · {hide?'Zero-value detail hidden':'Full statement'}</span>
                </div>
            </Card>
        </div>
    );
};

export default FinancialStatements;
