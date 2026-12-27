import {getDatabaseService} from '../databaseService.js';
import {canDownloadReport} from './reportPermissions.js';

// Branch links restrict existing analyst privileges. Neither a header nor a filter grants access.
export async function reportAccess(tenant:string,user:string) {
  const rows=await getDatabaseService().query(
    `SELECT u.role,ub.branch_id,COALESCE(NULLIF(trim(t.company_name),''),t.name) shop FROM users u
       JOIN tenants t ON t.id=u.tenant_id
       LEFT JOIN users_branches ub ON ub.user_id=u.id
       WHERE u.tenant_id=$1 AND u.id=$2 AND u.is_active`,[tenant,user]);
  if(!rows.length)return null;
  const role=String(rows[0].role);
  // The owner (admin) manages users and branch links, so a link never narrows the owner to one branch.
  // Cloud company setup links the owner to the first branch (UAT26 CL-N6).
  const branches=role==='admin'?new Set<string>():new Set<string>(rows.flatMap((r:any)=>r.branch_id?[String(r.branch_id)]:[]));
  return {shop:String(rows[0].shop||'MyShop'),role,branches};
}

export function branchReport(category:string,slug:string){
  if(category==='sales')return !['sales-by-branch','receipt-register'].includes(slug);
  if(category==='inventory')return ['inventory-valuation','low-stock','negative-stock','dead-stock','warehouse-stock','reorder-suggestions','inventory-turnover'].includes(slug);
  if(category==='cash_shift')return ['rider-activity','delivery-activity','shift-closing-z-report','interim-shift-report-x-report','cash-difference-report','cashier-performance'].includes(slug);
  return false;
}

export function scopedExport(job:any,access:NonNullable<Awaited<ReturnType<typeof reportAccess>>>,branch?:string|null){
  if(!canDownloadReport(job,access.role,branch))return false;
  const p=typeof job==='string'?JSON.parse(job):job;
  if(['delivery-activity','rider-activity'].includes(p.reportSlug)&&access.role!=='admin')return false;
  if(!access.branches.size)return true;
  return !!p.branchId && access.branches.has(p.branchId) && branchReport(p.reportCategory,p.reportSlug);
}
