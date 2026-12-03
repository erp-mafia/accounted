/**
 * The same file already sits on a booked verifikat: another document of the
 * company with the item's exact bytes (sha256_hash) is the underlag of a
 * posted journal entry. A file uploaded once to the Inkorg and once straight
 * onto the verifikat leaves the Inkorg copy waiting for a decision nobody
 * needs to make (the upload onto a verifikat never merges with an archived
 * copy, app/api/documents/route.ts), so the focus view names the voucher the
 * file is booked on and offers to take the copy out of the Inkorg
 * (./decision.ts same_file_booked). Nothing is removed by itself.
 *
 * The bytes decide, never the reading: two readings of one photo differ, and
 * two documents that read alike may be two purchases. Only a posted entry
 * that still books the purchase counts: a draft books nothing yet, a reversed
 * one no longer does, and neither does the own verifikat of a supplier invoice
 * that released its underlag with a credit, whose copy here may be registered
 * again. That rule is the supplier invoices' (lib/supplier-invoices/released-underlag.ts
 * releasedEntries), so the caller passes it in: the inbox does not reach into
 * that block (lib/modules/manifest.ts). The double-booking guard
 * (lib/documents/queued-inbox-item.ts hasQueuedOrBookedTwin) counts any
 * verifikat link because it refuses; this names a voucher to a person, so it
 * names only one that books.
 *
 * Read only. Every query filters by company_id beside RLS. Throws on a failed
 * read.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { chunk } from '@/lib/utils'

export interface SameFileOnEntry {
  journal_entry_id: string
  /** As the verifikat list shows it ("A158"). */
  voucher: string
}

/**
 * Which of the company's posted verifikat no longer book their purchase
 * because their supplier invoice released its underlag with a credit
 * (lib/supplier-invoices/released-underlag.ts releasedEntries). Throws on a
 * failed read.
 */
export type ReleasedEntries = (supabase: SupabaseClient, companyId: string, entryIds: string[]) => Promise<Set<string>>

/**
 * Entry ids per read of journal_entries, so the id list stays well inside a
 * request URL. Every copy is read before any is judged: one file can back many
 * verifikat (a bank statement behind several fees, lib/documents/link-document.ts),
 * and a cap taken before the posted and released filters could leave out the
 * one verifikat that books, or the first in voucher order.
 */
const ENTRY_IDS_PER_READ = 100

function fail(what: string, error: { message: string }): never {
  throw new Error(`same file read: ${what} failed: ${error.message}`)
}

/**
 * The posted verifikat that carries the same file as `documentId`, or null.
 * With several, the first in series and number order, so the answer does not
 * depend on which copy the read returned first.
 */
export async function readSameFileOnEntry(
  supabase: SupabaseClient,
  companyId: string,
  documentId: string,
  releasedEntries: ReleasedEntries,
): Promise<SameFileOnEntry | null> {
  const { data: own, error: ownError } = await supabase
    .from('document_attachments')
    .select('sha256_hash')
    .eq('company_id', companyId)
    .eq('id', documentId)
    .maybeSingle()
  if (ownError) fail('document read', ownError)
  const hash = (own as { sha256_hash: string | null } | null)?.sha256_hash
  if (!hash) return null

  let twins: Array<{ journal_entry_id: string | null }>
  try {
    twins = await fetchAllRows<{ journal_entry_id: string | null }>(({ from, to }) =>
      supabase
        .from('document_attachments')
        .select('id, journal_entry_id')
        .eq('company_id', companyId)
        .eq('sha256_hash', hash)
        .eq('is_current_version', true)
        .neq('id', documentId)
        .not('journal_entry_id', 'is', null)
        .order('id', { ascending: true })
        .range(from, to),
    )
  } catch (error) {
    fail('twin read', error as { message: string })
  }
  const entryIds = [...new Set(twins.map((t) => t.journal_entry_id).filter((id): id is string => !!id))]
  if (entryIds.length === 0) return null

  const reads = await Promise.all(
    chunk(entryIds, ENTRY_IDS_PER_READ).map((ids) =>
      supabase
        .from('journal_entries')
        .select('id, voucher_series, voucher_number')
        .eq('company_id', companyId)
        .eq('status', 'posted')
        .in('id', ids),
    ),
  )
  const entryError = reads.find((r) => r.error)?.error
  if (entryError) fail('entry read', entryError)
  const entries = reads.flatMap((r) => r.data ?? [])
  const posted = ((entries ?? []) as Array<{ id: string; voucher_series: string | null; voucher_number: number | null }>)
    .filter((e) => e.voucher_number != null && e.voucher_number > 0)
    .sort((a, b) => (a.voucher_series ?? '').localeCompare(b.voucher_series ?? '') || (a.voucher_number ?? 0) - (b.voucher_number ?? 0))
  if (posted.length === 0) return null
  const released = await releasedEntries(supabase, companyId, posted.map((e) => e.id))
  const first = posted.find((e) => !released.has(e.id))
  return first ? { journal_entry_id: first.id, voucher: formatVoucher(first) } : null
}
