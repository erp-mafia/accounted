import type { SupabaseClient } from '@supabase/supabase-js'
import { readUnderlagFetch } from '@/lib/providers/underlag-fetch'
import { unmatchedUnderlagFiles, type UnmatchedUnderlagFile } from '@/lib/providers/underlag-unmatched'
import { countImportedCopiesOnInvoiceOnly } from '@/lib/invoices/invoice-deliveries'
import { createLogger } from '@/lib/logger'

const log = createLogger('mcp-server/migration-underlag-status')

/**
 * Where a migration's underlag step stands, read for gnubok_connect_migration.
 *
 * The files behind each verifikat are fetched by a step of its own after the
 * bookkeeping import ("Hämta underlag" on the provider's row of the import
 * page), never by the migration itself. The step's latest run is one summary
 * per company in extension_data (arcim-migration/document_import_run, written
 * by that extension's document-import-run.ts). This reads it directly, as the
 * AGI status reads skatteverket's extension_data, so the MCP server does not
 * depend on the migration extension being enabled.
 *
 *   not_fetched      no run for this provider yet
 *   expected         on their way, nothing counted yet: a run has just begun,
 *                    or the server starts one by itself after the register
 *                    import. A year is not locked or closed meanwhile
 *                    (underlag-fetch-hold.ts), and the refusal sends the agent
 *                    here
 *   incomplete       a run on its way to the end of the provider's list
 *                    (running, or continuing on the server)
 *   stopped          a run that did not get there and that nobody carries on:
 *                    it waits for the user ("Hämta underlag" again)
 *   needs_reconnect  a run stopped until the provider connection is renewed
 *   complete         a run reached the end; left_out names what did not come,
 *                    unmatched_files the files no verifikat was found for,
 *                    failed_files the files that failed
 *   unknown          the summary could not be read
 */
export type MigrationUnderlagStatus =
  | { status: 'not_fetched' | 'expected' | 'unknown' }
  | {
      status: 'incomplete' | 'stopped' | 'needs_reconnect' | 'complete'
      /** The provider refuses a stopped run for want of a licence: that comes before another try. */
      license_missing?: true
      updated_at: string | null
      on_verifikat: number
      /**
       * Customer invoice PDFs on their invoice only, on no verifikat, so not in
       * on_verifikat. Absent when there are none, and until the run is
       * complete: on_verifikat then still holds them.
       */
      on_invoice_only?: number
      total: number
      unmatched: number
      failed: number
      /**
       * Among `failed`: customer invoices the provider will not hand out as
       * PDF. Fetching again does not bring them. Absent on a run stored before
       * it counted them.
       */
      refused?: number
      /** What the provider answered about them, when it said something. It can say whom to ask there. */
      refused_answers?: { message: string; invoices: number }[]
      /**
       * Among `failed`: files the provider lists but has no content for.
       * Fetching again does not bring them. Absent when there are none.
       */
      empty?: number
      locked: number
      /** Sources the provider did not let through, as "scope:reason". */
      left_out: string[]
      /**
       * Files behind `unmatched`, up to 20 the run saved (the import page lists
       * the same). Absent when the run never named them.
       */
      unmatched_files?: MigrationUnderlagUnmatchedFile[]
      /**
       * Files behind `failed`, up to 100 the run saved (the import page lists
       * the same under "Visa vilka"). Can hold fewer than `failed`: a run
       * resumed from a summary stored before it named them keeps the older
       * count without the files. Absent when the run never named them.
       */
      failed_files?: MigrationUnderlagFailedFile[]
    }

/**
 * One file counted in `failed`, from the run's failedSamples
 * (arcim-migration document-import-run.ts FailedUnderlagSample).
 *
 *   kind              voucher, supplier_invoice or customer_invoice
 *   label             the verifikat's series and number, or the invoice
 *                     number, as the provider shows it
 *   date              the verifikat's date, '' when not known
 *   journal_entry_id  the verifikat here the file was meant for, when known
 *   refused           the provider will not hand this customer invoice out
 *                     as PDF: asking again does not bring it (all of them are
 *                     counted in the run's `refused`)
 *   empty             the provider has no content for this file: asking again
 *                     does not bring it (counted in the run's `empty`)
 */
export interface MigrationUnderlagFailedFile {
  kind: string
  label: string
  date: string
  journal_entry_id: string | null
  refused?: true
  empty?: true
}

/**
 * One file counted in `unmatched` (lib/providers/underlag-unmatched.ts).
 *
 *   label              the verifikat's series and number, or the supplier
 *                      invoice's number, in the provider; '' when unknown
 *   date               the verifikat's date, when the provider dates it
 *   fiscal_year_start  instead of date when the provider names only the year
 *   file_name          null when not known, or when the caller may not read
 *                      documents
 */
export type MigrationUnderlagUnmatchedFile = Pick<UnmatchedUnderlagFile, 'kind' | 'label' | 'reason'> & {
  file_name: string | null
  date?: string
  fiscal_year_start?: string
}

function unmatchedFiles(provider: string, samples: unknown, nameFiles: boolean): MigrationUnderlagUnmatchedFile[] | undefined {
  if (!Array.isArray(samples)) return undefined
  return unmatchedUnderlagFiles(provider, samples).map((file) => ({
    kind: file.kind,
    label: file.label,
    file_name: nameFiles ? file.fileName : null,
    ...(file.date ? { [file.dateIsYearStart ? 'fiscal_year_start' : 'date']: file.date } : {}),
    reason: file.reason,
  }))
}

function refusedCopies(run: Record<string, unknown>): { refused?: number; refused_answers?: { message: string; invoices: number }[] } {
  if (typeof run.refused !== 'number') return {}
  const answers = (Array.isArray(run.refusedAnswers) ? run.refusedAnswers : [])
    .filter((a): a is { message: string; count: number } => typeof a?.message === 'string' && typeof a?.count === 'number')
    .map((a) => ({ message: a.message, invoices: a.count }))
  return { refused: run.refused, ...(answers.length > 0 ? { refused_answers: answers } : {}) }
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function failedFiles(samples: unknown): MigrationUnderlagFailedFile[] | undefined {
  if (!Array.isArray(samples)) return undefined
  return samples
    .filter((s): s is Record<string, unknown> =>
      typeof s?.kind === 'string' && typeof s?.label === 'string')
    .map((s) => ({
      kind: s.kind as string,
      label: s.label as string,
      date: typeof s.date === 'string' ? s.date : '',
      journal_entry_id: typeof s.journalEntryId === 'string' ? s.journalEntryId : null,
      ...(s.refused === true ? { refused: true as const } : {}),
      ...(s.empty === true ? { empty: true as const } : {}),
    }))
}

export async function migrationUnderlagStatus(
  supabase: SupabaseClient,
  companyId: string,
  provider: string,
  /** nameFiles: whether the caller may read documents, and so their file names. */
  { nameFiles }: { nameFiles: boolean },
): Promise<MigrationUnderlagStatus> {
  try {
    const [{ data, error }, fetch] = await Promise.all([
      supabase
        .from('extension_data')
        .select('value')
        .eq('company_id', companyId)
        .eq('extension_id', 'arcim-migration')
        .eq('key', 'document_import_run')
        .maybeSingle(),
      readUnderlagFetch(supabase, companyId),
    ])
    if (error) {
      log.warn('underlag run not read', { companyId, code: error.code })
      return { status: 'unknown' }
    }
    if (fetch?.provider === provider && fetch.state !== 'stopped' && fetch.total === 0) return { status: 'expected' }
    const run = (data as { value?: Record<string, unknown> } | null)?.value
    if (!run || typeof run !== 'object' || run.provider !== provider) return { status: 'not_fetched' }

    const unreachable = Array.isArray(run.unreachableSources) ? run.unreachableSources : []
    const unmatched = unmatchedFiles(provider, run.unmatchedSamples, nameFiles)
    const failed = failedFiles(run.failedSamples)
    const status =
      run.needsReconnect === true ? 'needs_reconnect'
        : run.complete === true ? 'complete'
          : fetch?.state === 'stopped' ? 'stopped' : 'incomplete'
    const inPlace = count(run.linked) + count(run.skipped)
    // Only of a finished run: a slice archives its copies before the run counts
    // them, so an unfinished one would have copies taken away it never counted.
    const invoiceOnly = run.complete === true && inPlace > 0
      ? Math.min(await countImportedCopiesOnInvoiceOnly(companyId, provider), inPlace)
      : 0
    return {
      status,
      ...(status === 'stopped' && run.licenseMissing === true ? { license_missing: true as const } : {}),
      updated_at: typeof run.updatedAt === 'string' ? run.updatedAt : null,
      on_verifikat: inPlace - invoiceOnly,
      ...(invoiceOnly > 0 ? { on_invoice_only: invoiceOnly } : {}),
      total: count(run.total),
      unmatched: count(run.unmatched),
      failed: count(run.failed),
      ...refusedCopies(run),
      ...(count(run.empty) > 0 ? { empty: count(run.empty) } : {}),
      locked: count(run.locked),
      left_out: unreachable
        .filter((entry): entry is { scope: string; reason: string } =>
          typeof entry?.scope === 'string' && typeof entry?.reason === 'string')
        .map((entry) => `${entry.scope}:${entry.reason}`),
      ...(unmatched ? { unmatched_files: unmatched } : {}),
      ...(failed ? { failed_files: failed } : {}),
    }
  } catch (error) {
    // The connect card must still render: the status is extra, never the point.
    log.warn('underlag run not read', { companyId, reason: error instanceof Error ? error.message : 'unknown' })
    return { status: 'unknown' }
  }
}
