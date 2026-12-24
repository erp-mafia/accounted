import type { SupabaseClient } from '@supabase/supabase-js'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'
import { previousSystemEntries } from '@/lib/bookkeeping/imported-entries'

const log = createLogger('extensions/arcim-migration/underlag-not-fetched')

/**
 * How many imported verifikat came in without any underlag, when no
 * underlag run has ever brought one.
 *
 * The ledger and the registers come from the provider in the migration; the
 * underlag (receipts and invoices on the verifikat) come in a separate run,
 * "Hämta underlag", that needs the provider's file access. A company whose
 * migration finished without that run keeps every verifikat and no file, and
 * the connection said nothing about it: an owner read the bookkeeping as not
 * having come over at all. The connection now says how many verifikat wait
 * for their underlag and what to do.
 *
 * Asked only where no underlag run is kept for the provider, or the one kept
 * stopped before it had a file to fetch (documentImportRunCameToNothing). A
 * run from before runs were kept leaves no summary but does leave documents,
 * so the answer is a count only when not one imported verifikat has a
 * document: then no run can have brought any, and the count is exactly the
 * verifikat without underlag. Otherwise, and on any failed read, null: the
 * line stays away rather than claim something the books do not show.
 */
export async function countImportedVouchersWithoutUnderlag(
  supabase: SupabaseClient,
  companyId: string,
): Promise<number | null> {
  try {
    // Any imported verifikat with a document at all: one row is enough.
    const documented = await supabase
      .from('journal_entries')
      .select('id, document_attachments!document_attachments_journal_entry_id_fkey!inner(id)')
      .eq('company_id', companyId)
      .eq('source_type', 'import')
      .eq('status', 'posted')
      .limit(1)
    if (documented.error) {
      log.warn('imported verifikat without underlag could not be counted', { companyId, reason: documented.error.message })
      return null
    }
    if ((documented.data ?? []).length > 0) return null
    // The previous system's verifikat: a mailed SIE file's are no migration
    // and their underlag is the file itself (imported-entries.ts).
    const imported = await previousSystemEntries(supabase, 'id', { count: 'exact', head: true })
      .eq('company_id', companyId)
      .eq('status', 'posted')
    if (imported.error) {
      log.warn('imported verifikat without underlag could not be counted', { companyId, reason: imported.error.message })
      return null
    }
    const total = imported.count ?? 0
    return total > 0 ? total : null
  } catch (err) {
    log.error('imported verifikat without underlag could not be counted', toError(err), { companyId })
    return null
  }
}
