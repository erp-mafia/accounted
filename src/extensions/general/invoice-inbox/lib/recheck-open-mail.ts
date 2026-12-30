/**
 * A one-time re-check of the open inbox items that arrived before today's
 * arrival check (./place-mailbox-item.ts placeOnArrival) could see them: that
 * check run once on each, for the companies the inbox_recheck_open_mail switch
 * names.
 *
 *   - Where the one question is on (lib/env/inbox-one-question-switch.ts):
 *     the question, as an arriving document gets it (lib/operations/
 *     inbox-question.ts), with every guarantee it keeps. At most two model
 *     calls an item.
 *   - Elsewhere: only what the buyer's organisation number decides
 *     (lib/operations/inbox-whose.ts, numberOnly): a purchase from a connected
 *     mailbox whose buyer is another of the owner's companies by number is
 *     filed there and taken out here. No model is asked.
 *
 * What it never touches: an item a staged proposal names (a pending or
 * committing pending_operations row with its inbox_item_id), which waits on
 * the company's own decision; an item that arrived in the last day, which the
 * arrival check saw; and everything the checks themselves leave (a person's
 * decision, booked or sent to Arkiv).
 *
 * Each item is checked once: a claim stamps channel_context.rechecked_at
 * before the check, and only one pass wins it, so passes that overlap never
 * ask twice and a check that fails is not asked again. A pass takes a few
 * items a company (QUESTION_BATCH, NUMBER_BATCH), so the model calls spread
 * over the passes. A company is done when a pass finds nothing left
 * ('recheck done' in the log); the switch is then turned off.
 *
 * Never every company at once: a switch variable set to `*` checks nothing.
 * Never throws.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { companyFeatureRollout } from '@/lib/company-features/rollout'
import { mapWithConcurrency } from '@/lib/concurrency'
import { isInboxOneQuestionEnabled } from '@/lib/env/inbox-one-question-switch'
import { createLogger, type Logger } from '@/lib/logger'
import { answerInboxDocument } from '@/lib/operations/inbox-question'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { InboxChannelContext } from '@/types'
import { fileInOtherCompany, placeMailboxItem, type FileIntoCompany } from './place-mailbox-item'

const defaultLog = createLogger('inbox.recheck')

/** An item younger than this was seen by the arrival check. */
export const RECHECK_MIN_AGE_MS = 24 * 60 * 60 * 1000
/** Items a pass asks the question about, per company, and how many at once. */
export const QUESTION_BATCH = 6
const QUESTION_AT_ONCE = 3
/** Items a pass checks by number alone, per company. */
export const NUMBER_BATCH = 40
/** The most items read as candidates per company and pass. */
const MAX_CANDIDATES = 5000

type Mode = 'question' | 'number'

/** What one company's pass did. */
export interface CompanyRecheck {
  companyId: string
  mode: Mode
  /** Items checked this pass. */
  checked: number
  /** Of those, the items that left the Inkorg. */
  left: number
  /** Items still to check after this pass. */
  remaining: number
}

export interface RecheckSummary {
  companies: CompanyRecheck[]
  /** Set when the switch named every company: nothing was checked. */
  refused?: 'every_company'
}

interface CandidateRow {
  id: string
  channel_context: InboxChannelContext | null
}

/** The items a staged proposal of the company names: left to that proposal. */
async function proposedItems(supabase: SupabaseClient, companyId: string): Promise<Set<string>> {
  const rows = await fetchAllRows<{ id: string; inbox_item_id: string | null }>(({ from, to }) =>
    supabase
      .from('pending_operations')
      .select('id, inbox_item_id:params->>inbox_item_id')
      .eq('company_id', companyId)
      .in('status', ['pending', 'committing'])
      .not('params->>inbox_item_id', 'is', null)
      .order('id')
      .range(from, to),
  )
  return new Set(rows.map((row) => row.inbox_item_id).filter((id): id is string => !!id))
}

/** The PostgREST filters onlyNumbered needs, named loosely: the builder's full signature makes tsc give up (TS2589), as in lib/deadlines/open.ts. */
interface NumberFilter {
  not(column: string, operator: 'is', value: null): NumberFilter
  or(filters: string): NumberFilter
}

/** By number alone, only a mailbox purchase that names a buyer by organisation or VAT number can move. */
function onlyNumbered<Q>(query: Q): Q {
  return (query as unknown as NumberFilter)
    .not('channel_context->>mail_mailbox', 'is', null)
    .or('extracted_data->buyer->>orgNumber.not.is.null,extracted_data->buyer->>vatNumber.not.is.null') as unknown as Q
}

/** The company's open, read items not yet re-checked, newest first. */
async function candidates(supabase: SupabaseClient, companyId: string, mode: Mode, before: string): Promise<CandidateRow[]> {
  return fetchAllRows<CandidateRow>(
    ({ from, to }) => {
      const query = supabase
        .from('invoice_inbox_items')
        .select('id, channel_context')
        .eq('company_id', companyId)
        .is('routed_to_arkiv_at', null)
        .is('created_supplier_invoice_id', null)
        .is('created_journal_entry_id', null)
        .is('handled_at', null)
        .not('document_id', 'is', null)
        .not('extracted_data', 'is', null)
        .is('channel_context->>rechecked_at', null)
        .lt('created_at', before)
      return (mode === 'number' ? onlyNumbered(query) : query).order('created_at', { ascending: false }).order('id').range(from, to)
    },
    { maxRows: MAX_CANDIDATES },
  )
}

/** Stamps the item as re-checked; true when this pass won it. */
async function claim(supabase: SupabaseClient, companyId: string, row: CandidateRow, at: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .update({ channel_context: { ...(row.channel_context ?? {}), rechecked_at: at } })
    .eq('id', row.id)
    .eq('company_id', companyId)
    .is('channel_context->>rechecked_at', null)
    .select('id')
  if (error) throw new Error(`claim failed: ${error.message}`)
  return (data ?? []).length > 0
}

/** One company's pass. */
async function recheckCompany(
  supabase: SupabaseClient,
  companyId: string,
  fileInto: FileIntoCompany,
  log: Pick<Logger, 'warn' | 'info'>,
  now: number,
): Promise<CompanyRecheck> {
  const mode: Mode = isInboxOneQuestionEnabled(companyId) ? 'question' : 'number'
  const [proposed, rows] = await Promise.all([
    proposedItems(supabase, companyId),
    candidates(supabase, companyId, mode, new Date(now - RECHECK_MIN_AGE_MS).toISOString()),
  ])
  const open = rows.filter((row) => !proposed.has(row.id))
  const picked = open.slice(0, mode === 'question' ? QUESTION_BATCH : NUMBER_BATCH)
  const at = new Date(now).toISOString()

  const results = await mapWithConcurrency(picked, mode === 'question' ? QUESTION_AT_ONCE : 1, async (row) => {
    try {
      if (!(await claim(supabase, companyId, row, at))) return null
      if (mode === 'question') {
        const outcome = await answerInboxDocument(supabase, companyId, row.id, {
          fileElsewhere: (target) => fileInOtherCompany(supabase, companyId, row.id, target, fileInto),
        })
        return outcome !== null
      }
      return (await placeMailboxItem(supabase, companyId, row.id, fileInto, log, { numberOnly: true })) !== null
    } catch (err) {
      log.warn('recheck: item left as it was', { companyId, inboxItemId: row.id, reason: err instanceof Error ? err.message : String(err) })
      return null
    }
  })
  const checked = results.filter((r) => r !== null).length
  const left = results.filter((r) => r === true).length
  const remaining = open.length - picked.length
  if (remaining === 0) log.info('recheck done', { companyId, mode })
  return { companyId, mode, checked, left, remaining }
}

/** One pass over every company the switch names. Never throws. */
export async function recheckOpenMail(
  supabase: SupabaseClient,
  fileInto: FileIntoCompany,
  log: Pick<Logger, 'warn' | 'info'> = defaultLog,
  now: number = Date.now(),
): Promise<RecheckSummary> {
  const rollout = companyFeatureRollout('inbox_recheck_open_mail')
  if (rollout === 'all') {
    log.warn('recheck: the switch names every company, nothing checked; name the companies instead')
    return { companies: [], refused: 'every_company' }
  }
  const companies: CompanyRecheck[] = []
  for (const companyId of rollout) {
    try {
      companies.push(await recheckCompany(supabase, companyId, fileInto, log, now))
    } catch (err) {
      log.warn('recheck: company skipped this pass', { companyId, reason: err instanceof Error ? err.message : String(err) })
    }
  }
  return { companies }
}
