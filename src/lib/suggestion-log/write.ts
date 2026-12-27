import { createServiceClientNoCookies } from '@/lib/auth/api-keys'

/**
 * The one insert into suggestion_log, made as the server and never with the
 * caller's own client. A decision row is evidence the product acts on: a rule
 * may book on its own because of the rows about it (lib/rules/autopilot-gate.ts),
 * and a discarded inbox item is put back from its row
 * (lib/operations/inbox-restore.ts). So a row is what the server saw happen.
 *
 * The service role passes RLS, so nothing here asks who the caller is. The
 * recorders (./record.ts, ./inbox.ts, ./operation.ts) call it after the door
 * has let the person write in the company and the booking, registration or
 * deletion they describe went through, with the company and person of that door.
 *
 * Throws when the client cannot be made (no service key): inside the
 * recorders' own try, which logs and drops it like any failed write.
 */
export function insertDecisionRows(rows: Record<string, unknown> | Array<Record<string, unknown>>) {
  return createServiceClientNoCookies().from('suggestion_log').insert(rows)
}
