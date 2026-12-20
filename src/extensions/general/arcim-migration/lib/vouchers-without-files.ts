import type { SupabaseClient } from '@supabase/supabase-js'
import { ofLiveCompanies } from '@/lib/company/live-company'
import { createLogger } from '@/lib/logger'
import { DOCUMENT_IMPORT_RUN_KEY, parseDocumentImportRun } from './document-import-run'

const log = createLogger('extensions/arcim-migration/vouchers-without-files')

/** Runs counted per cron run (every minute): each is one company's verifikat read twice. */
const COUNT_LIMIT = 10

/** Stored in place of a number that could not be counted: the run is not asked about again. */
const COUNT_FAILED = -1

/** Imported posted verifikat without a file: those the rule lists with the imported ones, less those it lists without. */
async function importedVouchersWithoutFiles(supabase: SupabaseClient, companyId: string): Promise<number> {
  const listed = async (includeImported: boolean): Promise<number> => {
    const { data, error } = await supabase.rpc('verifikat_without_documents', {
      p_company_id: companyId,
      p_limit: 1,
      p_include_imported: includeImported,
    })
    const result = data as { ok?: boolean; code?: string; total_count?: number } | null
    if (error || !result?.ok) throw new Error(error?.message ?? result?.code ?? 'rpc returned not-ok')
    return result.total_count ?? 0
  }
  const [all, own] = await Promise.all([listed(true), listed(false)])
  return Math.max(0, all - own)
}

/**
 * Store, once per run, how many verifikat still lack their files on each run
 * that finished without access to them (underlagRunLacksVoucherFiles, the
 * same condition as the filter below). Hem says the number on every load
 * (lib/notices voucher_files_missing), so it is counted here and not there. A
 * new run replaces the summary, and the number with it.
 *
 * Written only while the row is the version read: a run that started
 * meanwhile keeps its own summary. A count that fails is logged and stored as
 * COUNT_FAILED, which Hem says nothing about: left without a value the run
 * would be picked again every minute, ahead of newer ones. Returns how many
 * runs got their number.
 */
export async function countVouchersWithoutFiles(supabase: SupabaseClient): Promise<number> {
  const { data, error } = await ofLiveCompanies(
    supabase.from('extension_data').select('id, company_id, value, updated_at, companies!inner(archived_at)'),
  )
    .eq('extension_id', 'arcim-migration')
    .eq('key', DOCUMENT_IMPORT_RUN_KEY)
    .contains('value', { complete: true, unreachableSources: [{ source: 'voucher_files', reason: 'permission' }] })
    .is('value->>vouchersWithoutFiles', null)
    .order('updated_at', { ascending: true })
    .limit(COUNT_LIMIT)
  if (error) throw new Error(`underlag runs to count could not be listed: ${error.message}`)

  let counted = 0
  for (const row of (data ?? []) as unknown as { id: string; company_id: string; value: unknown; updated_at: string }[]) {
    const run = parseDocumentImportRun(row.value)
    if (!run) continue
    const vouchersWithoutFiles = await importedVouchersWithoutFiles(supabase, row.company_id).catch((countError: unknown) => {
      log.warn('verifikat without files could not be counted', {
        companyId: row.company_id,
        reason: countError instanceof Error ? countError.message : 'unknown',
      })
      return COUNT_FAILED
    })
    const written = await supabase
      .from('extension_data')
      .update({ value: { ...run, vouchersWithoutFiles } })
      .eq('id', row.id)
      .eq('updated_at', row.updated_at)
      .select('id')
    if (written.error) {
      log.warn('the number of verifikat without files could not be stored', { companyId: row.company_id, reason: written.error.message })
    } else if ((written.data ?? []).length > 0 && vouchersWithoutFiles !== COUNT_FAILED) {
      counted++
    }
  }
  return counted
}
