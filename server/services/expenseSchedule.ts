import {refuse} from './postingRoles.js'
import {tenantTodayYmd} from '../utils/shopTimezone.js'
export function dateOnly(s:string){
 if(typeof s!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(s)||!Number.isFinite(Date.parse(s))||new Date(s).toISOString().slice(0,10)!==s)refuse('Use a valid calendar date.')
 return s
}
export function following(day:string,frequency:string,anchor:string){
 const d=new Date(dateOnly(day)), original=new Date(dateOnly(anchor))
 if(frequency==='weekly')d.setUTCDate(d.getUTCDate()+7)
 else{
   d.setUTCDate(1)
   if(frequency==='yearly')d.setUTCFullYear(d.getUTCFullYear()+1,original.getUTCMonth())
   else if(frequency==='monthly')d.setUTCMonth(d.getUTCMonth()+1)
   else refuse('Unknown schedule interval.')
   const last=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate()
   d.setUTCDate(Math.min(original.getUTCDate(),last))
 }
 return d.toISOString().slice(0,10)
}
export async function requirePoster(c:any,t:string,user:string|undefined){
 if(!user||!(await c.query("SELECT id FROM users WHERE tenant_id=$1 AND id=$2 AND is_active AND role IN ('admin','accountant') FOR SHARE",[t,user])).length)
   throw Object.assign(Error('Expense posting permission required.'),{statusCode:403})
}
export async function occurrence(c:any,t:string,user:string|undefined,x:any){
 await requirePoster(c,t,user)
 if(!x?.id||!x.date)refuse('Select a schedule and effective date.')
 const [r]=await c.query(`SELECT r.*, r.next_run_date::text due, r.end_day::text until, r.calendar_anchor::text anchor,ec.account_id
    FROM recurring_expenses r JOIN expense_categories ec ON ec.tenant_id=r.tenant_id AND ec.id=r.category_id
    WHERE r.tenant_id=$1 AND r.id=$2 FOR UPDATE OF r`,[t,x.id])
 if(!r||r.due!==dateOnly(x.date)||r.until&&r.due>r.until)refuse('Occurrence changed or ended. Reload the schedule.')
 const {action}=x
 const history=JSON.stringify([{action,actor:user,effective:r.due,reason:x.reason,amount:x.amount,previous:r.occurrence_override?.amount??r.amount,at:new Date().toISOString()}])
 if(action==='edit'||action==='future'){
   if(!Number.isFinite(x.amount)||x.amount<=0||!/^\d+(\.\d{1,2})?$/.test(String(x.amount)))refuse('Enter a positive amount in currency units.')
   if(x.endDay && (action!=='future'||dateOnly(x.endDay)<r.due))refuse('End date precedes the next occurrence.')
   await c.query(`UPDATE recurring_expenses SET amount=$3,occurrence_override=$4,end_day=COALESCE($5::date,end_day),
      occurrence_history=occurrence_history||$6::jsonb, updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2`,
      [t,r.id,action==='future'?x.amount:r.amount,action==='edit'?JSON.stringify({amount:x.amount}):null,x.endDay||null,history])
   return
 }
 if(action==='skip'){
   if(typeof x.reason!=='string'||!x.reason.trim())refuse('Enter the reason for skipping this occurrence.')
 }else if(action==='post'){
   if(r.due>await tenantTodayYmd(t)||x.category!==r.category_id||x.account!==r.account_id||Number(x.amount)!==Number(r.occurrence_override?.amount??r.amount)||
      r.payment_account_id&&r.payment_account_id!==x.funding)refuse('Recheck the due date, amount, category and funding source.')
 }else refuse('Unsupported schedule action.')
 const next=following(r.due,r.frequency,r.anchor||r.due)
 await c.query(`UPDATE recurring_expenses SET next_run_date=$3,calendar_anchor=COALESCE(calendar_anchor,next_run_date),occurrence_override=NULL,
   last_generated_at=CASE WHEN $4 THEN clock_timestamp() ELSE last_generated_at END, occurrence_history=occurrence_history||$5::jsonb,
   updated_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2`,[t,r.id,next,action==='post',history])
}
