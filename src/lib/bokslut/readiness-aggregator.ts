import type { SupabaseClient } from '@supabase/supabase-js'
import { filesIncomeReturn, resolveCompanyEntityType } from '@/lib/company/entity-type'
import { firstYearStartWarnings } from '@/lib/company/first-year-start'
import type { EntityType } from '@/types'
import { validateYearEndReadiness } from '@/lib/core/bookkeeping/year-end-service'
import { getReconciliationStatus } from '@/lib/reconciliation/bank-reconciliation'
import { resolveCashAccountScope } from '@/lib/reconciliation/cash-account-scope'
import { generateARReconciliation } from '@/lib/reports/ar-reconciliation'
import { generateReconciliation as generateAPReconciliation } from '@/lib/reports/supplier-reconciliation'
import { computeEfDeclarationPreview } from '@/lib/bokslut/enskild-firma/ef-declaration-preview'
import { assetRegisterDifferences } from '@/lib/bokslut/assets/register-ledger-tie-out'
import { bankRowsBookedTwice } from '@/lib/bokslut/bank-rows-booked-twice'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { voucherPageHref } from '@/lib/bookkeeping/voucher-peek'
import { formatCurrency } from '@/lib/utils'
import { createLogger } from '@/lib/logger'
import { describeFiscalYearGap, findFiscalYearGaps, type PeriodLike } from '@/lib/bookkeeping/fiscal-year-gaps'
import { listReconciliationAccounts } from '@/lib/reconciliation/service'
import type { YearEndBlocker, YearEndValidation } from '@/types'
import { whereMigrationImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { previousSystemEntries } from '@/lib/bookkeeping/imported-entries'
import { frameworkForYear } from '@/lib/bokslut/framework-for-year'
import { loadK3FirstYearTransition } from '@/lib/bokslut/arsredovisning/k3-first-year'
import { loadK3DeferredTaxRefusals } from '@/lib/bokslut/arsredovisning/k3-deferred-tax'
import { isOutsideSupportCode } from '@/lib/bokslut/arsredovisning/flow/issues'
import { k3TransitionHref } from '@/lib/bokslut/k3-transition/transition'
import { fiscalPeriodNotFound, fiscalPeriodOrNull } from '@/lib/bookkeeping/fiscal-period-row'

const log = createLogger('bokslut-readiness')

export type ReminderSeverity = 'info' | 'warning'

export interface BokslutReminder {
  /** Stable id so the UI can suppress duplicates and link to docs. */
  code: string
  severity: ReminderSeverity
  /** Swedish, user-facing. */
  message: string
  /** Optional deep link to the relevant resolution surface. */
  href?: string
}

export interface BokslutReadinessReport {
  /** Mirrors validateYearEndReadiness.ready: true ⇔ no blocking errors. */
  ready: boolean
  /** Blocking errors that prevent year-end execution (from year-end-service). */
  blockers: string[]
  /** Same blockers with stable machine codes (same order as `blockers`).
   *  The wizard matches on `code` to attach remediation links; `blockers`
   *  stays as plain strings for existing consumers. */
  blockerItems: YearEndBlocker[]
  /** Non-blocking warnings (from year-end-service). */
  warnings: string[]
  /** Soft reminders (Phase 2+ features not yet shipped, manual steps the user
   *  should consider). Never blockers: surfaced so users know what's manual. */
  reminders: BokslutReminder[]
  /** Convenience counts for the UI header. */
  draftCount: number
  unexplainedGapCount: number
  trialBalanceBalanced: boolean
  /** Bank reconciliation snapshot for the period. */
  reconciliation: {
    is_reconciled: boolean
    unmatched_transaction_count: number
    unmatched_gl_line_count: number
    difference: number
  } | null
  /** Period metadata so the UI can show name/dates without an extra fetch. */
  period: {
    id: string
    name: string
    period_start: string
    period_end: string
    is_closed: boolean
    locked_at: string | null
    closing_entry_id: string | null
  }
  /** Entity type drives which dispositions apply (e.g. bolagsskatt only for AB). */
  entityType: EntityType | 'handelsbolag' | 'kommanditbolag'
  /** The period holds history imported from a previous bookkeeping system
   *  (an imported verifikat or a completed SIE import for the year). The
   *  wizard asks "bokslutet redan gjort i ett tidigare program?" only then. */
  holdsImportedHistory: boolean
  /** The full raw validation, for callers that want every field. */
  rawValidation: YearEndValidation
}

/**
 * Single-fetch aggregator that drives the bokslut wizard's preflight step.
 *
 * Wraps validateYearEndReadiness (which owns the legally-required checks) and
 * layers on:
 *   - bank reconciliation snapshot for the period (informational warning if
 *     unmatched transactions exist: not a legal blocker)
 *   - soft reminders for Phase 2+ features that ship later (depreciation,
 *     accruals, tax provision). These tell the user what's manual today.
 *
 * Phase 2 will replace each reminder with a concrete proposal once the
 * relevant calculator ships.
 */
/**
 * The advisory checks below, as the page names one that could not be made
 * (Swedish, user-facing), in the order they are named. A failed read stops
 * nothing, but silence would read as a check that found nothing.
 */
const ADVISORY_CHECKS = {
  bank: 'bankavstämningen',
  bankRowsBookedTwice: 'banktransaktioner som är bokförda två gånger',
  receivables: 'kundreskontran mot konto 1510',
  payables: 'leverantörsreskontran mot konto 2440',
  signOffs: 'signeringen av balanskontona',
  assetRegister: 'anläggningsregistret mot bokföringen',
  fiscalYearGaps: 'om något räkenskapsår saknas',
  k3: 'övergången till K3 och den uppskjutna skatten (gäller bara K3)',
  capitalBasis: 'underlaget för räntefördelning',
} as const
type AdvisoryCheck = keyof typeof ADVISORY_CHECKS

/** One warning that names every check that could not be made; none when all were. */
function notCheckedWarnings(notChecked: ReadonlySet<AdvisoryCheck>): string[] {
  const names = (Object.keys(ADVISORY_CHECKS) as AdvisoryCheck[]).filter((check) => notChecked.has(check))
  if (names.length === 0) return []
  return [
    `Kunde inte kontrolleras: ${names.map((check) => ADVISORY_CHECKS[check]).join('; ')}. ` +
      'Ladda om sidan för att försöka igen, eller kontrollera det för hand innan året stängs.',
  ]
}

/**
 * A missing räkenskapsår anywhere in the chain is a warning on every
 * bokslut: balances do not roll across a hole (a one-file SIE migration
 * that skipped a year is the usual cause).
 */
async function fiscalYearGapWarnings(
  supabase: SupabaseClient,
  companyId: string,
  notChecked: Set<AdvisoryCheck>,
): Promise<string[]> {
  try {
    const { data, error } = await supabase
      .from('fiscal_periods')
      .select('id, name, period_start, period_end')
      .eq('company_id', companyId)
    if (error) throw new Error(error.message)
    return findFiscalYearGaps((data ?? []) as PeriodLike[]).map(describeFiscalYearGap)
  } catch (err) {
    log.warn('fiscal year gap check failed', { companyId, error: err instanceof Error ? err.message : String(err) })
    notChecked.add('fiscalYearGaps')
    return []
  }
}

/** The period's own rows, as the report carries them. */
type ReadinessPeriod = BokslutReadinessReport['period']

/**
 * Starts the period's checks, which read independently of each other and of
 * the validation once the period and the company's settings are known: the
 * bank snapshot, the reskontra tie-outs, the sign-off list, the EF preview
 * and the fiscal-year chain. The caller assembles the reminders in their
 * fixed order.
 */
async function startPeriodChecks(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  period: ReadinessPeriod,
  settings: { entity_type?: string | null; accounting_method?: string | null } | null,
  settingsFailed: boolean,
) {
  // Filled by the checks below as their reads fail; complete once they are awaited.
  const notChecked = new Set<AdvisoryCheck>()
  const entityType: EntityType = await resolveCompanyEntityType(supabase, companyId, settings?.entity_type)
  const accountingMethod = settings?.accounting_method ?? 'accrual'

  // Bank reconciliation snapshot for the period. Failure here must not break
  // the report: fall back to null so the UI degrades gracefully.
  const reconciliationRead = (async (): Promise<BokslutReadinessReport['reconciliation']> => {
    try {
      // Scope to the company's bank account. A 4-arg call leaves cashAccountId
      // undefined and the bank side then sums every SEK cash account while the GL
      // side stays on 1930 alone: the wizard surfaced that as "Bankavstämningen
      // visar en differens" with nothing to match (#1290).
      //
      // resolveCashAccountScope fails CLOSED on a lookup error, so the catch below
      // turns a failed lookup into "no reconciliation snapshot" rather than into
      // the unscoped pooling path that produced the phantom difference.
      const scope = await resolveCashAccountScope(supabase, companyId)
      const status = await getReconciliationStatus(
        supabase,
        companyId,
        period.period_start,
        period.period_end,
        scope.accountNumber,
        scope.currency,
        scope.cashAccountId,
        scope.includeUnassigned,
      )
      return {
        is_reconciled: status.is_reconciled,
        unmatched_transaction_count: status.unmatched_transaction_count,
        unmatched_gl_line_count: status.unmatched_gl_line_count,
        difference: status.difference,
      }
    } catch (err) {
      // No snapshot means no bank reminder: said, so it is not mistaken for a reconciled bank.
      log.warn('bank reconciliation snapshot failed; reminder omitted', { companyId, error: err instanceof Error ? err.message : String(err) })
      notChecked.add('bank')
      return null
    }
  })()

  // AR/AP tie-outs: Phase 1 avstämningar per the bokslut process, open
  // sub-ledger vs konto 1510 / 2440. Accrual companies only: under
  // kontantmetoden open invoices are deliberately not on 1510/2440 until the
  // cut-off entry below puts them there, so the tie-out is "unreconciled" by
  // construction for the whole year and would only mislead.
  // Warnings, never blockers: a difference can be legitimate (e.g. partial
  // payments settled at a different FX rate than the invoice-date rate).
  // Settings that could not be read do not say which method the company uses.
  if (settingsFailed) {
    notChecked.add('receivables')
    notChecked.add('payables')
  }
  const tieOutsRead =
    accountingMethod === 'accrual' && !settingsFailed
      ? Promise.allSettled([
          (async () => generateARReconciliation(supabase, companyId, fiscalPeriodId))(),
          (async () => generateAPReconciliation(supabase, companyId, fiscalPeriodId))(),
        ])
      : null

  // Bokslutsbilagor: every balance account signed off per balansdagen is what
  // Reko 760/765 asks for.
  const bilagorReminderRead = (async (): Promise<BokslutReminder | null> => {
    try {
      const accounts = await listReconciliationAccounts(supabase, companyId, {
        today: period.period_end,
        windowFrom: period.period_start,
        windowTo: period.period_end,
        withStatus: false,
      })
      const live = accounts.filter((a) => !a.superseded_by)
      const unsigned = live.filter((a) => !a.signed_off_through || a.signed_off_through < period.period_end)
      if (live.length === 0) return null
      return {
        code: 'bilagor_unsigned',
        severity: unsigned.length > 0 ? 'warning' : 'info',
        message:
          unsigned.length > 0
            ? `${unsigned.length} av ${live.length} balanskonton är inte signerade per balansdagen ${period.period_end}. Bokslutsbilagorna samlar avstämning, underlag och signering per konto.`
            : `Alla ${live.length} balanskonton är signerade per balansdagen ${period.period_end}. Bokslutsbilagorna kan skrivas ut.`,
        href: '/reports/bokslutsbilagor',
      }
    } catch (err) {
      log.warn('bilagor reminder failed', { companyId, fiscalPeriodId, error: err instanceof Error ? err.message : String(err) })
      notChecked.add('signOffs')
      return null
    }
  })()

  // Only a form that files NE-bilagan gets the EF declaration reminder and
  // preview; the preview itself refuses every other form, so the capability
  // is read here rather than the form compared to a string.
  //
  // Pre-compute the EF declaration so the wizard's overview reflects what
  // the user will see when they reach the dispositions step. Egenavgifter,
  // räntefördelning, periodiseringsfond-EF and expansionsfond are NOT
  // booked: they go into the NE-bilaga / INK1 (explained behind the
  // Dispositioner step's "?"). EF preview is informational: never block
  // readiness on it.
  const efPreviewRead =
    filesIncomeReturn(entityType) === 'NE'
      ? (async () => computeEfDeclarationPreview(supabase, companyId, fiscalPeriodId, { entityType }))().catch((err: unknown) => {
          log.warn('EF declaration preview failed; kapitalunderlag reminder omitted', { companyId, error: err instanceof Error ? err.message : String(err) })
          notChecked.add('capitalBasis')
          return null
        })
      : null

  const gapWarningsRead = fiscalYearGapWarnings(supabase, companyId, notChecked)
  const firstYearStartRead = firstYearStartWarnings(supabase, companyId, fiscalPeriodId)

  // The anläggningsregister against its asset accounts. Planenlig avskrivning
  // is proposed from the register, so a register that does not match the
  // balance sheet is worth knowing before the avskrivning is booked.
  const assetRegisterReminderRead = (async (): Promise<BokslutReminder | null> => {
    try {
      const differences = await assetRegisterDifferences(supabase, companyId, period)
      if (differences.length === 0) return null
      const named = differences
        .slice(0, 3)
        .map(
          (d) =>
            `konto ${d.account_number} har ${formatCurrency(d.register_cost)} i registret och ${formatCurrency(d.ledger_balance)} i bokföringen`,
        )
        .join('; ')
      const more = differences.length > 3 ? ` (och ${differences.length - 3} konton till)` : ''
      return {
        code: 'asset_register_mismatch',
        severity: 'warning',
        message: `Anläggningsregistret stämmer inte med bokföringen: ${named}${more}. Avskrivningarna föreslås från registret: rätta registret eller bokföringen innan de bokförs.`,
        href: '/assets',
      }
    } catch (err) {
      log.warn('asset register reminder failed', { companyId, fiscalPeriodId, error: err instanceof Error ? err.message : String(err) })
      notChecked.add('assetRegister')
      return null
    }
  })()

  // Bank rows booked twice in the year: two or more verifikat booked from one
  // row that stand with the same lines, so the bank account carries the row
  // more than once. The extra copies are named by voucher number, so the owner
  // can reverse them.
  const bankRowsBookedTwiceReminderRead = (async (): Promise<BokslutReminder | null> => {
    try {
      const rows = await bankRowsBookedTwice(supabase, companyId, fiscalPeriodId)
      const extras = rows
        .flatMap((row) => row.extras)
        .sort(
          (a, b) =>
            (a.voucher_series ?? 'A').localeCompare(b.voucher_series ?? 'A') ||
            (a.voucher_number ?? 0) - (b.voucher_number ?? 0),
        )
      if (extras.length === 0) return null
      const named = extras.slice(0, 3).map((e) => formatVoucher(e)).join(', ')
      const more = extras.length > 3 ? ` (och ${extras.length - 3} till)` : ''
      const head = rows.length === 1 ? '1 banktransaktion är bokförd' : `${rows.length} banktransaktioner är bokförda`
      const copies =
        extras.length === 1
          ? `verifikat ${named} är en extra kopia. Återför den med en storno`
          : `verifikat ${named}${more} är extra kopior. Återför varje extra kopia med en storno`
      return {
        code: 'bank_row_booked_twice',
        severity: 'warning',
        message: `${head} mer än en gång med samma rader: ${copies}, så att bankkontot stämmer med banken.`,
        href: voucherPageHref(extras[0].journal_entry_id),
      }
    } catch (err) {
      log.warn('bank rows booked twice reminder failed', { companyId, fiscalPeriodId, error: err instanceof Error ? err.message : String(err) })
      notChecked.add('bankRowsBookedTwice')
      return null
    }
  })()

  // A K3 year still open, read once for the two K3 reminders below. Once
  // the year is closed or locked, the årsredovisning's own findings lead
  // the way back.
  const openK3YearRead: Promise<boolean> =
    period.is_closed || period.locked_at
      ? Promise.resolve(false)
      : frameworkForYear(supabase, companyId, fiscalPeriodId).then((framework) => framework === 'k3')

  // A first K3 year after K2 is reported on its transition to K3 (K3
  // kapitel 35), booked on the year's first day from this step, and the
  // årsredovisning refuses the year without it (AR-K3-TRANSITION-MISSING).
  // The same decision (k3-first-year.ts), read while the year is open, so
  // the year is not closed without it. A warning, never a blocker.
  const k3TransitionReminderRead = (async (): Promise<BokslutReminder | null> => {
    try {
      if (!(await openK3YearRead)) return null
      const { transition, issue } = await loadK3FirstYearTransition(supabase, companyId, period)
      if (issue?.code !== 'AR-K3-TRANSITION-MISSING') return null
      // Made on another year, or booked with a voucher dated another day than
      // the transition date: how to put it right is the årsredovisning's remediation.
      const moveIt = transition && (!transition.this_year || transition.committed) ? issue.remediation : null
      return {
        code: 'k3_transition_missing',
        severity: 'warning',
        message: [issue.message, moveIt, 'Bokför övergången innan räkenskapsåret stängs: årsredovisningen enligt K3 kräver den.']
          .filter(Boolean)
          .join(' '),
        href: k3TransitionHref(fiscalPeriodId),
      }
    } catch (err) {
      log.warn('K3 transition reminder failed', { companyId, fiscalPeriodId, error: err instanceof Error ? err.message : String(err) })
      notChecked.add('k3')
      return null
    }
  })()

  // A K3 year's uppskjuten skatt is held against what the year-end's own
  // step computes for the year (Dispositioner), and the årsredovisning
  // refuses the year otherwise (AR-K3-DEFERRED-TAX-NOT-COMPUTED,
  // AR-K3-DEFERRED-TAX-MISMATCH, AR-K3-TAX-PLAN-MISSING), a first K3 year
  // after K2 included, whose transition books the opening deferred tax
  // unless the 35.27 relief is chosen, and which is outside what Accounted
  // supports when it chose the relief and carries deferred tax
  // (k3-deferred-tax.ts). The same decision, read while the year is open, so
  // the year is not closed past it, nor its deferred tax posted unawares. A
  // warning, never a blocker.
  const k3DeferredTaxReminderRead = (async (): Promise<BokslutReminder | null> => {
    try {
      if (!(await openK3YearRead)) return null
      const refusals = await loadK3DeferredTaxRefusals(supabase, companyId, period)
      if (refusals.length === 0) return null
      return {
        code: 'k3_deferred_tax',
        severity: 'warning',
        message: [
          ...refusals.flatMap((issue) => [issue.message, issue.remediation]),
          refusals.every((issue) => isOutsideSupportCode(issue.code))
            ? 'Ta ställning till det innan räkenskapsåret stängs: bokslutet föreslår årets uppskjutna skatt i steget Dispositioner och bokför den över resultaträkningen.'
            : 'Gör det innan räkenskapsåret stängs: årsredovisningen enligt K3 kräver det.',
        ]
          .filter(Boolean)
          .join(' '),
      }
    } catch (err) {
      log.warn('K3 deferred tax reminder failed', { companyId, fiscalPeriodId, error: err instanceof Error ? err.message : String(err) })
      notChecked.add('k3')
      return null
    }
  })()

  return { period, entityType, notChecked, reconciliationRead, tieOutsRead, bilagorReminderRead, efPreviewRead, gapWarningsRead, firstYearStartRead, assetRegisterReminderRead, bankRowsBookedTwiceReminderRead, k3TransitionReminderRead, k3DeferredTaxReminderRead }
}

/**
 * Whether the period holds history imported from a previous bookkeeping
 * system: a verifikat with source_type 'import' (SIE file and provider
 * migrations alike) or a completed SIE import for the year (a balances-only
 * file brings no verifikat). A mailed SIE file is no previous system
 * (imported-entries.ts). Two id-only reads capped at one row.
 *
 * Only such a year can have had its bokslut done elsewhere, so the wizard
 * prompts for Klarmarkera only then; the action itself stays reachable for
 * every eligible year. Advisory: a failed read answers false and costs only
 * the prompt.
 */
async function periodHoldsImportedHistory(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<boolean> {
  try {
    const [entries, imports] = await Promise.all([
      previousSystemEntries(supabase, 'id')
        .eq('company_id', companyId)
        .eq('fiscal_period_id', fiscalPeriodId)
        .limit(1),
      whereMigrationImportInPlace(
        supabase
          .from('sie_imports')
          .select('id')
          .eq('company_id', companyId)
          .eq('fiscal_period_id', fiscalPeriodId),
      ).limit(1),
    ])
    for (const failed of [entries.error, imports.error]) {
      if (failed) log.warn('imported history read failed', { companyId, fiscalPeriodId, error: failed.message })
    }
    return (entries.data?.length ?? 0) > 0 || (imports.data?.length ?? 0) > 0
  } catch (err) {
    log.warn('imported history check failed', { companyId, fiscalPeriodId, error: err instanceof Error ? err.message : String(err) })
    return false
  }
}

export async function buildBokslutReadinessReport(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  fiscalPeriodId: string,
): Promise<BokslutReadinessReport> {
  // The period and the company's settings are all the period's checks need,
  // so those start as soon as the two are read and run alongside the heavy
  // validation. Promise.resolve: a query builder sends its request on every
  // then(), and both readers below await these two.
  const periodRead = Promise.resolve(
    supabase
      .from('fiscal_periods')
      .select('id, name, period_start, period_end, is_closed, locked_at, closing_entry_id')
      .eq('id', fiscalPeriodId)
      .eq('company_id', companyId)
      .single(),
  )
  const settingsRead = Promise.resolve(
    supabase
      .from('company_settings')
      .select('entity_type, accounting_method')
      .eq('company_id', companyId)
      .maybeSingle(),
  )
  const checksRead = Promise.all([periodRead, settingsRead]).then(([periodResult, settingsResult]) =>
    periodResult.error || !periodResult.data
      ? null
      : startPeriodChecks(supabase, companyId, fiscalPeriodId, periodResult.data, settingsResult.data, Boolean(settingsResult.error)),
  )
  // A failure surfaces where checksRead is awaited below, after the
  // validation's as before; this only keeps one that lands while the
  // validation still runs from counting as unhandled.
  checksRead.catch(() => undefined) // surfaced where awaited below

  const [periodResult, , validation, holdsImportedHistory] = await Promise.all([
    periodRead,
    settingsRead,
    validateYearEndReadiness(supabase, companyId, userId, fiscalPeriodId),
    periodHoldsImportedHistory(supabase, companyId, fiscalPeriodId),
  ])

  const checks = await checksRead
  // No such period for this company (a tab left open after switching company,
  // a period removed since, an id that is no uuid) is an answer, not a
  // failure: a coded refusal the route turns into a 404. Only a read that
  // failed for another reason is an error.
  if (!fiscalPeriodOrNull(periodResult) || !checks) throw fiscalPeriodNotFound()
  const { period, entityType, notChecked, reconciliationRead, tieOutsRead, bilagorReminderRead, efPreviewRead, gapWarningsRead, firstYearStartRead, assetRegisterReminderRead, bankRowsBookedTwiceReminderRead, k3TransitionReminderRead, k3DeferredTaxReminderRead } =
    checks

  const reconciliation = await reconciliationRead
  const reminders: BokslutReminder[] = []

  // The transition is the year's opening balance, so it comes first, and
  // the deferred tax it may book is held with the year's own after it.
  const k3TransitionReminder = await k3TransitionReminderRead
  if (k3TransitionReminder) reminders.push(k3TransitionReminder)
  const k3DeferredTaxReminder = await k3DeferredTaxReminderRead
  if (k3DeferredTaxReminder) reminders.push(k3DeferredTaxReminder)

  if (reconciliation && !reconciliation.is_reconciled) {
    reminders.push({
      code: 'bank_reconciliation_incomplete',
      severity: 'warning',
      message:
        reconciliation.unmatched_transaction_count > 0
          ? `${reconciliation.unmatched_transaction_count} banktransaktioner är inte matchade. Avstäm banken innan bokslut.`
          : `Bankavstämningen visar en differens på ${reconciliation.difference.toFixed(2)} kr.`,
      href: '/reconciliation',
    })
  }

  const bankRowsBookedTwiceReminder = await bankRowsBookedTwiceReminderRead
  if (bankRowsBookedTwiceReminder) reminders.push(bankRowsBookedTwiceReminder)

  if (tieOutsRead) {
    const [arResult, apResult] = await tieOutsRead
    // A failed tie-out degrades to "no reminder" (these are advisory), but a
    // silently swallowed failure is indistinguishable from "reconciled" in
    // the report, so it is logged and named as not checked
    // (compliance review on the avstämning controls, BFNAR 2013:2 p. 9.16).
    if (arResult.status === 'rejected') {
      log.warn('AR tie-out (kundreskontra vs 1510) failed; reminder omitted', arResult.reason)
      notChecked.add('receivables')
    }
    if (apResult.status === 'rejected') {
      log.warn('AP tie-out (leverantörsreskontra vs 2440) failed; reminder omitted', apResult.reason)
      notChecked.add('payables')
    }
    if (arResult.status === 'fulfilled' && !arResult.value.is_reconciled) {
      reminders.push({
        code: 'ar_reconciliation_mismatch',
        severity: 'warning',
        message:
          arResult.value.unconverted_fx_count > 0
            ? `Kundreskontran kan inte stämmas av mot konto 1510: ${arResult.value.unconverted_fx_count} fakturor i utländsk valuta saknar valutakurs.`
            : `Kundreskontran stämmer inte mot konto 1510: differens ${arResult.value.difference.toFixed(2)} kr. Kontrollera obetalda kundfakturor innan bokslut.`,
        href: '/reports/kundreskontra',
      })
    }
    if (apResult.status === 'fulfilled' && !apResult.value.is_reconciled) {
      reminders.push({
        code: 'ap_reconciliation_mismatch',
        severity: 'warning',
        message:
          apResult.value.unconverted_fx_count > 0
            ? `Leverantörsreskontran kan inte stämmas av mot konto 2440: ${apResult.value.unconverted_fx_count} fakturor i utländsk valuta saknar valutakurs.`
            : `Leverantörsreskontran stämmer inte mot konto 2440: differens ${apResult.value.difference.toFixed(2)} kr. Kontrollera obetalda leverantörsfakturor innan bokslut.`,
        href: '/reports/supplier-ledger',
      })
    }
  }

  // Reminders are this year's findings only. The static guidance that used to
  // ride along on every report (accruals are manual and reversed on day one
  // of the next year; EF egenavgifter & co. are computed in the NE-bilaga,
  // not booked) lives behind the wizard's "?" on the step it belongs to, so
  // the Kontroll step does not announce the very next step on every year.

  const bilagorReminder = await bilagorReminderRead
  if (bilagorReminder) reminders.push(bilagorReminder)

  const assetRegisterReminder = await assetRegisterReminderRead
  if (assetRegisterReminder) reminders.push(assetRegisterReminder)

  if (efPreviewRead) {
    // Surface a soft warning when kapitalunderlag is missing AND the booked
    // surplus is large enough to make positive räntefördelning meaningful
    // (> 50 000 kr: the spärrbelopp). This is non-blocking but actionable:
    // the user should enter their IB equity on the dispositions step.
    const preview = await efPreviewRead
    if (preview && preview.bookedSurplus > 50_000) {
      reminders.push({
        code: 'ef_kapitalunderlag_missing',
        severity: 'warning',
        message:
          'Kapitalunderlag (IB eget kapital) saknas: räntefördelning beräknas inte. Fyll i på dispositionssteget för att utnyttja skattefördelen.',
      })
    }
  }

  const gapWarnings = await gapWarningsRead
  const firstYearStart = await firstYearStartRead

  return {
    ready: validation.ready,
    blockers: validation.errors,
    blockerItems: validation.blockers,
    // Read last: every check has been awaited by now.
    warnings: [...validation.warnings, ...gapWarnings, ...firstYearStart, ...notCheckedWarnings(notChecked)],
    reminders,
    draftCount: validation.draftCount,
    unexplainedGapCount: validation.unexplainedGaps.length,
    trialBalanceBalanced: validation.trialBalanceBalanced,
    reconciliation,
    period,
    entityType,
    holdsImportedHistory,
    rawValidation: validation,
  }
}
