import type { SupabaseClient } from '@supabase/supabase-js'
import { getActor } from '@/lib/bookkeeping/actor-context'
import { committedActorKind } from '@/lib/bookkeeping/voucher-actor'
import { createLogger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { SkattekontoLedgerAccount } from '@/lib/skatteverket/skattekonto-account'
import { linkExactSkattekontoMatches, releaseReversedExactLinks, type ExactLink } from './skattekonto-exact-links'
import { matchOpenRows } from './skattekonto-match'

const log = createLogger('skattekonto-proposals')

export interface RefreshProposalsResult {
  considered: number
  proposed: number
  cleared: number
  unchanged: number
  /** The rows linked without a person: exact, one to one (skattekonto-exact-links.ts). */
  linked: ExactLink[]
}

interface OpenRow {
  id: string
  transaktionsdatum: string
  transaktionstext: string | null
  belopp_skatteverket: number | string
  journal_entry_id: string | null
  suggested_journal_entry_id: string | null
  link_removed_at: string | null
}

/**
 * Match every open SKV row of a company against its verifikat after a sync:
 * link the rows with an exact one-to-one match (skattekonto-exact-links.ts),
 * and persist a proposal for the rest on
 * `skattekonto_transactions.suggested_journal_entry_id`.
 *
 * A proposal is never a link: only a click, or an approved staged operation,
 * moves it into journal_entry_id. Rows that are linked or ignored never
 * carry a proposal; rows whose candidate stopped qualifying get it cleared.
 *
 * A sync that an API key or an agent started only proposes. Starting one asks
 * for transactions:write, linking a row for reconciliation:write: the links
 * are the scheduled sync's, or a person's who presses Synkronisera nu.
 *
 * Best-effort: logs and returns zeros on failure, never throws, so a
 * proposal hiccup cannot fail the sync it rides on.
 */
export async function refreshSkattekontoProposals(
  supabase: SupabaseClient,
  companyId: string,
  account?: SkattekontoLedgerAccount,
): Promise<RefreshProposalsResult> {
  const zero: RefreshProposalsResult = { considered: 0, proposed: 0, cleared: 0, unchanged: 0, linked: [] }
  const mayLink = committedActorKind(getActor()?.type) !== 'agent'
  // First, so the rows are open again when they are read below.
  if (mayLink) await releaseReversedExactLinks(supabase, companyId)
  let rows: OpenRow[]
  try {
    rows = await fetchAllRows<OpenRow>(
      ({ from, to }) =>
        supabase
          .from('skattekonto_transactions')
          .select(
            'id, transaktionsdatum, transaktionstext, belopp_skatteverket, journal_entry_id, suggested_journal_entry_id, link_removed_at',
          )
          .eq('company_id', companyId)
          .eq('status', 'booked')
          .eq('is_ignored', false)
          .is('journal_entry_id', null)
          .order('transaktionsdatum', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      { dedupeBy: (r) => r.id },
    )
  } catch (err) {
    log.warn('proposal refresh: row read failed', {
      companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return zero
  }
  if (rows.length === 0) return zero

  const openRows = rows.map((r) => ({
    id: r.id,
    transaktionsdatum: r.transaktionsdatum,
    transaktionstext: r.transaktionstext,
    belopp_skatteverket: Number(r.belopp_skatteverket),
    journal_entry_id: r.journal_entry_id,
    link_removed_at: r.link_removed_at,
  }))
  const matches = await matchOpenRows(supabase, companyId, openRows, account)
  // A read the matcher needs failed: every stored proposal stays as it is.
  // Read as "no candidates", the loop below would clear them all.
  if (!matches) {
    log.warn('proposal refresh: candidates unreadable, stored proposals kept', { companyId })
    return zero
  }

  const linked = mayLink ? await linkExactSkattekontoMatches(supabase, companyId, openRows, matches) : []
  const linkedIds = new Set(linked.map((l) => l.skattekonto_transaction_id))

  const now = new Date().toISOString()
  let proposed = 0
  let cleared = 0
  let unchanged = 0

  for (const row of rows) {
    if (linkedIds.has(row.id)) continue
    const next = matches.suggestions.get(row.id)?.journal_entry_id ?? null
    if (next === row.suggested_journal_entry_id) {
      unchanged++
      continue
    }
    const { error } = await supabase
      .from('skattekonto_transactions')
      .update({ suggested_journal_entry_id: next, suggested_at: next ? now : null })
      .eq('company_id', companyId)
      .eq('id', row.id)
      // A link written between our read and this update wins: never stamp a
      // proposal onto a row that is no longer open.
      .is('journal_entry_id', null)
    if (error) {
      log.warn('proposal refresh: update failed', {
        companyId,
        rowId: row.id,
        error: error.message,
      })
      continue
    }
    if (next) proposed++
    else cleared++
  }

  return { considered: rows.length, proposed, cleared, unchanged, linked }
}
