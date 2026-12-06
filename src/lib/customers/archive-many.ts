/**
 * Archiving many customer cards under one approval: the operation
 * customers.archive (lib/operations/customers.ts), which
 * gnubok_archive_customers is generated from. An import into the wrong
 * company left hundreds of cards an agent could not set aside at all.
 *
 * Each card goes through archiveCustomer (./archive.ts), the rule Arkivera on
 * the customer card and the v1 DELETE use, and each is answered on its own
 * row:
 *   - archive / archived: the card leaves the customer list and keeps its
 *     invoices and history;
 *   - already_archived: nothing to do;
 *   - refused: the code a single archive answers (an invoice still owed, an
 *     active recurring invoice or autogiro mandate, or not the company's);
 *   - failed: the database did not answer for this card (the commit only:
 *     a dry run that meets one fails as a whole, so nothing is staged on it).
 *
 * The dry run (the staging preview) archives nothing and names the cards
 * that will be archived; the staging keeps only those, so the approval is
 * for exactly them. A card that gained an owed invoice before the approval
 * is refused then, on its row, and the rest are archived. When no card at
 * all would change the call is refused: with the card's own refusal for a
 * single card, otherwise CUSTOMERS_NONE_TO_ARCHIVE with every row.
 */
import { mapWithConcurrency } from '@/lib/concurrency'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { archiveCustomer, archiveCustomerRefusal, type ArchiveCustomerRefusal } from './archive'

type Ctx = Pick<OperationContext, 'supabase' | 'companyId' | 'log'>

/** Cards per call: the size of the other bulk tools (gnubok_bulk_book_transactions). */
export const ARCHIVE_CUSTOMERS_MAX = 200

/** Cards checked at once: each check is three counts and, on a commit, an update. */
const CONCURRENCY = 8

/** What became of a card: archive on the dry run, archived on the commit. */
export const CUSTOMER_ARCHIVE_OUTCOMES = ['archive', 'archived', 'already_archived', 'refused', 'failed'] as const
export type CustomerArchiveOutcome = (typeof CUSTOMER_ARCHIVE_OUTCOMES)[number]

export interface CustomerArchiveRow {
  customer_id: string
  name: string | null
  customer_number: string | null
  outcome: CustomerArchiveOutcome
  /** Why the card is not archived: the code a single archive answers. Null otherwise. */
  code: string | null
  details: Record<string, unknown> | null
  archived_at: string | null
}

export interface CustomersArchival {
  archived_count: number
  skipped_count: number
  customers: CustomerArchiveRow[]
}

interface Card {
  id: string
  name: string | null
  customer_number: string | null
  archived_at: string | null
}

const changes = (row: CustomerArchiveRow) => row.outcome === 'archive' || row.outcome === 'archived'

export async function archiveCustomers(
  ctx: Ctx,
  customerIds: readonly string[],
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<CustomersArchival>> {
  const { supabase, companyId, log } = ctx
  const ids = [...new Set(customerIds)]

  const read = await readInSlices<Card>(ids, (slice) =>
    supabase.from('customers').select('id, name, customer_number, archived_at').eq('company_id', companyId).in('id', slice),
  )
  if (read.error) return { ok: false, code: 'UNKNOWN_ERROR', error: read.error }
  const cards = new Map(read.data.map((card) => [card.id, card]))

  const refusals = new Map<string, ArchiveCustomerRefusal>()
  const failures: unknown[] = []
  const rows = await mapWithConcurrency(ids, CONCURRENCY, async (id): Promise<CustomerArchiveRow> => {
    const card = cards.get(id)
    const row: CustomerArchiveRow = {
      customer_id: id,
      name: card?.name ?? null,
      customer_number: card?.customer_number ?? null,
      outcome: 'refused',
      code: null,
      details: null,
      archived_at: card?.archived_at ?? null,
    }
    if (!card) {
      refusals.set(id, { code: 'CUSTOMER_NOT_FOUND' })
      return { ...row, code: 'CUSTOMER_NOT_FOUND' }
    }
    if (card.archived_at) return { ...row, outcome: 'already_archived' }

    const outcome = await archiveCustomer(supabase, companyId, id, { dryRun })
    if (outcome.ok) {
      return outcome.dryRun ? { ...row, outcome: 'archive' } : { ...row, outcome: 'archived', archived_at: outcome.archivedAt }
    }
    if (outcome.code === 'DB_ERROR') {
      log.error('customer archive failed', outcome.error, { customerId: id })
      failures.push(outcome.error)
      return { ...row, outcome: 'failed', code: 'UNKNOWN_ERROR' }
    }
    const refusal = archiveCustomerRefusal(outcome)
    refusals.set(id, refusal)
    return { ...row, code: refusal.code, details: refusal.details ?? null }
  })

  // A dry run stages nothing on a guess: a card it could not check fails it.
  if (dryRun && failures.length > 0) return { ok: false, code: 'UNKNOWN_ERROR', error: failures[0] }

  const changed = rows.filter(changes)
  if (changed.length === 0) {
    if (failures.length > 0) return { ok: false, code: 'UNKNOWN_ERROR', error: failures[0] }
    const only = ids.length === 1 ? refusals.get(ids[0]) : undefined
    if (only) {
      return {
        ok: false,
        code: only.code,
        details: { customer_id: ids[0], ...(only.details ?? {}) },
        ...(only.messageSv ? { messageSv: only.messageSv } : {}),
        ...(only.messageEn ? { messageEn: only.messageEn } : {}),
      }
    }
    return { ok: false, code: 'CUSTOMERS_NONE_TO_ARCHIVE', details: { customers: rows } }
  }

  const skipped = rows.length - changed.length
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        archive_count: changed.length,
        ...(skipped > 0 ? { skip_count: skipped } : {}),
        customer_names: changed.map((row) => row.name ?? row.customer_id),
        customers: rows,
      },
    }
  }
  return { ok: true, data: { archived_count: changed.length, skipped_count: skipped, customers: rows } }
}
