/**
 * uat.29 R-4 / R-5: coordinates are checked before anything reaches the database, and a database's own words never reach
 * the screen. The technical details go to the server log.
 */

/** A request the owner can fix: shown as it is, with HTTP 400. */
export class InputError extends Error {
  readonly statusCode = 400;
  constructor(message: string, readonly code = 'BAD_INPUT') { super(message); this.name = 'InputError'; }
}

const LIMITS = { lat: ['Latitude', 90], lng: ['Longitude', 180] } as const;

/**
 * A coordinate from a request: undefined when not sent, null when cleared (null or ''), else a number within range.
 * Anything else is refused before any write: "Latitude must be a number between -90 and 90. Nothing was saved."
 */
export function readCoordinate(value: unknown, axis: 'lat' | 'lng'): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || (typeof value === 'string' && value.trim() === '')) return null;
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN;
  const [label, max] = LIMITS[axis];
  if (!Number.isFinite(n) || n < -max || n > max) {
    throw new InputError(`${label} must be a number between -${max} and ${max}. Nothing was saved.`, 'BAD_COORDINATES');
  }
  return n;
}

/** A PostgreSQL / SQLite error (SQLSTATE code, or the driver's own error shape). */
export function isDatabaseError(e: any): boolean {
  if (!e || typeof e !== 'object') return false;
  if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code) && (e.severity || e.routine || e.file)) return true;
  if (typeof e.code === 'string' && e.code.startsWith('SQLITE_')) return true;
  return false;
}

/**
 * The answer for a failed request: an InputError (or any 4xx with a status) as it is; a database error in plain words with
 * the details logged; anything else with its own message and the given status.
 */
export function sendPlainError(res: any, e: any, where: string, fallbackStatus = 500): void {
  const status = Number(e?.statusCode ?? e?.status);
  if (e instanceof InputError || (status >= 400 && status < 500)) {
    res.status(status || 400).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
    return;
  }
  if (isDatabaseError(e)) {
    console.error(`[${where}] database error ${e.code}:`, e.message, e.detail ?? '');
    res.status(500).json({ error: 'MyShop could not save this, and nothing was changed. Check the details and try again. The technical details are in the MyShop log.', code: 'SAVE_FAILED' });
    return;
  }
  res.status(fallbackStatus).json({ error: e?.message ?? 'Something went wrong.' });
}

/**
 * Review H-5: about 340 routes answer `{ error: error.message }`. Rather than edit each, every JSON error answer passes
 * through here: text in a database's own words (PostgreSQL or SQLite) is replaced by plain words and logged; any other
 * message is left as the route wrote it.
 */
const DB_UNREACHABLE = 'MyShop could not reach its database just now. Try again in a moment. If it keeps happening, restart MyShop or contact MyShop support.';
/** "connect ECONNREFUSED host:port" counts as the database only when the port is the database's own. */
function refusedByDatabase(message: string): boolean {
  const m = /ECONNREFUSED\s+\S*?:(\d+)\b/.exec(message);
  if (!m) return false;
  let port = '5432';
  try { port = new URL(process.env.DATABASE_URL || '').port || '5432'; } catch { /* default port */ }
  return m[1] === port;
}
const DB_TEXT: [RegExp, string, number?][] = [
  [/duplicate key value violates unique constraint|UNIQUE constraint failed/i, 'This name or code is already used by another record. Choose another one, then save again. Nothing was saved.', 409],
  [/violates foreign key constraint|FOREIGN KEY constraint failed/i, 'This record is linked to other records, so the change was not made. Nothing was saved.', 409],
  [/violates (not-null|check) constraint|NOT NULL constraint failed|CHECK constraint failed|null value in column/i, 'Something required is missing or not allowed. Check the details and try again. Nothing was saved.', 400],
  [/numeric field overflow|out of range for type|value too long for type|invalid input syntax|invalid input value for enum|date\/time field value out of range/i, 'A value is too large or not in the right form. Check the details and try again. Nothing was saved.', 400],
  [/deadlock detected|could not serialize access|canceling statement due to (statement|lock) timeout|SQLITE_BUSY|database is locked/i, 'MyShop was busy with another change. Try again in a moment. Nothing was saved.', 503],
  // review H-10: only the database's own connection words (the pg driver and PostgreSQL); another service's failure, for
  // example the SMS provider or the Hybrid host, keeps its own message. A refused connection counts only on the database's port.
  [/Connection terminated unexpectedly|Connection terminated due to connection timeout|timeout exceeded when trying to connect|terminating connection due to|server closed the connection unexpectedly|the database system is (starting up|shutting down|in recovery mode)|sorry, too many clients already|no pg_hba\.conf entry|password authentication failed for user/i, DB_UNREACHABLE],
  [/permission denied for (table|relation|schema|sequence|function|database|view)|must be owner of|permission denied to /i, 'MyShop could not complete this, and nothing was changed. Contact MyShop support.'],
  [/syntax error at or near|relation "[^"]+" does not exist|column "[^"]+" (of relation "[^"]+" )?does not exist|current transaction is aborted|no such (table|column)|operator does not exist|function [\w.]+\(.*\) does not exist|SQLITE_\w+/i, 'MyShop could not complete this, and nothing was changed. Try again, or contact MyShop support.'],
];
export function plainDatabaseText(message: unknown): { text: string; status?: number } | null {
  if (typeof message !== 'string') return null;
  if (refusedByDatabase(message)) return { text: `${DB_UNREACHABLE} The technical details are in the MyShop log.` };
  for (const [re, text, status] of DB_TEXT) if (re.test(message)) return { text: `${text} The technical details are in the MyShop log.`, status };
  return null;
}
export function keepDatabaseTextOffScreen(req: { method?: string; originalUrl?: string }, res: any, next: () => void): void {
  const json = res.json.bind(res);
  res.json = (body: any) => {
    if (res.statusCode >= 400 && body && typeof body === 'object' && !Array.isArray(body)) {
      const hit = plainDatabaseText(body.error) ?? plainDatabaseText(body.message);
      if (hit) {
        console.error(`[api] ${req.method ?? ''} ${req.originalUrl ?? ''} answered in the database's words:`, body.error ?? body.message);
        // Review H-7: the text only. The route's status stays: clients act on it (503 = unreachable, 4xx = do not retry).
        const out = { ...body, error: hit.text };
        if (typeof body.message === 'string' && plainDatabaseText(body.message)) delete out.message;
        if ('detail' in out) delete out.detail;
        return json(out);
      }
    }
    return json(body);
  };
  next();
}
