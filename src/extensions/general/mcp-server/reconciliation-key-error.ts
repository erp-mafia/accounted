import type { SupabaseClient } from '@supabase/supabase-js'
import { lacksAccounts, parseAccountKey } from '@/lib/reconciliation/schemas'
import { readReconciliationAccounts } from '@/lib/reconciliation/service'
import { codedRefusal } from '@/lib/errors/refusal'
import { findCompanyTokenUserOrThrow } from '@/extensions/general/skatteverket/lib/resolve-auth'
import { createLogger } from '@/lib/logger'
import { readSkattekontoInBooksOrDefault, skattekontoNotInBooksRefusal } from '@/lib/company/skattekonto-in-books'

const log = createLogger('mcp-server:reconciliation-key-error')

export const SKATTEKONTO_NOT_CONNECTED_MESSAGE =
  'Skattekontot är inte kopplat för bolaget. Koppla Skatteverket under Inställningar (eller gnubok_connect_skatteverket) så finns account_key skattekonto.'

export const SKATTEKONTO_CONNECTION_EXPIRED_MESSAGE =
  'Skatteverket-anslutningen har gått ut och inga skattekontohändelser har hämtats, så account_key skattekonto finns inte ännu. Be användaren ansluta igen med BankID (gnubok_connect_skatteverket ger länken): skattekontot hämtas direkt vid varje godkännande.'

export const SKATTEKONTO_NOT_SYNCED_MESSAGE =
  'Skatteverket är kopplat men inga skattekontohändelser har hämtats ännu. account_key skattekonto finns när den första hämtningen är klar.'

/**
 * The reconciliation services answer null for an account key the company
 * cannot resolve. For "skattekonto" that null has one cause the agent can act
 * on (no Skatteverket data yet), so name it; for every other key, list the keys
 * that do exist so the next call is a pick, not a guess.
 *
 * Every answer carries a code: as plain errors they reached agents as
 * UNKNOWN_ERROR ("Något gick fel. Försök igen."), and one agent asked 13 times
 * in a day for a skattekonto whose connection had expired weeks before. Only
 * a live connection still waiting for its first fetch is worth asking again.
 */
export async function unknownAccountKeyError(
  supabase: SupabaseClient,
  companyId: string,
  accountKey: unknown,
): Promise<Error> {
  // No host enforces `required`: a call without account_key reached here and
  // read back as Unknown account_key "undefined" (15 calls in
  // 14 days), naming a value nobody sent instead of the missing argument.
  const missing = accountKey === undefined || accountKey === null || (typeof accountKey === 'string' && accountKey.trim() === '')
  const sent = typeof accountKey === 'string' && !missing ? accountKey : null
  const parsed = sent === null ? null : parseAccountKey(sent)
  if (parsed?.kind === 'skattekonto') {
    // The company keeps its skattekonto outside the books: in_books false,
    // nothing to reconcile, book or link (lib/company/skattekonto-in-books.ts).
    if (!(await readSkattekontoInBooksOrDefault(supabase, companyId))) return skattekontoNotInBooksRefusal()
    let token: Awaited<ReturnType<typeof findCompanyTokenUserOrThrow>>
    try {
      token = await findCompanyTokenUserOrThrow(supabase, companyId)
    } catch (err) {
      log.warn('skatteverket connection lookup failed while explaining account_key', {
        companyId,
        error: err instanceof Error ? err.message : String(err),
      })
      // Not known to be missing: "not connected" would send the user to sign in for nothing.
      return codedRefusal(
        'TRANSIENT_ERROR',
        'account_key skattekonto is not available: whether Skatteverket is connected could not be read just now. Send the same request again.',
      )
    }
    if (!token) return codedRefusal('SKATTEVERKET_NOT_CONNECTED', SKATTEKONTO_NOT_CONNECTED_MESSAGE)
    // Every token row flagged needs_reconsent: the connection is gone until a
    // person signs in again, so waiting for a fetch would wait forever.
    if (token.needsReconsent) {
      return codedRefusal('SKATTEVERKET_NOT_CONNECTED', SKATTEKONTO_CONNECTION_EXPIRED_MESSAGE)
    }
    return codedRefusal('SKATTEKONTO_NOT_SYNCED', SKATTEKONTO_NOT_SYNCED_MESSAGE)
  }

  let known: string[] = []
  let whole = false
  try {
    const { accounts, failed_reads } = await readReconciliationAccounts(supabase, companyId, { withStatus: false })
    known = accounts.map((account) => account.account_key)
    whole = !lacksAccounts(failed_reads)
  } catch (err) {
    log.warn('reconciliation account listing failed while explaining account_key', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  const format = parsed ? '' : ' Format: "skattekonto", "bank:<cash_account_id>" or "manual:<BAS>".'
  const keys = known.length > 0
    ? ` Known keys: ${known.join(', ')}.${whole ? '' : ' Some accounts could not be read just now, so there may be more.'}`
    : whole
      ? ' No reconciliation accounts yet: connect a bank or Skatteverket, or use manual:<BAS>.'
      : ' The reconciliation accounts could not be read just now: try again, or use manual:<BAS>.'
  const lead = missing
    ? 'account_key is required.'
    : sent === null
      ? `account_key must be a string (got ${JSON.stringify(accountKey)}).`
      : `Unknown account_key "${sent}" for this company.`
  return codedRefusal('VALIDATION_ERROR', `${lead}${format}${keys}`)
}
