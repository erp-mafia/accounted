import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePeriodLockForDate } from '@/lib/core/bookkeeping/period-status'
import { dbError } from '@/lib/errors/db-error'
import { checkSIEImportAdmission } from './sie-admission'
import { mappingsToMap } from './account-mapper'
import { movesABalance } from './sie-amounts-without-target'
import { leftOutWithoutTargetWarnings, type SIEAppendOptions, type SIEAppendPlan, type SIEAppendVoucher } from './sie-append'
import { formatSieArtifactWarning, scanSieForCp1252Artifacts } from './sie-artifact-scan'
import { class9OffZeroNoticeOf } from './sie-class9'
import { continuityWarnings, diagnoseOpeningBalanceContinuity } from './sie-continuity'
import { OPENING_DIFFERENCE_NEEDS_OPENING_BALANCE, openingDifferenceReason, openingDifferenceRefusal } from './sie-opening-difference'
import { collectSIEDimensionUsage } from './sie-dimensions'
import { generateImportPreview } from './sie-import'
import {
  checkSIEJob, offerMigrationRestart, sieAdmissionRefusalError, sieFileAlreadyImportedError, sieJobInput, SIEJobValidationError,
  voucherDate, type CheckedSIEJob, type SIEJobOptions,
} from './sie-jobs'
import { calculateFileHash, formatVoucherRef, getEffectiveOpeningBalances, validateSIEFile } from './sie-parser'
import { remappedSIEAccounts, remappedSIEAccountsText } from './sie-preview-mappings'
import { previewLine, previewSIEVouchers, VOUCHER_PAGE_MAX, type SIEPreviewLine, type SIEVoucherPage } from './sie-voucher-preview'
import type { AccountMapping, OpeningBalanceContinuity, OpeningBalanceDifference, ParsedSIEFile, SIEVoucher } from './types'

/**
 * What submitting an SIE file would import, snake_case as the v1 API answers
 * it. The page of vouchers (SIEVoucherPage) is there for an import whose lines
 * are asked for.
 */
export interface SIEJobPreview extends Partial<Pick<SIEVoucherPage, 'voucher_counts' | 'vouchers'>> {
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
  /**
   * Every account where the year opens on another balance than the file's #IB,
   * and whether options.bookOpeningBalanceDifference, given these rows, has it
   * booked. Null when nothing differs, when the books could not be compared
   * with the file, and for an append.
   */
  opening_balance_difference: SIEOpeningDifferencePreview | null
  append: SIEAppendPreview | null
}

export interface SIEOpeningDifferencePreview {
  /** In SEK, debit positive; difference is books minus file. */
  accounts: OpeningBalanceDifference[]
  can_book: boolean
  /** Why it cannot be booked and what to do instead. Swedish; null when it can. */
  reason: string | null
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
    lines?: SIEPreviewLine[] | null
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

/** A file can earn a warning on every row, and each page of the preview repeats them. */
const ROW_WARNINGS_SHOWN = 100

/** Each voucher's lines, all of them or null, until the budget is spent. */
function previewLines(vouchers: SIEAppendVoucher[], budget: number): Map<SIEAppendVoucher, SIEPreviewLine[] | null> {
  let left = budget
  return new Map(vouchers.map((voucher) => {
    const lines = (voucher.lines ?? []).map(previewLine)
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
 * Whether the import would find earlier bookkeeping, and so leave the file's
 * opening balance out: the rule start_sie_import_job seals in the job, asked
 * with the year's own last day.
 */
async function priorActivity(supabase: SupabaseClient, companyId: string, periodId: string | null, fileYearEnd: string): Promise<boolean> {
  let yearEnd = fileYearEnd
  if (periodId) {
    const { data, error } = await supabase.from('fiscal_periods').select('period_end')
      .eq('company_id', companyId).eq('id', periodId).single()
    if (error) throw dbError(error, 'SIE preview: the fiscal year could not be read')
    yearEnd = (data as { period_end: string }).period_end
  }
  const { data, error } = await supabase.rpc('sie_import_prior_activity', {
    p_company_id: companyId, p_period_end: yearEnd, p_supersedes_import_id: null,
  })
  if (error) throw dbError(error, 'SIE preview: earlier bookkeeping could not be read')
  return data === true
}

/**
 * The vouchers the import leaves out because an account on them has no target.
 * checkSIEJob let the file through, so none of them moves a balance
 * (sie-amounts-without-target.ts).
 */
function vouchersWithoutTarget(parsed: ParsedSIEFile, mappings: AccountMapping[]): SIEVoucher[] {
  const targets = mappingsToMap(mappings)
  return parsed.vouchers.filter((voucher) => voucher.lines.some((line) => !targets.get(line.account)))
}

/**
 * Names them, for a plain import; an append's plan names its own. One that
 * does move a balance refuses the file, which the MCP preflight has not asked.
 */
export function withoutTargetWarnings(parsed: ParsedSIEFile, mappings: AccountMapping[]): string[] {
  const leftOut = new Set(vouchersWithoutTarget(parsed, mappings).filter((voucher) => !movesABalance(voucher.lines)))
  return leftOutWithoutTargetWarnings(
    parsed.vouchers.flatMap((voucher, index) => leftOut.has(voucher) ? [formatVoucherRef(voucher, index + 1)] : []))
}

/**
 * A plain import starts whatever the company lock date is, and stops on the
 * first verifikat behind it. An append is refused by its plan instead.
 * `openingBalanceOn` is the day the file's opening balance would be booked.
 */
async function lockDateWarnings(
  supabase: SupabaseClient, companyId: string, checked: CheckedSIEJob, openingBalanceOn: string | null,
): Promise<string[]> {
  const { parsed, options } = checked
  // One without an amount, or on an account without a target, is left out of the import, whatever its date.
  const leftOut = new Set(vouchersWithoutTarget(parsed, checked.mappings))
  const dates = options.importTransactions
    ? parsed.vouchers.filter((voucher) => voucher.lines.some((line) => line.amount !== 0) && !leftOut.has(voucher)).map(voucherDate) : []
  const first = (openingBalanceOn ? [openingBalanceOn, ...dates] : dates).sort()[0]
  if (!first) return []
  const lock = await resolvePeriodLockForDate(supabase, companyId, first)
  if (lock.status.lookup_failed) throw new Error('SIE preview: the company lock date could not be read')
  if (lock.layer !== 'company_lock_date') return []
  const behind = first === openingBalanceOn ? 'filens ingående balans bokförs' : 'filens första verifikation är daterad'
  return [`Bokföringen är låst t.o.m. ${lock.status.lock_date ?? first}, och ${behind} ${first}. ` +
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

function openingDifferencePreview(
  continuity: OpeningBalanceContinuity | null, yearStart: string, options: Pick<SIEJobOptions, 'importOpeningBalances'>,
): SIEOpeningDifferencePreview | null {
  if (!continuity?.booking) return null
  const { differences, booking, movedBy } = continuity
  const reason = openingDifferenceReason({ booking, movedBy }, yearStart)
    ?? (options.importOpeningBalances ? null : OPENING_DIFFERENCE_NEEDS_OPENING_BALANCE)
  return { accounts: differences, can_book: reason === null, reason }
}

/** Swedish, as the MCP preflight words them. */
async function previewWarnings(
  supabase: SupabaseClient, companyId: string, checked: CheckedSIEJob, continuity: OpeningBalanceContinuity | null,
  fiscalYear: { start: string; end: string }, openingBalanceOn: string | null,
): Promise<string[]> {
  const { parsed, mappings, options, appendPlan } = checked
  const artifacts = scanSieForCp1252Artifacts(parsed)
  const remapped = remappedSIEAccounts(parsed, mappings)
  const booksDifference = !!options.bookOpeningBalanceDifference && continuity?.booking === 'offered'
  // An append's plan compares class 9 with what the year already holds there.
  const class9 = appendPlan || !options.importTransactions ? null : class9OffZeroNoticeOf(parsed, mappings)
  return [
    ...(artifacts.flagged ? [formatSieArtifactWarning(artifacts)] : []),
    ...(continuity ? continuityWarnings(continuity, fiscalYear) : []),
    ...(booksDifference ? [`Skillnaden bokförs med en egen verifikation den ${fiscalYear.start}.`] : []),
    ...(remapped.length > 0 ? [remappedSIEAccountsText(remapped)] : []),
    ...(class9 ? [class9] : []),
    ...dimensionCodeWarnings(checked),
    // An append's plan names its own.
    ...(appendPlan || !options.importTransactions ? [] : withoutTargetWarnings(parsed, mappings)),
    ...(appendPlan ? appendPlan.warnings : await lockDateWarnings(supabase, companyId, checked, openingBalanceOn)),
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
 * `shown.includeLines` adds each listed append voucher's lines and, for an
 * import, a page of its vouchers with theirs (previewSIEVouchers). They are the
 * prepared entries the job writes, not another interpretation of the file.
 */
export async function previewSIEJob(
  supabase: SupabaseClient, companyId: string, content: string, mappings: AccountMapping[], options: SIEJobOptions,
  shown: Pick<SIEAppendOptions, 'includeLines'> & { cursor?: string | null; limit?: number } = {},
): Promise<SIEJobPreview & Pick<SIEVoucherPage, 'nextCursor'>> {
  const checked = await checkSIEJob(supabase, companyId, content, mappings, options, { includeLines: shown.includeLines })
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

  const periodId = admission.fiscalYear.verdict === 'match' ? admission.fiscalYear.periodId : null
  // Asked for a file with an opening balance to leave out: nothing else follows from it.
  const opens = !appendPlan && checked.options.importOpeningBalances && getEffectiveOpeningBalances(parsed).balances.length > 0
  const year = { periodId, priorActivity: opens && await priorActivity(supabase, companyId, periodId, fiscalYear.end) }
  const openingBalanceOn = opens && !year.priorActivity ? fiscalYear.start : null

  // An append's plan compares the IB itself: it refuses, or warns in its own warnings.
  const continuity = appendPlan ? null : await diagnoseOpeningBalanceContinuity(supabase, companyId, parsed, checked.mappings)
  const approved = checked.options.bookOpeningBalanceDifference
  if (approved) {
    if (!continuity) throw new Error('SIE preview: the opening balance could not be compared with the books')
    const refusal = openingDifferenceRefusal(approved, continuity, fiscalYear.start)
    if (refusal) throw new SIEJobValidationError(refusal)
  }

  const summary = generateImportPreview(parsed, checked.mappings)
  // What the parser says of the whole file has line 0, and stays.
  const unlisted = new Set(parsed.issues.filter((issue) => issue.severity === 'warning' && issue.line > 0).slice(ROW_WARNINGS_SHOWN))
  const validation = validateSIEFile({ ...parsed, issues: parsed.issues.filter((issue) => !unlisted.has(issue)) },
    { importOpeningBalances: checked.options.importOpeningBalances })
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
    fiscal_period_id: periodId,
    org_number_match: orgCheck.fileOrgNumber && orgCheck.companyOrgNumber ? !orgCheck.mismatch : null,
    validation: {
      valid: validation.valid,
      errors: validation.errors,
      warnings: [
        ...validation.warnings,
        ...(unlisted.size ? [`Filen har ${unlisted.size} ${unlisted.size === 1 ? 'varning' : 'varningar'} till om enskilda rader.`] : []),
        ...(await previewWarnings(supabase, companyId, checked, continuity, fiscalYear, openingBalanceOn)),
      ],
    },
    opening_balance_difference: openingDifferencePreview(continuity, fiscalYear.start, checked.options),
    append: appendPlan ? appendPreview(appendPlan, checked.options, null) : null,
  }
  if (!shown.includeLines) return preview
  const left = PREVIEW_BYTES - Buffer.byteLength(JSON.stringify(preview), 'utf8')
  if (appendPlan) return { ...preview, append: appendPreview(appendPlan, checked.options, Math.min(PREVIEW_LINES_BYTES, left)) }
  return { ...preview, ...(await previewSIEVouchers(supabase, companyId, content, await sieJobInput(content, checked),
    year, { cursor: shown.cursor, limit: shown.limit ?? VOUCHER_PAGE_MAX, bytes: left })) }
}
