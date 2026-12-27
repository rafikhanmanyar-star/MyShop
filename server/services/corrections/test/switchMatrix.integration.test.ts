/**
 * WP-17b T38 (plan §2.2): the switch matrix that must pass before Network and Cloud sale and return corrections
 * are enabled. WRITTEN NOW, SKIPPED UNTIL WP-04/05/08 supply verified device identity, per-device sessions and
 * server-controlled shifts (owner decision Q7). Until then the server refuses every combination with
 * COUNTER_IDENTITY_REQUIRED (T33). Enabling the gate means removing the skip and making every row pass:
 *
 *   | session device      | device paired & active | open shift (server) | body terminal/shift | expected                  |
 *   |---------------------|------------------------|---------------------|---------------------|---------------------------|
 *   | none                | —                      | —                   | any                 | COUNTER_IDENTITY_REQUIRED |
 *   | device A            | no (revoked)           | A's shift           | any                 | COUNTER_IDENTITY_REQUIRED |
 *   | device A            | yes                    | none on A           | any                 | SHIFT_REQUIRED            |
 *   | device A            | yes                    | A's shift, other user | any               | SHIFT_NOT_YOURS           |
 *   | device A            | yes                    | A's shift, this user | B's ids            | posts to A's shift (body ignored) |
 *   | device A            | yes                    | A's shift, this user | none               | posts to A's shift        |
 *   | device A, 2 sessions | yes                   | A's shift           | none                | one session only (per-device sessions) |
 *   | Cloud browser (no device) | —                | —                   | any                 | COUNTER_IDENTITY_REQUIRED |
 *
 * The expected codes other than COUNTER_IDENTITY_REQUIRED are placeholders for the codes WP-08 defines.
 */
import { describe, it } from 'vitest';

describe.skip('T38: Network/Cloud switch matrix (enable with WP-04/05/08)', () => {
  it.todo('no device on the session → COUNTER_IDENTITY_REQUIRED');
  it.todo('revoked device → COUNTER_IDENTITY_REQUIRED');
  it.todo('paired device with no open shift on it → refused, nothing written');
  it.todo("another user's shift on the device → refused");
  it.todo("body terminal/shift ids of another device are ignored; the correction posts to this device's shift");
  it.todo('a second session on the same device cannot post in parallel');
  it.todo('Cloud browser without a paired device → COUNTER_IDENTITY_REQUIRED');
});
