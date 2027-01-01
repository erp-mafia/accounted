import type { SupabaseClient } from '@supabase/supabase-js'
import { lacksAccounts, parseAccountKey } from '@/lib/reconciliation/schemas'
import { readReconciliationAccounts } from '@/lib/reconciliation/service'
import { codedRefusal } from '@/lib/errors/refusal'
import { findCompanyTokenUserOrThrow } from '@/extensions/general/skatteverket/lib/resolve-auth'
import {
  SKATTEKONTO_UNAVAILABLE_KEY,
  type SkattekontoUnavailableState,
} from '@/extensions/general/skatteverket/lib/skattekonto-sync'
import { skatteverketOmbudReadAccessOrThrow } from '@/lib/skatteverket/ombud-access'
import { createLogger } from '@/lib/logger'
import { readSkattekontoInBooksOrDefault, skattekontoNotInBooksRefusal } from '@/lib/company/skattekonto-in-books'

const log = createLogger('mcp-server:reconciliation-key-error')

/** Where the user uploads a skattekontoutdrag (lib/import/skattekonto-file): the way in that needs no connection. */
const SKATTEKONTO_FILE_PATH = 'Bokföring → Import och flytt → Skattekontoutdrag'

const SKATTEKONTO_FILE_MESSAGE = `Det går också utan anslutning: användaren laddar upp ett skattekontoutdrag under ${SKATTEKONTO_FILE_PATH}.`

/**
 * What to do about a skattekonto without a live connection: the refusal below
 * and a status whose saldo is missing for that reason say the same. The file
 * has no MCP tool (lib/operations/skattekonto-file.ts), so its place in the
 * app is what an agent can pass on.
 */
export const SKATTEKONTO_NOT_CONNECTED_NEXT = {
  description:
    `Two ways on, both done by the user. Connect Skatteverket with BankID (gnubok_connect_skatteverket gives the link): events and saldo are then fetched. Or upload a skattekontoutdrag, downloaded from Skatteverket's e-service Skattekonto, in Accounted under ${SKATTEKONTO_FILE_PATH}: that brings the events but no saldo, so there is no balance from Skatteverket to sign off against. Do not ask again until the user says that one of them is done.`,
  tool: 'gnubok_connect_skatteverket',
}

export const SKATTEKONTO_NOT_CONNECTED_MESSAGE =
  `Skattekontot är inte kopplat för bolaget. Koppla Skatteverket under Inställningar (eller gnubok_connect_skatteverket) så finns account_key skattekonto. ${SKATTEKONTO_FILE_MESSAGE}`

export const SKATTEKONTO_CONNECTION_EXPIRED_MESSAGE =
  `Anslutningen till Skatteverket har gått ut och inga skattekontohändelser har hämtats, så account_key skattekonto finns inte ännu. Be användaren ansluta igen med BankID (gnubok_connect_skatteverket ger länken): skattekontot hämtas direkt vid varje godkännande. ${SKATTEKONTO_FILE_MESSAGE}`

export const SKATTEKONTO_NOT_SYNCED_MESSAGE =
  'Skatteverket är kopplat men inga skattekontohändelser har hämtats ännu. account_key skattekonto finns när den första hämtningen är klar.'

export const SKATTEKONTO_NO_ACCOUNT_MESSAGE =
  'Skatteverket är kopplat men har inget skattekonto för företaget ännu. Det är vanligt för nystartade företag. Accounted frågar igen automatiskt, och account_key skattekonto finns när kontot finns hos Skatteverket. Ingen behöver ansluta igen.'

export const SKATTEKONTO_NOT_AUTHORIZED_MESSAGE =
  'Skatteverket nekar den som anslöt med BankID att läsa företagets skattekonto (auktorisation saknas). En firmatecknare eller ett ombud för företaget hos Skatteverket behöver ansluta (gnubok_connect_skatteverket ger länken).'

/** What Skatteverket answered the last fetch when it had nothing to hand over; null when no such answer is on file. */
async function readUnavailable(supabase: SupabaseClient, companyId: string): Promise<SkattekontoUnavailableState | null> {
  const { data, error } = await supabase
    .from('extension_data')
    .select('value')
    .eq('company_id', companyId)
    .eq('extension_id', 'skatteverket')
    .eq('key', SKATTEKONTO_UNAVAILABLE_KEY)
    .maybeSingle()
  if (error) throw error
  return (data?.value as SkattekontoUnavailableState | null | undefined) ?? null
}

/**
 * The reconciliation services answer null for an account key the company
 * cannot resolve. For "skattekonto" that null means no Skatteverket data yet,
 * so say why; for every other key, list the keys that do exist so the next
 * call is a pick, not a guess.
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
  /**
   * The caller lists rows, which it also does for a skattekonto kept outside
   * the books: its null then means nothing was fetched, so the connection is
   * explained, never the choice.
   */
  options: { listsRows?: boolean } = {},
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
    if (!options.listsRows && !(await readSkattekontoInBooksOrDefault(supabase, companyId))) {
      return skattekontoNotInBooksRefusal()
    }
    let ombud: boolean
    let token: Awaited<ReturnType<typeof findCompanyTokenUserOrThrow>>
    let unavailable: SkattekontoUnavailableState | null
    try {
      ;[ombud, token, unavailable] = await Promise.all([
        skatteverketOmbudReadAccessOrThrow(companyId),
        findCompanyTokenUserOrThrow(supabase, companyId),
        readUnavailable(supabase, companyId),
      ])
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
    // Skatteverket has answered: it is connected, and there is no skattekonto
    // to read. Without a live connection that answer may be old, so the
    // connection is named first, below.
    const login = !!token && !token.needsReconsent
    if (unavailable?.reason === 'no_account' && (ombud || login)) {
      return codedRefusal('SKATTEKONTO_UNAVAILABLE', SKATTEKONTO_NO_ACCOUNT_MESSAGE)
    }
    // Accounted reads as the company's ombud: no person's login is needed.
    if (ombud) {
      return codedRefusal('SKATTEKONTO_NOT_SYNCED', SKATTEKONTO_NOT_SYNCED_MESSAGE, {
        description:
          "Skip the skattekonto for now and continue with the other accounts; ask again later. Accounted reads it as the company's ombud at Skatteverket: the scheduled sync fetches it, and nobody needs to sign in.",
      })
    }
    // The refusal is about the person who was connected then. A login made
    // after it has not been asked about yet: its first fetch is on its way.
    const askedSinceLogin = !token?.createdAt || Date.parse(unavailable?.checkedAt ?? '') >= Date.parse(token.createdAt)
    if (unavailable?.reason === 'not_authorized' && login && askedSinceLogin) {
      return codedRefusal('SKATTEKONTO_UNAVAILABLE', SKATTEKONTO_NOT_AUTHORIZED_MESSAGE, {
        description:
          'Skip the skattekonto and continue with the other accounts. Tell the user that the person who connected may not read it at Skatteverket: an authorised signatory or an ombud of the company must connect. gnubok_connect_skatteverket gives the link. Do not ask again until the user says that person has connected.',
        tool: 'gnubok_connect_skatteverket',
      })
    }
    if (!token) return codedRefusal('SKATTEVERKET_NOT_CONNECTED', SKATTEKONTO_NOT_CONNECTED_MESSAGE, SKATTEKONTO_NOT_CONNECTED_NEXT)
    // Every token row flagged needs_reconsent: the connection is gone until a
    // person signs in again, so waiting for a fetch would wait forever.
    if (token.needsReconsent) {
      return codedRefusal('SKATTEVERKET_NOT_CONNECTED', SKATTEKONTO_CONNECTION_EXPIRED_MESSAGE, SKATTEKONTO_NOT_CONNECTED_NEXT)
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
