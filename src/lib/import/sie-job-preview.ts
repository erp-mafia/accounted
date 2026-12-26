import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePeriodLockForDate } from '@/lib/core/bookkeeping/period-status'
import { checkSIEImportAdmission } from './sie-admission'
import type { SIEAppendOptions, SIEAppendPlan, SIEAppendVoucher } from './sie-append'
import { formatSieArtifactWarning, scanSieForCp1252Artifacts } from './sie-artifact-scan'
import { class9OffZeroNoticeOf } from './sie-class9'
import { continuityWarnings, diagnoseOpeningBalanceContinuity } from './sie-continuity'
import { collectSIEDimensionUsage } from './sie-dimensions'
import { generateImportPreview } from './sie-import'
import {
  checkSIEJob, offerMigrationRestart, sieAdmissionRefusalError, sieFileAlreadyImportedError, SIEJobValidationError,
  voucherDate, type CheckedSIEJob, type SIEJobOptions,
} from './sie-jobs'
import { calculateFileHash, validateSIEFile } from './sie-parser'
import { remappedSIEAccounts, remappedSIEAccountsText } from './sie-preview-mappings'
import type { AccountMapping } from './types'

/** What submitting an SIE file would import, snake_case as the v1 API answers it. */
export interface SIEJobPreview {
  /** `append` adds the file's new vouchers to an imported year; `import` reads the whole file in. */
  mode: 'import' | 'append'
  file: {
    filename: string
    company_name: string | null
    org_number: string | null
    sie_type: number | null
    source_program: string | null
    fiscal_year: { start: string; end: string }
    account_count: number
    voucher_count: number
    transaction_line_count: number
    opening_balance_total: number
  }
  /** The fiscal year the vouchers land in; null when the import would create it. */
  fiscal_period_id: string | null
  /** The file's #ORGNR against the company's number; null when either is missing. */
  org_number_match: boolean | null
  /** Errors do not stop the import here, but the file should be exported again. Swedish. */
  validation: { valid: boolean; errors: string[]; warnings: string[] }
  append: SIEAppendPreview | null
}

/** One line as the import would book it, in SEK, named as GET /journal-entries names a booked one. */
export interface SIEAppendPreviewLine {
  /** After the account mapping. */
  account_number: string
  debit_amount: number
  credit_amount: number
  line_description: string | null
  /** SIE dimension tags, { "<dim_no>": "<code>" }: "1" kostnadsställe, "6" projekt. */
  dimensions: Record<string, string>
}

export interface SIEAppendPreview {
  base_import_id: string | null
  counts: { total: number; already_booked: number; possible_duplicates: number; to_add: number }
  /** The vouchers the books do not hold, in file order. */
  vouchers: Array<{
    source_voucher: string
    date: string
    description: string
    amount: number
    series: string
    verdict: 'new' | 'possible_duplicate'
    would_add: boolean
    matched_voucher: string | null
    /** Only when the lines are asked for; null when they did not fit (lines_truncated). */
    lines?: SIEAppendPreviewLine[] | null
  }>
  vouchers_truncated: boolean
  /** Only when the lines are asked for: a voucher's lines did not fit the answer. */
  lines_truncated?: boolean
  series: Array<{ source: string; target: string; exists: boolean; vouchers: number }>
}

/**
 * What the preview with lines may take, and the lines of it, in bytes. The
 * hosted platform refuses a response over 4.5 MB without an error envelope.
 * One voucher may hold 20 000 lines, and a voucher's text has no length limit.
 */
const PREVIEW_BYTES = 4_000_000
const PREVIEW_LINES_BYTES = 3_000_000

/** Each voucher's lines, all of them or null, until the budget is spent. */
function previewLines(vouchers: SIEAppendVoucher[], budget: number): Map<SIEAppendVoucher, SIEAppendPreviewLine[] | null> {
  let left = budget
  return new Map(vouchers.map((voucher) => {
    const lines = (voucher.lines ?? []).map((line): SIEAppendPreviewLine => ({
      account_number: line.account_number,
      debit_amount: line.debit_amount,
      credit_amount: line.credit_amount,
      line_description: line.line_description,
      dimensions: line.dimensions,
    }))
    const bytes = Buffer.byteLength(JSON.stringify(lines), 'utf8')
    if (bytes > left) return [voucher, null]
    left -= bytes
    return [voucher, lines]
  }))
}

/** `linesBudget` is what the vouchers' lines may take, in bytes; null leaves them out. */
function appendPreview(plan: SIEAppendPlan, options: SIEJobOptions, linesBudget: number | null): SIEAppendPreview {
  const lines = linesBudget === null ? null : previewLines(plan.vouchers, linesBudget)
  return {
    base_import_id: plan.baseImportId,
    counts: {
      total: plan.counts.total,
      already_booked: plan.counts.present,
      possible_duplicates: plan.counts.possibleDuplicates,
      to_add: plan.counts.toAdd,
    },
    vouchers: plan.vouchers.flatMap((voucher) => voucher.verdict === 'new' || voucher.verdict === 'possible_duplicate'
      ? [{
          source_voucher: voucher.sourceId,
          date: voucher.date,
          description: voucher.description,
          amount: voucher.amount,
          series: voucher.series,
          verdict: voucher.verdict,
          would_add: voucher.verdict === 'new' || options.includePossibleDuplicates === true,
          matched_voucher: voucher.matchedVoucher,
          ...(lines ? { lines: lines.get(voucher) ?? null } : {}),
        }]
      : []),
    vouchers_truncated: plan.vouchersTruncated,
    ...(lines ? { lines_truncated: [...lines.values()].includes(null) } : {}),
    series: plan.series,
  }
}

/**
 * A plain import starts whatever the company lock date is, and stops on the
 * first voucher behind it. An append is refused by its plan instead.
 */
async function lockDateWarnings(
  supabase: SupabaseClient, companyId: string, { parsed, options }: CheckedSIEJob,
): Promise<string[]> {
  if (!options.importTransactions || !parsed.vouchers.length) return []
  const first = parsed.vouchers.map(voucherDate).sort()[0]
  const lock = await resolvePeriodLockForDate(supabase, companyId, first)
  if (lock.status.lookup_failed) throw new Error('SIE preview: the company lock date could not be read')
  if (lock.layer !== 'company_lock_date') return []
  return [`Bokföringen är låst t.o.m. ${lock.status.lock_date ?? first}, och filens första verifikation är daterad ${first}. ` +
    'Lås upp under Inställningar > Bokföring (Bokföring låst t.o.m.) före importen, annars kan den inte slutföras.']
}

/**
 * Whether the file already has an import in the year that is neither undone
 * nor failed: start_sie_append_job never books one file twice.
 */
async function hasImportOfFile(supabase: SupabaseClient, companyId: string, periodId: string, content: string): Promise<boolean> {
  const { data, error } = await supabase.from('sie_imports').select('id')
    .eq('company_id', companyId).eq('fiscal_period_id', periodId).eq('file_hash', await calculateFileHash(content))
    .not('job_state', 'in', '(undone,failed)').limit(1)
  if (error) throw error
  return (data ?? []).length > 0
}

/** The codes the job refuses when it registers the file's dimensions, before it books anything. */
function dimensionCodeWarnings({ parsed }: CheckedSIEJob): string[] {
  const { invalidCodes } = collectSIEDimensionUsage(parsed)
  if (!invalidCodes.size) return []
  return [`Filen har dimensionskoder som importen inte tar emot: ${[...invalidCodes].slice(0, 5).join(', ')}. ` +
    'En kod får ha högst 40 tecken och inte innehålla ", { eller }. Rätta filen före importen, annars stoppas den.']
}

/** Swedish, as the MCP preflight words them. */
async function previewWarnings(
  supabase: SupabaseClient, companyId: string, checked: CheckedSIEJob, fiscalYear: { start: string; end: string },
): Promise<string[]> {
  const { parsed, mappings, options, appendPlan } = checked
  const artifacts = scanSieForCp1252Artifacts(parsed)
  const remapped = remappedSIEAccounts(parsed, mappings)
  // An append's plan compares the IB itself: it refuses, or warns in its own warnings.
  const continuity = appendPlan ? null : await diagnoseOpeningBalanceContinuity(supabase, companyId, parsed, mappings)
  // So does its class 9, against what the year already holds there.
  const class9 = appendPlan || !options.importTransactions ? null : class9OffZeroNoticeOf(parsed, mappings)
  return [
    ...(artifacts.flagged ? [formatSieArtifactWarning(artifacts)] : []),
    ...(continuity ? continuityWarnings(continuity, fiscalYear) : []),
    ...(remapped.length > 0 ? [remappedSIEAccountsText(remapped)] : []),
    ...(class9 ? [class9] : []),
    ...dimensionCodeWarnings(checked),
    ...(appendPlan ? appendPlan.warnings : await lockDateWarnings(supabase, companyId, checked)),
  ]
}

/**
 * What submitSIEJob would do with the same arguments, without archiving,
 * queueing or booking anything: the dry run of POST /api/v1/.../imports/sie.
 *
 * Refuses with the import's own error: its checks are checkSIEJob, and what
 * the year already holds is sie_import_admission_refusal, the rule the job
 * starts under. State can change before the import, which decides again.
 * A replacement is not previewed: it also undoes the year's import, and the
 * refusals of that undo are the database's.
 *
 * `shown.includeLines` adds each listed append voucher's lines. They are the
 * prepared entries the job writes, not a second reading of the file.
 */
export async function previewSIEJob(
  supabase: SupabaseClient, companyId: string, content: string, mappings: AccountMapping[], options: SIEJobOptions,
  shown: Pick<SIEAppendOptions, 'includeLines'> = {},
): Promise<SIEJobPreview> {
  const checked = await checkSIEJob(supabase, companyId, content, mappings, options, shown)
  const { parsed, orgCheck, appendPlan } = checked
  // checkSIEJob refuses a file without a resolvable year.
  const fiscalYear = { start: parsed.stats.fiscalYearStart!, end: parsed.stats.fiscalYearEnd! }

  const admission = await checkSIEImportAdmission(supabase, companyId, fiscalYear, {
    importOpeningBalances: checked.options.importOpeningBalances,
    createFiscalPeriod: checked.options.createFiscalPeriod,
  })
  if (admission.fiscalYear.verdict === 'conflict' || admission.fiscalYear.verdict === 'invalid') {
    throw new SIEJobValidationError(admission.fiscalYear.message)
  }
  // An append goes into a year that holds an import: only an unfinished one stops it.
  if (admission.refusal && (!appendPlan || admission.refusal.reason === 'unfinished_import')) {
    throw await offerMigrationRestart(sieAdmissionRefusalError(admission.refusal), supabase, companyId)
  }
  if (appendPlan?.fiscalPeriodId && await hasImportOfFile(supabase, companyId, appendPlan.fiscalPeriodId, content)) {
    throw sieFileAlreadyImportedError()
  }

  const summary = generateImportPreview(parsed, checked.mappings)
  const validation = validateSIEFile(parsed, { importOpeningBalances: checked.options.importOpeningBalances })
  const preview: SIEJobPreview = {
    mode: appendPlan ? 'append' : 'import',
    file: {
      filename: checked.options.filename,
      company_name: summary.companyName,
      org_number: summary.orgNumber,
      sie_type: parsed.header.sieType ?? null,
      source_program: parsed.header.program ?? null,
      fiscal_year: fiscalYear,
      account_count: summary.accountCount,
      voucher_count: summary.voucherCount,
      transaction_line_count: summary.transactionLineCount,
      opening_balance_total: summary.openingBalanceTotal,
    },
    fiscal_period_id: admission.fiscalYear.verdict === 'match' ? admission.fiscalYear.periodId : null,
    org_number_match: orgCheck.fileOrgNumber && orgCheck.companyOrgNumber ? !orgCheck.mismatch : null,
    validation: {
      valid: validation.valid,
      errors: validation.errors,
      warnings: [...validation.warnings, ...(await previewWarnings(supabase, companyId, checked, fiscalYear))],
    },
    append: appendPlan ? appendPreview(appendPlan, checked.options, null) : null,
  }
  if (!appendPlan || !shown.includeLines) return preview
  const left = PREVIEW_BYTES - Buffer.byteLength(JSON.stringify(preview), 'utf8')
  return { ...preview, append: appendPreview(appendPlan, checked.options, Math.min(PREVIEW_LINES_BYTES, left)) }
}
