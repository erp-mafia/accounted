/**
 * Several SIE files in one import: a company's fiscal years, reviewed once
 * and booked one at a time, oldest first.
 *
 * One at a time because start_sie_import_job admits one unfinished import per
 * company (sie_import_admission_refusal, 'unfinished_import'). Oldest first
 * because a year carries the year before forward, instead of booking the
 * file's own #IB, only when that year is in the books when the job is
 * admitted (the job's sealed prior_activity, sie-continuity.ts). So the next
 * file is submitted only when the one before has completed, and the order is
 * the fiscal years', never the order the files were picked in.
 *
 * A batch shares one review: one mapping over every file's accounts and one
 * set of options. What only one file can answer stays with that file, and a
 * batch holding it is refused with the file named, so the user imports that
 * one on its own: a year that already holds an import (add to it or replace
 * it is that file's choice), a fiscal year the import would refuse, a file
 * without one, two files over the same or overlapping years, a year missing
 * between two files, and files of two organisations.
 *
 * Each later file is read again once the year before it is in the books, and
 * the run stops before booking it when it would not open on the year before,
 * or its opening balance differs from what the books carry forward by more
 * than last year's result moved (sieBatchNextFileRefusal).
 *
 * Client-safe: the import wizard runs it in the browser.
 */

import { getMappingStats } from './account-mapper'
import { planChartChanges } from './chart-plan'
import { compareSourceOrgNumber } from '@/lib/company/org-number'
import { addDaysIso } from '@/lib/dates/iso'
import { isBasInternalAccount } from '@/lib/bookkeeping/result-account-ranges'
import { class9RefusalOf, onObsAccount } from './sie-class9'
import { fileResultTransfer, type ResultAccounts } from './sie-result-transfer-shape'
import type {
  AccountMapping, ImportPreview, ImportResult, ParseIssue, RcBasisPairEvidence, SIEAccount,
} from './types'

/** One parsed file of a batch, as the parse route answered it. */
export interface SIEBatchFile {
  filename: string
  /** Where the upload archived the file; the import reads it from there. */
  storagePath: string
  preview: ImportPreview
  mappings: AccountMapping[]
  /** The parser's warnings for the file. */
  issues: ParseIssue[]
  /** An import that already holds the file's year, or the same file. */
  existingImportId: string | null
}

export type SIEBatchRefusal =
  | { reason: 'no_fiscal_year'; filename: string }
  | { reason: 'fiscal_year_refused'; filename: string; message: string }
  | { reason: 'existing_import'; filename: string }
  | { reason: 'overlapping_years'; filenames: [string, string] }
  | { reason: 'missing_year'; filenames: [string, string]; from: string; to: string }
  | { reason: 'different_organisations'; filenames: [string, string] }
  | { reason: 'opening_balance_differs'; filename: string }
  | { reason: 'not_carried_forward'; filename: string }

export interface SIEBatchPlan {
  /** The files in the order they are booked: by fiscal year, oldest first. */
  ordered: SIEBatchFile[]
  /** Why the files cannot go as one batch; null when they can. */
  refusal: SIEBatchRefusal | null
}

export function planSIEBatch(files: SIEBatchFile[]): SIEBatchPlan {
  for (const file of files) {
    if (!file.preview.fiscalYearStart || !file.preview.fiscalYearEnd) {
      return { ordered: files, refusal: { reason: 'no_fiscal_year', filename: file.filename } }
    }
  }
  // ISO dates sort as strings.
  const ordered = [...files].sort((a, b) => a.preview.fiscalYearStart!.localeCompare(b.preview.fiscalYearStart!))
  for (const file of ordered) {
    const verdict = file.preview.fiscalYear
    if (verdict && (verdict.verdict === 'conflict' || verdict.verdict === 'invalid')) {
      return { ordered, refusal: { reason: 'fiscal_year_refused', filename: file.filename, message: verdict.message } }
    }
    if (file.existingImportId) {
      return { ordered, refusal: { reason: 'existing_import', filename: file.filename } }
    }
  }
  for (let i = 1; i < ordered.length; i++) {
    const before = ordered[i - 1]
    const file = ordered[i]
    if (file.preview.fiscalYearStart! <= before.preview.fiscalYearEnd!) {
      return { ordered, refusal: { reason: 'overlapping_years', filenames: [before.filename, file.filename] } }
    }
    // A year between them would be carried over: the later file would open
    // on the earlier file's closing balance, without the missing year's
    // movements, and never book its own #IB.
    const dayAfter = addDaysIso(before.preview.fiscalYearEnd!, 1)
    if (file.preview.fiscalYearStart! !== dayAfter) {
      return { ordered, refusal: { reason: 'missing_year', filenames: [before.filename, file.filename],
        from: dayAfter, to: addDaysIso(file.preview.fiscalYearStart!, -1) } }
    }
  }
  const named = ordered.filter((file) => file.preview.orgNumber?.trim())
  for (let i = 1; i < named.length; i++) {
    if (compareSourceOrgNumber(named[0].preview.orgNumber, named[i].preview.orgNumber).mismatch) {
      return { ordered, refusal: { reason: 'different_organisations', filenames: [named[0].filename, named[i].filename] } }
    }
  }
  return { ordered, refusal: null }
}

/** The accounts a file uses: its mappings, less the definitions it leaves unused. */
function usedIn(file: SIEBatchFile): Set<string> {
  const unused = new Set([...(file.preview.unusedAccounts ?? []), ...(file.preview.unusedOwnAccounts ?? [])]
    .map((account) => account.number))
  return new Set(file.mappings.map((m) => m.sourceAccount).filter((account) => !unused.has(account)))
}

/** Two files' basis-pair evidence for one account, as one tally over both would give it (rc-basis-pairs.ts). */
function mergeRcBasisPair(a: RcBasisPairEvidence | undefined, b: RcBasisPairEvidence | undefined): RcBasisPairEvidence | undefined {
  if (!a || !b) return a ?? b
  const shapes = new Map<string, RcBasisPairEvidence['pairs'][number]>()
  for (const shape of [...a.pairs, ...b.pairs]) {
    const key = `${shape.legs.join(',')}/${shape.offsets.join(',')}`
    const held = shapes.get(key)
    if (!held) { shapes.set(key, shape); continue }
    const selfAssessed = Math.max(held.lastSelfAssessedAt ?? -Infinity, shape.lastSelfAssessedAt ?? -Infinity)
    shapes.set(key, {
      ...held,
      vouchers: held.vouchers + shape.vouchers,
      lastAt: Math.max(held.lastAt, shape.lastAt),
      ...(Number.isFinite(selfAssessed) ? { lastSelfAssessedAt: selfAssessed } : {}),
    })
  }
  const ownBasis = Math.max(a.ownBasisLastAt ?? -Infinity, b.ownBasisLastAt ?? -Infinity)
  return { pairs: [...shapes.values()], ...(Number.isFinite(ownBasis) ? { ownBasisLastAt: ownBasis } : {}) }
}

/**
 * One mapping per source account over every file, so the mapping step shows
 * each account once and every import gets the same answer. The suggestion is
 * the newest file's that uses the account: a definition a year leaves unused
 * is mapped to itself, where a year that books on it may need another target
 * (a class 9 account carrying amounts goes to 2999), and the newest year's
 * name is the one a run of one-file imports would leave in the chart. With no
 * file using it, the newest file that defines it. What the files' vouchers
 * show about the account (sales with moms, a reverse-charge basis pair) is
 * gathered from every file that uses it. An import ignores the mappings of
 * accounts its file lacks, as the provider import does with all its years.
 * Class 9 is kept only when every file can keep it (sie-class9.ts).
 */
export function mergeSIEBatchMappings(ordered: SIEBatchFile[]): AccountMapping[] {
  const merged = new Map<string, { mapping: AccountMapping; used: boolean }>()
  const evidence = new Map<string, { sold: boolean; rcBasisPair?: RcBasisPairEvidence }>()
  for (const file of [...ordered].reverse()) {
    const used = usedIn(file)
    for (const mapping of file.mappings) {
      const account = mapping.sourceAccount
      const isUsed = used.has(account)
      const held = merged.get(account)
      if (!held || (isUsed && !held.used)) merged.set(account, { mapping, used: isUsed })
      if (!isUsed) continue
      const seen = evidence.get(account) ?? { sold: false }
      evidence.set(account, {
        sold: seen.sold || mapping.soldWithOutputVat === true,
        rcBasisPair: mergeRcBasisPair(seen.rcBasisPair, mapping.rcBasisPair),
      })
    }
  }
  const years = ordered.flatMap((file) => file.preview.class9Years ?? [])
  const keepsClass9 = !class9RefusalOf([...merged.values()].map(({ mapping }) => mapping), years)
  return [...merged.values()]
    .map(({ mapping, used }) => (keepsClass9 || !used || !isBasInternalAccount(mapping.sourceAccount) ? mapping : onObsAccount(mapping)))
    .map((mapping) => {
      const seen = evidence.get(mapping.sourceAccount)
      const { soldWithOutputVat: _sold, rcBasisPair: _pair, ...rest } = mapping
      return {
        ...rest,
        ...(seen?.rcBasisPair ? { rcBasisPair: seen.rcBasisPair } : {}),
        ...(seen?.sold ? { soldWithOutputVat: true as const } : {}),
      }
    })
    .sort((a, b) => a.sourceAccount.localeCompare(b.sourceAccount))
}

/** The definitions left unused in some file that no file of the batch uses. */
function unusedByAll(ordered: SIEBatchFile[], pick: (preview: ImportPreview) => SIEAccount[] | undefined): SIEAccount[] {
  const used = new Set(ordered.flatMap((file) => [...usedIn(file)]))
  const unused = new Map<string, SIEAccount>()
  for (const file of ordered) {
    for (const account of pick(file.preview) ?? []) {
      if (!used.has(account.number) && !unused.has(account.number)) unused.set(account.number, account)
    }
  }
  return [...unused.values()].sort((a, b) => a.number.localeCompare(b.number))
}

/** Every account any of the lists names, once. */
function anyOf(lists: (SIEAccount[] | undefined)[]): SIEAccount[] {
  const accounts = new Map<string, SIEAccount>()
  for (const account of lists.flatMap((list) => list ?? [])) {
    if (!accounts.has(account.number)) accounts.set(account.number, account)
  }
  return [...accounts.values()].sort((a, b) => a.number.localeCompare(b.number))
}

/**
 * The preview the shared review shows: the oldest file's year, vouchers and
 * opening balance, with what the batch decides for every file. The chart
 * plan and the mapping counts cover the merged mappings. "Only the accounts
 * the files use" leaves out only what no file uses: an account unused in one
 * year may carry the next year's amounts. Another organisation's number in
 * any file asks for the one confirmation, given for every import. The voucher
 * series of every file are listed, so the opening-balance series the review
 * suggests collides with none of them. A year missing before the company's
 * next year is not missing when a later file of the batch brings it.
 */
export function sieBatchPreview(
  ordered: SIEBatchFile[],
  mappings: AccountMapping[],
  chartNumbers: ReadonlySet<string>,
): ImportPreview {
  const lead = ordered[0].preview
  const previews = ordered.map((file) => file.preview)
  const unusedAccounts = unusedByAll(ordered, (p) => p.unusedAccounts)
  const unused = new Set(unusedAccounts.map((account) => account.number))
  const stats = getMappingStats(mappings)
  const orgNumberOf = previews.find((p) => p.orgNumber?.trim())
  const continuity = lead.openingBalanceContinuity
  return {
    ...lead,
    ...(continuity ? { openingBalanceContinuity: {
      ...continuity,
      missingYears: continuity.missingYears.flatMap((gap) => withoutBatchYears(gap, ordered)),
    } } : {}),
    orgNumber: orgNumberOf?.orgNumber ?? lead.orgNumber,
    orgNumberMismatch: previews.some((p) => p.orgNumberMismatch === true),
    companyOrgNumber: previews.find((p) => p.companyOrgNumber)?.companyOrgNumber ?? lead.companyOrgNumber,
    mappingStatus: { total: stats.total, mapped: stats.mapped, unmapped: stats.unmapped, lowConfidence: stats.lowConfidence },
    unusedAccounts,
    unusedOwnAccounts: unusedByAll(ordered, (p) => p.unusedOwnAccounts),
    archivedOnlyAccounts: anyOf(previews.map((p) => p.archivedOnlyAccounts)),
    excludedSystemAccounts: anyOf(previews.map((p) => p.excludedSystemAccounts)),
    class9Years: previews.flatMap((p) => p.class9Years ?? []),
    voucherMonths: voucherMonthsOfAll(previews),
    voucherSeriesInFile: [...new Set(previews.flatMap((p) => p.voucherSeriesInFile ?? []))].sort(),
    chart: planChartChanges(mappings, chartNumbers),
    chartUsedOnly: unused.size > 0
      ? planChartChanges(mappings.filter((m) => !unused.has(m.sourceAccount)), chartNumbers)
      : undefined,
  }
}

/** The files' vouchers with rows in other months, counted as one: the review's answer is given for every file. */
export function voucherMonthsOfAll(previews: Pick<ImportPreview, 'voucherMonths'>[]): ImportPreview['voucherMonths'] {
  const files = previews.flatMap((p) => p.voucherMonths ?? [])
  if (!files.length) return undefined
  const sum = (key: 'vouchers' | 'movable' | 'split' | 'added' | 'kept' | 'outside') => files.reduce((total, months) => total + months[key], 0)
  return {
    vouchers: sum('vouchers'), movable: sum('movable'), split: sum('split'), added: sum('added'), kept: sum('kept'), outside: sum('outside'),
    keptVouchers: files.flatMap((months) => months.keptVouchers),
    // One of each file first: the years may come from different programs.
    examples: [...files.flatMap((months) => months.examples.slice(0, 1)), ...files.flatMap((months) => months.examples.slice(1))].slice(0, 5),
  }
}

/** What of a gap between the company's years the batch's files do not bring. */
function withoutBatchYears(gap: { from: string; to: string }, ordered: SIEBatchFile[]): { from: string; to: string }[] {
  let left = [gap]
  for (const file of ordered) {
    const start = file.preview.fiscalYearStart!
    const end = file.preview.fiscalYearEnd!
    left = left.flatMap((piece) => {
      if (end < piece.from || start > piece.to) return [piece]
      const pieces: { from: string; to: string }[] = []
      if (start > piece.from) pieces.push({ from: piece.from, to: addDaysIso(start, -1) })
      if (end < piece.to) pieces.push({ from: addDaysIso(end, 1), to: piece.to })
      return pieces
    })
  }
  return left
}

/**
 * Whether the next file of a run may be booked, read again from the parse
 * route once the year before it is in the books, its opening balance measured
 * through the mappings the review submits. Refused: a year that has
 * meanwhile got an import or that the import would refuse; a year that would
 * not open on the year before it (the year before no longer in the books, or
 * the comparison could not be read), which would book the file's own #IB
 * without the review a one-file import gives it; and an opening balance the
 * books carry forward differently from the file's #IB. A one-file import
 * shows those differences and asks before booking; the run stops there, so
 * that file is imported on its own.
 *
 * One difference goes through: last year's result moved in the file's #IB
 * (2099 to 2098 or 2091), which the import books itself as the omföring.
 * fileResultTransfer decides it, the same rule the job books by, on the
 * company's legal-form accounts (`resultAccounts`, null for a form with no
 * result account of its own: then every difference stops the run). A year
 * that still opened on a difference, because the year-end would move another
 * amount, stops the run after it (sieBatchYearOpenedOff).
 */
export function sieBatchNextFileRefusal(
  next: Pick<SIEBatchFile, 'filename' | 'preview' | 'existingImportId'>,
  resultAccounts: ResultAccounts | null,
): SIEBatchRefusal | null {
  if (next.existingImportId) return { reason: 'existing_import', filename: next.filename }
  const verdict = next.preview.fiscalYear
  if (verdict && (verdict.verdict === 'conflict' || verdict.verdict === 'invalid')) {
    return { reason: 'fiscal_year_refused', filename: next.filename, message: verdict.message }
  }
  const continuity = next.preview.openingBalanceContinuity
  if (!continuity?.carriedForward) return { reason: 'not_carried_forward', filename: next.filename }
  const { differences } = continuity
  if (differences.length && !(resultAccounts && fileResultTransfer(differences, resultAccounts))) {
    return { reason: 'opening_balance_differs', filename: next.filename }
  }
  return null
}

/**
 * Whether a finished year of a run opened on another balance than its file's
 * #IB: a difference the import did not resolve (openingBalanceDifferences).
 * That year is booked as a one-file import books it once the differences are
 * confirmed; the run stops before the next year opens on top of it.
 */
export function sieBatchYearOpenedOff(result: Pick<ImportResult, 'details'>): boolean {
  return (result.details?.openingBalanceDifferences?.length ?? 0) > 0
}

/**
 * Whether a finished year's opening balance could not be compared with its
 * file's (openingBalanceNotComparedNotice): whether it opened off is not
 * known, so the run stops there too. A result that was not moved would else
 * be moved with the next year's as one.
 */
export function sieBatchYearNotCompared(result: Pick<ImportResult, 'notices'>): boolean {
  return (result.notices ?? []).some((notice) => notice.code === 'sie_ib_not_compared')
}

/** Every file's parser warnings, each led by the file it is in. */
export function sieBatchIssues(ordered: SIEBatchFile[]): ParseIssue[] {
  return ordered.flatMap((file) =>
    file.issues.map((issue) => ({ ...issue, message: `${file.filename}: ${issue.message}` })),
  )
}
