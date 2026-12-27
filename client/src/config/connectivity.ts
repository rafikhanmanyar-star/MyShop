/**
 * Connectivity, in one place.
 *
 * Standalone defect (physical UAT, 1.2.6-uat): with Wi-Fi switched off the Dashboard, the stock list, purchases, khata and more showed no data,
 * and imported items did not appear — although the MyShop service on 127.0.0.1 was running and answering. Cause: about thirty places asked the
 * browser's own flag, `navigator.onLine`, before talking to the server. That flag is the Cloud app's question ("can I reach the Internet?"). It is
 * `false` whenever Wi-Fi / the cable is off, loopback or not, so a Simple / Network shop — whose server is this PC (or the shop's Main PC) — was
 * treated as cut off.
 *
 * Rule (product requirement: Standalone works completely offline):
 *   - Simple / Network: the Internet is never a precondition. A request to the local service is always attempted; whether the service answers is
 *     decided by the request itself and by the reachability banner ("Can't reach the MyShop service…"), never by Wi-Fi.
 *   - Cloud: unchanged — its offline-first queue and cache still follow the browser's flag.
 *
 * Use `canReachServer()` wherever the code used to read `navigator.onLine` to decide whether to call the API. `browserOnline()` is the raw flag,
 * for information only (Cloud wording); it must not gate a Standalone workflow.
 */
import { isOffline } from './edition';

/** The browser's own network flag. Information only; true when it cannot be read. */
export function browserOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

/** May the app try to reach its server now? Standalone: always (the server is local). Cloud: while the browser is online. */
export function canReachServer(): boolean {
  return isOffline() ? true : browserOnline();
}
