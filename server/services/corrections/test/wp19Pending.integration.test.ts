/**
 * Owned by WP-19 (tracker §1, WP-17b report §16.7). WRITTEN NOW AS PENDING TESTS; WP-19 turns each into a passing
 * test before it ships. They are not WP-17b scope:
 *
 * 1. West of UTC, date-only values stored at midnight. Correction journal dates (`ctx.today`) and bill dates are
 *    stored as midnight in a `timestamp` column and read at midnight in the storage zone. For a Cloud (UTC-storage)
 *    shop in a zone west of UTC (e.g. America/New_York, UTC−5), the midnight UTC instant falls on the previous
 *    shop-local day, so such a journal lands on the wrong day in day-bounded GL views.
 * 2. Executive summary materialized view. `mv_report_daily_sales_by_branch` is never refreshed and is bucketed by
 *    the database's day, not the shop's. The raw path is fixed (WP-17b round 2); the view path must refresh, bucket
 *    by shop-local day, count gross orders only, and equal the raw path.
 */
import { describe, it } from 'vitest';

describe.skip('WP-19: date-only values west of UTC', () => {
  it.todo('a correction posted in America/New_York on day D lands on D in the day report, the runner and GL views (UTC storage)');
  it.todo('a bill dated D in a UTC−5 shop appears on D in every day-bounded view, and D±1 totals are unchanged');
  it.todo('east of UTC (Asia/Karachi) and UTC shops are unchanged by the fix (regression)');
});

describe.skip('WP-19: executive summary materialized view', () => {
  it.todo('the view is refreshed after sales, returns and corrections (or read with a freshness check) and equals the raw path');
  it.todo('its days are shop-local days (a 00:30 Karachi sale is on its own day in Cloud)');
  it.todo('its order counts are gross activity (reversals are not orders) and its revenue carries posted corrections');
});
