import { OWED_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import type { SupabaseClient } from '@supabase/supabase-js'
import { eventBus } from '@/lib/events'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import {
  BookkeepingDatabaseError,
  CannotReverseNonPostedError,
  CURRENCY_REVALUATION_ALREADY_EXISTS,
  CurrencyRevaluationAlreadyExistsError,
  EntryAlreadyReversedError,
  UnattendedCommitLimitExceededError,
} from '@/lib/bookkeeping/errors'
import { actorUnattendedCeiling } from '@/lib/bookkeeping/unattended-ceiling'
import { postingPort } from '@/lib/posting/port'
import { roundOre, ORE_TOLERANCE } from '@/lib/bokslut/rounding'
import { createLogger } from '@/lib/logger'
import { dbError } from '@/lib/errors/db-error'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { userFacing } from '@/lib/errors/user-facing'

const log = createLogger('year-end-service')
import { generateTrialBalance, type TrialBalance } from '@/lib/reports/trial-balance'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import {
  fetchPaymentsAsOf,
  outstandingAsOf,
  type PaymentsAsOf,
} from '@/lib/reports/reskontra-payments'
import {
  lockPeriod,
  closePeriod,
  countUnbookedInPeriod,
  createNextPeriod,
  fiscalYearInTheWay,
  findNextPeriod,
  unlockPeriod,
} from './period-service'
import { resolvePeriodLockForDate } from './period-status'
import { unfinishedSieImportMessage } from './sie-import-hold'
import { underlagFetchHolding, underlagFetchMessage } from '@/lib/bookkeeping/underlag-fetch-hold'
import { generateResultAppropriation, previewResultAppropriation } from './result-appropriation-service'
import {
  previewCurrencyRevaluation,
  executeCurrencyRevaluation,
  bookedRevaluationRefusal,
  postedClosingEntries,
  readYearRevaluations,
  syncCurrencyRevaluationReversals,
  valuedOnBalansdag,
  type YearRevaluationRow,
} from '@/lib/bookkeeping/currency-revaluation'
import {
  assessForeignCashAccounts,
  cashAccountExclusionWarning,
} from '@/lib/bookkeeping/cash-account-revaluation'
import { validateBalanceContinuity } from '@/lib/reports/continuity-check'
import {
  assessKontantmetodCutoff,
  legacyKontantmetodVandningWarning,
  overpaidInvoicesNote,
  rowlessSupplierInvoicesMessage,
  uncarriableInvoicesMessage,
  undatedSettlementsNote,
  type KontantmetodCutoffAssessment,
} from './kontantmetod-cutoff'
import { namedReferences } from './kontantmetod-cutoff-texts'
import {
  ARETS_RESULTAT_ACCOUNTS,
  fiscalYearLockedToCalendar,
  resolveCompanyEntityType,
  resultClosingAccounts,
} from '@/lib/company/entity-type'
import { checkPeriodDuration } from '@/lib/bookkeeping/validate-period-duration'
import { nextFiscalYearRange } from '@/lib/bookkeeping/suggest-fiscal-period'
import { formatCurrency } from '@/lib/utils'
import {
  bookedOnResultAccount,
  carryStandsOnAccount,
  overDisposedAmount,
  resultAccountLeftover,
  resultAccountResidual,
  resultMismatchSentences,
} from './prior-result-guard'
import { ARETS_RESULTAT_CLOSING_ACCOUNT, isYearTaxAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import { priorResultCarry, type PriorResultCarry } from './prior-result-carry'
import { previousYearStillOpen, type OpenPreviousYear } from './previous-year-open'
import { nextYearRefusal } from './next-year-lock'
import { nothingToClose } from './nothing-to-close'
import { standingStornoOf } from './storno-target'
import { uncarriedBalanceMessage } from './uncarried-balance'
import { buildOpeningBalanceLines, fetchObjectClosingBalances } from './opening-balance-split'
import { listVoucherGaps } from './voucher-gaps'
import {
  openingBalanceBusinessEvent,
  systemDerivedLinkBasis,
  yearEndClosingBusinessEvent,
  yearEndStornoBusinessEvent,
  type YearEndPostingContext,
} from './year-end-business-events'
import {
  assertNoOpeningBalance,
  findExistingOpeningBalance,
  linkOpeningBalance,
} from '@/lib/import/opening-balance/existing'
import type { ObjectBalanceSplit } from '@/lib/bookkeeping/dimension-carry'
import type {
  YearEndValidation,
  YearEndBlocker,
  YearEndPreview,
  YearEndResult,
  CreateJournalEntryLineInput,
  FiscalPeriod,
  JournalEntry,
  VoucherGap,
  SequenceMismatch,
  TrialBalanceRow,
} from '@/types'
import { addDaysIso, hasEnded, todayIsoStockholm } from '@/lib/dates/iso'
import { fiscalPeriodNotFound, fiscalPeriodOrNull, requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'

/**
 * The year-end blockers of a kontantmetoden cut-off (BFL 5 kap 2 §), one per
 * thing left to do, all under KONTANTMETOD_CUTOFF_REQUIRED (the readiness
 * tool's kind contract). Per invoice (#3440) there is no next-period
 * requirement and no vändning; a legacy period (aggregate cut-off with
 * vändning, self-hosted only) keeps its own messages. Pure.
 */
export function kontantmetodCutoffBlockers(
  assessment: Pick<KontantmetodCutoffAssessment, 'mode' | 'complete' | 'collection' | 'plans'>,
  opts: { hasNextPeriod: boolean },
): YearEndBlocker[] {
  const { collection } = assessment
  const blockers: YearEndBlocker[] = []
  const push = (message: string) => blockers.push({ code: 'KONTANTMETOD_CUTOFF_REQUIRED', message })

  const invalidCount = collection.unknownVatTreatment.length + collection.strayVatOnZeroRate.length
  if (invalidCount > 0) {
    push(
      `${invalidCount} fakturor kan inte tas med i kontantmetodens bokslutsavgränsning på grund av saknad eller oförenlig momsinställning. ` +
        'Rätta fakturorna och bokför avgränsningen innan bokslut.',
    )
    return blockers
  }
  if (assessment.complete) return blockers

  if (assessment.mode === 'legacy') {
    if (!opts.hasNextPeriod) {
      push(
        'Perioden har en äldre kontantmetodavgränsning med vändning, och den kan inte bedömas förrän nästa räkenskapsår är upplagt. Skapa nästa period innan bokslut.',
      )
    } else {
      push(
        'En tidigare kontantmetodavgränsning stämmer inte längre med reskontran. Kontrollera och rätta verifikaten innan bokslut.',
      )
    }
    return blockers
  }

  if (assessment.plans.length > 0) {
    push(
      `${assessment.plans.length} fakturor var obetalda vid periodens slut och ska årsomföras: kontantmetodens bokslutsavgränsning bokför en verifikation per faktura på räkenskapsårets sista dag (BFL 5 kap 2 §). ` +
        'Förhandsgranska och bokför avgränsningen innan bokslut.',
    )
  }
  const uncarriable = uncarriableInvoicesMessage(collection.uncarriable)
  if (uncarriable) push(uncarriable)
  if (collection.rowlessSupplierInvoices.length > 0) {
    push(rowlessSupplierInvoicesMessage(collection.rowlessSupplierInvoices))
  }
  if (collection.paidBeforePosting.length > 0) {
    const refs = [...new Set(collection.paidBeforePosting.map((p) => p.reference))]
    push(
      `${refs.length} fakturor som var obetalda vid periodens slut har betalats efter det med en kontantverifikation som bokförde intäkt eller kostnad och moms: ${namedReferences(refs)}. ` +
        'Bokslutsavgränsningen rättar dem (storno och rättelse mot kund- eller leverantörsreskontran). ' +
        'Kör avgränsningen igen.',
    )
  }
  if (collection.paidBeforePostingManual.length > 0) {
    const refs = [...new Set(collection.paidBeforePostingManual.map((p) => p.reference))]
    push(`${getErrorEntry('KONTANTMETOD_CUTOFF_PAID_BEFORE_POSTING_MANUAL')?.message_sv ?? ''} Fakturor: ${namedReferences(refs)}.`.trim())
  }
  if (collection.rotPartialManual.length > 0) {
    push(`${getErrorEntry('KONTANTMETOD_CUTOFF_ROT_PARTIAL_MANUAL')?.message_sv ?? ''} Fakturor: ${namedReferences(collection.rotPartialManual)}.`.trim())
  }
  if (collection.legacyCovered.length > 0) {
    const refs = collection.legacyCovered.map((c) => c.reference)
    push(`${getErrorEntry('KONTANTMETOD_LEGACY_COVERED')?.message_sv ?? ''} Fakturor: ${namedReferences(refs)}.`.trim())
  }
  return blockers
}

/**
 * Validate whether a fiscal period is ready for year-end closing.
 * Returns blocking errors and informational warnings.
 */
/**
 * Why the year after one ending on `periodEnd` cannot be created, or null. The
 * closing entry is posted before that year is created, so a year that would be
 * refused stops the close here instead of leaving it half done: an enskild firma
 * imported on broken years has no lawful twelve months to chain, and a later
 * year starting inside those twelve months leaves a shorter year in between,
 * whose length a person decides (nextFiscalYearRange).
 */
async function nextYearBlocker(
  supabase: SupabaseClient,
  companyId: string,
  periodEnd: string,
  entityTypeHint: unknown,
): Promise<YearEndBlocker | null> {
  const next = nextFiscalYearRange(periodEnd)
  if (
    checkPeriodDuration(next.start, next.end, { calendarYearOnly: true }) &&
    fiscalYearLockedToCalendar(await resolveCompanyEntityType(supabase, companyId, entityTypeHint))
  ) {
    return {
      code: 'NEXT_PERIOD_NOT_CALENDAR_YEAR',
      message: 'Nästa räkenskapsår kan inte skapas: en enskild firma har räkenskapsår till 31 december, och det här året slutar inte där',
    }
  }
  const later = await fiscalYearInTheWay(supabase, companyId, next)
  if (!later) return null
  return {
    code: 'NEXT_PERIOD_OVERLAPS',
    message:
      `Nästa räkenskapsår kan inte skapas: tolv månader från ${next.start} går in i räkenskapsåret som börjar ${later.period_start}. ` +
      'Lägg till året mellan dem under Inställningar → Bokföring och skatt → Räkenskapsår, så att det slutar dagen före.',
  }
}

/**
 * The next year's balances for the measure of what is booked on its result
 * account (bookedOnResultAccount). The year's own resultatavslut is left out,
 * also one an earlier system booked straight from the result accounts
 * ('exclude-final'): that is the next year's result, not this one's.
 */
async function nextYearRows(supabase: SupabaseClient, companyId: string, nextPeriodId: string): Promise<TrialBalanceRow[]> {
  return (await generateTrialBalance(supabase, companyId, nextPeriodId, { closingEntry: 'exclude-final' })).rows
}

/**
 * Why the close would leave the result account wrong in the next year, or
 * null: something is booked straight against it there (a dividend Dr 2099 /
 * Cr 2898), so step 11's omföring would move an amount the account does not
 * hold. The close has posted its entry, closed the year and booked the next
 * year's ingående balans by then, so it stops here instead. The amounts are
 * the preview's own (ResultAppropriationPreview.mismatch). Fails closed: a
 * check that could not be made stops the close too.
 */
async function nextYearResultBlocker(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  fiscalPeriodId: string,
  nextPeriodId: string,
): Promise<YearEndBlocker | null> {
  try {
    // Nothing on the account there is the usual case: one read and no preview.
    const rows = await nextYearRows(supabase, companyId, nextPeriodId)
    if ([...ARETS_RESULTAT_ACCOUNTS].every((account) => bookedOnResultAccount(rows, account) === null)) return null

    const preview = await previewYearEndClosing(supabase, companyId, userId, fiscalPeriodId)
    // A year with no result left to close: the close refuses it on its own and
    // books no omföring (typically one closed in the previous system).
    if (preview.closingLines.length === 0 && !preview.currencyRevaluation) return null
    const sentences = preview.resultAppropriation && resultMismatchSentences(preview.resultAppropriation)
    return sentences ? { code: 'NEXT_PERIOD_RESULT_MOVED', message: sentences.sv } : null
  } catch (err) {
    log.error('year-end readiness: next year result check failed, blocking', err as Error, { companyId, fiscalPeriodId })
    return {
      code: 'NEXT_PERIOD_RESULT_CHECK_FAILED',
      message: 'Kontrollen av vad som är bokfört på årets resultat i nästa räkenskapsår kunde inte genomföras: försök igen',
    }
  }
}

/**
 * The PRIOR_RESULT_NOT_DISPOSED sentence when the result account does not hold
 * what is left to move of the prior result (carryStandsOnAccount): usually
 * part of it was booked straight off the account, and the rest is booked by
 * hand. Both amounts are named.
 */
function priorResultByHandMessage(carry: PriorResultCarry, residual: number): string {
  const account = `${carry.resultAccount} ${carry.resultAccountName}`
  const targets = `${carry.priorResultAccount} eller ${carry.retainedAccount}`
  const partLeft = Math.sign(residual) === Math.sign(carry.remaining) && Math.abs(residual) < Math.abs(carry.remaining)
  if (partLeft) {
    return (
      `En del av föregående års resultat, ${formatCurrency(Math.abs(carry.remaining - residual))}, är redan bokförd direkt från konto ${account}, till exempel som utdelning. ` +
      `Resten, ${formatCurrency(Math.abs(residual))}, bokför du för hand till ${targets} (resultatdisposition) innan bokslutet, annars räknas det in i årets resultat.`
    )
  }
  return (
    `Konto ${account} visar ${formatCurrency(Math.abs(residual))} utöver årets resultat, men ${formatCurrency(Math.abs(carry.remaining))} av föregående års resultat är inte flyttat till ${targets}. ` +
    'Beloppen ska vara lika. Gå igenom bokningarna på kontot och rätta dem för hand innan bokslutet, annars räknas skillnaden in i årets resultat.'
  )
}

export async function validateYearEndReadiness(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  fiscalPeriodId: string
): Promise<YearEndValidation> {
  // Each blocker carries a stable machine code (YearEndBlockerCode) that the
  // bokslut wizard matches on to attach remediation links; `errors` mirrors
  // the messages for consumers of the plain string list.
  const blockers: YearEndBlocker[] = []
  const warnings: string[] = []

  // Fetch the period
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('*')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = fiscalPeriodOrNull(periodRead)

  // The blocker/warning strings below are Swedish: they render verbatim in the
  // bokslut wizard (a "stays Swedish" surface).
  // Blockers are routed on `code`, never on the wording, so rewording a
  // message is safe. Adding a NEW code is not: the MCP year_end_readiness tool
  // maps every YearEndBlockerCode to its public `kind`, so a new code needs a
  // matching entry in extensions/general/mcp-server/server.ts.
  if (!period) {
    const notFound: YearEndBlocker[] = [
      { code: 'PERIOD_NOT_FOUND', message: 'Räkenskapsperioden hittades inte' },
    ]
    return {
      ready: false,
      blockers: notFound,
      errors: notFound.map((b) => b.message),
      warnings: [],
      draftCount: 0,
      voucherGaps: [],
      unexplainedGaps: [],
      sequenceMismatches: [],
      trialBalanceBalanced: false,
    }
  }

  // Check: period must have ended (BFNAR 2017:3 / ÅRL 2:1)
  if (!hasEnded(period.period_end, todayIsoStockholm())) {
    blockers.push({
      code: 'PERIOD_NOT_ENDED',
      message: `Perioden kan inte stängas: slutdatumet har inte passerat ännu. Den kan stängas från och med ${addDaysIso(period.period_end, 1)}`,
    })
  }

  // Check: period not already closed
  if (period.is_closed) {
    blockers.push({ code: 'PERIOD_ALREADY_CLOSED', message: 'Perioden är redan stängd' })
  }

  // Check: period not locked. executeYearEndClosing posts the closing entry
  // INTO this period (step 4) and locks it itself (step 7), so a lock taken
  // beforehand only surfaces at commit as the period-lock trigger's "Cannot
  // write to locked/closed fiscal period", after readiness said ready. The
  // MCP year-end skill used to prescribe lock -> run_year_end (feedback seq
  // 392722); name the fix here instead. A closed period is locked too, but
  // "unlock it" would be wrong advice there: PERIOD_ALREADY_CLOSED covers it.
  if (!period.is_closed && period.locked_at) {
    blockers.push({
      code: 'PERIOD_LOCKED',
      message:
        'Perioden är låst: lås upp den först. Bokslutet bokför bokslutsverifikationen i perioden och låser den sedan självt',
    })
  }

  // Check: the company lock date does not cover the year's last day. The
  // closing entry is dated period_end, so a lock date on or after it fails
  // the first posting on the lock-date trigger, after readiness said ready:
  // PERIOD_LOCKED's failure, for the other lock. The automatic lock
  // (lib/company/auto-lock.ts) puts the date there the set number of days
  // after the year ends (30, 60 or 90 in the settings page), long before
  // most closings. The verdict is the triggers' own
  // (period-status.ts) and fails closed when it cannot be read. A closed year
  // is PERIOD_ALREADY_CLOSED's to report: its lock date is meant to cover it.
  if (!period.is_closed) {
    const lock = await resolvePeriodLockForDate(supabase, companyId, period.period_end)
    if (lock.layer === 'company_lock_date') {
      blockers.push({
        code: 'COMPANY_LOCK_DATE',
        message:
          `Bokföringen är låst till och med ${lock.status.lock_date}, och bokslutet bokförs på räkenskapsårets sista dag (${period.period_end}). ` +
          'Flytta först tillbaka låsdatumet under Inställningar → Bokföring. ' +
          'Om automatisk låsning är på: stäng av den medan bokslutet görs, annars kan datumet låsas igen nästa natt',
      })
    } else if (lock.status.lookup_failed) {
      blockers.push({
        code: 'COMPANY_LOCK_DATE_CHECK_FAILED',
        message: 'Det gick inte att kontrollera om räkenskapsårets sista dag är låst. Försök igen',
      })
    }
  }

  // Check: no SIE import or undo still holds the year. The closing entry is
  // refused while it does (guard_sie_held_entry), but only after step 2 has
  // already posted the currency revaluation, and the lock in step 7 is
  // refused too (assertNoUnfinishedSieImport). Say so before anything runs.
  if (period.import_hold) {
    blockers.push({
      code: 'SIE_IMPORT_UNFINISHED',
      message: unfinishedSieImportMessage(period.name, 'year_end'),
    })
  }

  // Check: closing entry doesn't already exist
  if (period.closing_entry_id) {
    blockers.push({
      code: 'CLOSING_ENTRY_EXISTS',
      message: 'Bokslutsverifikation finns redan för perioden',
    })
  }

  // Check: no draft entries. Fails closed: a failed count used to read as 0
  // drafts, so the year could close with drafts left in it.
  const { count: draftCount, error: draftError } = await supabase
    .from('journal_entries')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('status', 'draft')

  const drafts = draftCount ?? 0
  if (draftError) {
    log.error('year-end readiness: draft count failed, blocking', draftError, { companyId, fiscalPeriodId })
    blockers.push({
      code: 'DRAFT_CHECK_FAILED',
      message: 'Kontrollen av utkast i perioden kunde inte genomföras: försök igen',
    })
  } else if (drafts > 0) {
    blockers.push({
      code: 'DRAFT_ENTRIES',
      message: `${drafts} utkast måste bokföras eller raderas innan bokslut`,
    })
  }

  // Check: voucher continuity across all series. Unexplained gaps block
  // year-end (BFNAR 2013:2 punkt 5.8), and so does a check that did not
  // complete: a failed read used to skip the series and pass the gate.
  const voucherGaps: VoucherGap[] = []
  const unexplainedGaps: VoucherGap[] = []
  let sequenceSeries: string[] = []
  try {
    const listing = await listVoucherGaps(supabase, companyId, fiscalPeriodId)
    sequenceSeries = listing.sequenceSeries
    for (const listed of listing.gaps) {
      const gap: VoucherGap = { series: listed.series, gap_start: listed.gap_start, gap_end: listed.gap_end }
      voucherGaps.push(gap)
      if (listed.explanation) {
        warnings.push(
          `Verifikationsnummerglapp i serie ${gap.series} (${gap.gap_start}-${gap.gap_end}): dokumenterat`
        )
      } else {
        unexplainedGaps.push(gap)
        blockers.push({
          code: 'UNEXPLAINED_VOUCHER_GAP',
          message: `Oförklarat verifikationsnummerglapp i serie ${gap.series}: ${gap.gap_start}-${gap.gap_end}`,
        })
      }
    }
  } catch (err) {
    log.error('year-end readiness: voucher gap check failed, blocking', err as Error, { companyId, fiscalPeriodId })
    blockers.push({
      code: 'VOUCHER_GAP_CHECK_FAILED',
      message: 'Kontrollen av luckor i verifikationsnummerserierna kunde inte genomföras: försök igen',
    })
  }

  // Check: sequence counter reconciliation. Fails closed like the gap check
  // above: a failed read used to count as 0 and could pass the gate.
  const sequenceMismatches: SequenceMismatch[] = []
  const uncheckedSeries: string[] = []
  if (sequenceSeries.length > 0) {
    for (const series of sequenceSeries) {
      const { data: seqData, error: seqError } = await supabase
        .from('voucher_sequences')
        .select('last_number')
        .eq('company_id', companyId)
        .eq('fiscal_period_id', fiscalPeriodId)
        .eq('voucher_series', series)
        .maybeSingle()

      const { data: maxData, error: maxError } = await supabase
        .from('journal_entries')
        .select('voucher_number')
        .eq('company_id', companyId)
        .eq('fiscal_period_id', fiscalPeriodId)
        .eq('voucher_series', series)
        .neq('status', 'draft')
        .order('voucher_number', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (seqError || maxError) {
        log.error('year-end readiness: sequence counter check failed, blocking', seqError ?? maxError, {
          companyId,
          fiscalPeriodId,
          series,
        })
        uncheckedSeries.push(series)
        continue
      }

      const sequenceCounter = seqData?.last_number ?? 0
      const actualMax = maxData?.voucher_number ?? 0

      if (sequenceCounter !== actualMax) {
        sequenceMismatches.push({
          series,
          sequenceCounter,
          actualMax,
        })

        if (sequenceCounter < actualMax) {
          blockers.push({
            code: 'SEQUENCE_COUNTER_BEHIND',
            message: `Nummerserien i serie ${series} stämmer inte: räknaren står på ${sequenceCounter} men högsta verifikationsnummer är ${actualMax}`,
          })
        } else {
          warnings.push(
            `Nummerräknaren ligger före bokförda verifikationer i serie ${series}: räknare=${sequenceCounter}, högsta verifikationsnummer=${actualMax}`
          )
        }
      }
    }
  }
  if (uncheckedSeries.length > 0) {
    blockers.push({
      code: 'VOUCHER_GAP_CHECK_FAILED',
      message: `Kontrollen av nummerräknaren i serie ${uncheckedSeries.join(', ')} kunde inte genomföras: försök igen`,
    })
  }

  // Check: trial balance is balanced
  const trialBalance = await generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'include' })
  const trialBalanceBalanced = trialBalance.isBalanced

  if (!trialBalanceBalanced) {
    blockers.push({
      code: 'TRIAL_BALANCE_UNBALANCED',
      message: `Råbalansen balanserar inte: debet=${trialBalance.totalDebit}, kredit=${trialBalance.totalCredit}`,
    })
  }

  // Check: nothing is left on accounts the next year does not open on. The
  // ingående balans is posted after the year is closed for good (step 9), so
  // one that cannot balance has to stop the close here. A year with a closing
  // entry is CLOSING_ENTRY_EXISTS's to report.
  if (!period.is_closed && !period.closing_entry_id) {
    const uncarried = uncarriedBalanceMessage(trialBalance.rows)
    if (uncarried) blockers.push({ code: 'CLASS_9_NOT_ZERO', message: uncarried })
  }

  // Check: the "årets resultat" account holds only this year's result. A prior
  // year's result still sitting there (typically carried in by imported opening
  // balances that no Accounted year-end ever moved) would be added to this
  // year's by the closing entry, and the balance sheet's Årets resultat would
  // no longer match the income statement (PostHog PH 120). Only before the
  // close: once a closing entry exists, CLOSING_ENTRY_EXISTS already blocks.
  // Fails closed, like the checks above. The free pre-check on the trial
  // balance keeps the lookup off the common path, so a failed read stops only
  // a year with a leftover on one of the forms' result accounts, or one that
  // shows once this year's hand-closed result is taken off.
  const resultAccountCandidates = [...ARETS_RESULTAT_ACCOUNTS]
  let priorResultByHand = false
  if (
    !period.closing_entry_id &&
    resultAccountCandidates.some(
      (account) =>
        resultAccountLeftover(trialBalance.rows, account) !== 0 ||
        resultAccountResidual(trialBalance.rows, account) !== 0,
    )
  ) {
    try {
      // read-error-ignored: without a hint resolveCompanyEntityType reads the form off the company itself and throws when that fails
      const { data: formSettings } = await supabase
        .from('company_settings')
        .select('entity_type')
        .eq('company_id', companyId)
        .maybeSingle()
      const entityType = await resolveCompanyEntityType(supabase, companyId, formSettings?.entity_type)
      // Null for forms that close straight into equity (enskild firma, 2010).
      // A balance that is this year's result, already booked by hand, is not
      // a carry and does not block (PostHog PH 108's re-run): only what is
      // left of the ingående balans after the omföring and hand-booked
      // dispositions counts.
      const carry = await priorResultCarry(supabase, companyId, period, entityType)
      const residual = carry ? resultAccountResidual(trialBalance.rows, carry.resultAccount) : 0
      if (carry && carry.remaining !== 0) {
        priorResultByHand = !carryStandsOnAccount(carry.remaining, residual)
        blockers.push({
          code: 'PRIOR_RESULT_NOT_DISPOSED',
          message: priorResultByHand
            ? priorResultByHandMessage(carry, residual)
            : `Konto ${carry.resultAccount} ${carry.resultAccountName} bär fortfarande ${formatCurrency(Math.abs(carry.remaining))} från föregående års resultat. ` +
              `Flytta det till ${carry.priorResultAccount} eller ${carry.retainedAccount} (resultatdisposition) innan bokslutet, annars räknas det in i årets resultat.`,
        })
      }
      // The other way round (an SIE-migrated aktiebolag, 2026-09-29): the
      // prior result moved off more than it was, typically the automatic
      // omföring plus the previous system's own disposition imported into the
      // same year. The account then carries the excess with the opposite sign
      // and the close adds this year's result on top. Measured net of this
      // year's result already closed onto the account by hand (899x), so the
      // amount is what a correction must move back and the block clears once
      // one is booked.
      const excess = carry ? overDisposedAmount(carry.overMoved, residual) : 0
      if (carry && excess !== 0) {
        const amount = formatCurrency(Math.abs(excess))
        const dispositionAccounts = `${carry.priorResultAccount} eller ${carry.retainedAccount}`
        // A profit moved off too often leaves a debit, credited back; a loss the other way.
        const [debit, credit] =
          excess < 0 ? [dispositionAccounts, carry.resultAccount] : [carry.resultAccount, dispositionAccounts]
        blockers.push({
          code: 'PRIOR_RESULT_OVER_DISPOSED',
          message:
            `Från konto ${carry.resultAccount} ${carry.resultAccountName} har ${amount} mer än föregående års resultat förts bort (verifikat ${carry.movedBy.join(', ')}). ` +
            `Bokför en rättelse daterad i räkenskapsåret, senast ${period.period_end}, som för tillbaka ${amount} till ${carry.resultAccount} från ${dispositionAccounts}, där för mycket bokfördes (debet ${debit}, kredit ${credit}). ` +
            'Annars stämmer årets resultat i balansräkningen inte med resultaträkningen.',
        })
      }
    } catch (err) {
      log.error('year-end readiness: prior-result check failed, blocking', err as Error, {
        operation: 'year_end.prior_result_check',
        companyId,
        entityType: 'fiscal_period',
        entityId: fiscalPeriodId,
      })
      blockers.push({
        code: 'PRIOR_RESULT_CHECK_FAILED',
        message:
          'Kontrollen av om föregående års resultat ligger kvar på kontot för årets resultat kunde inte genomföras: försök igen',
      })
    }
  }

  // Check: at least some entries exist
  const { count: entryCount, error: entryCountError } = await supabase
    .from('journal_entries')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('status', 'posted')

  if (entryCountError) {
    // A count that failed is not a year without verifikat.
    log.warn('year-end readiness: posted entry count failed', { companyId, fiscalPeriodId, error: entryCountError.message })
    warnings.push('Kontrollen av om perioden har bokförda verifikationer kunde inte genomföras')
  } else if ((entryCount ?? 0) === 0) {
    warnings.push('Inga bokförda verifikationer i perioden')
  }

  // Check: the year has no revaluation of its own posted. The close values the
  // year itself in step 2 and refuses beside another one (the v1 and the MCP
  // door book one alone), so the way on is said here, before the close is
  // started. In a year linked to its closing entry it is the close's own.
  //
  // The year's revaluations are read once, for the next check too. A read that
  // failed is said and stops nothing: step 2 reads them again before it posts
  // anything.
  let revaluations: YearRevaluationRow[] | null = null
  try {
    revaluations = await readYearRevaluations(supabase, companyId, fiscalPeriodId)
    if (!period.is_closed && !period.closing_entry_id) {
      const refusal = await bookedRevaluationRefusal(supabase, companyId, fiscalPeriodId, revaluations)
      if (refusal) blockers.push({ code: CURRENCY_REVALUATION_ALREADY_EXISTS, message: refusal.sv })
    }
  } catch (err) {
    log.warn('year-end readiness: the revaluations of the year could not be read', {
      operation: 'year_end.revaluation_check',
      companyId,
      entityType: 'fiscal_period',
      entityId: fiscalPeriodId,
      message: err instanceof Error ? err.message : String(err),
    })
    warnings.push(
      'Kontrollen av om årets valutaomvärdering redan är bokförd kunde inte genomföras: kontrollera det manuellt innan bokslut'
    )
  }

  // Check: foreign-currency items open on balansdagen (ÅRL 4 kap. 13 §).
  //
  // Only a revaluation dated ON balansdagen discharges the duty. The previous
  // gate accepted any currency_revaluation verifikat anywhere in the period,
  // so one interim run (a June month-end revaluation) silenced the check for
  // every item still outstanding on 31 December: "we already did one, so stop
  // looking". An interim revaluation says nothing about the balansdagen value.
  const notValued = revaluations !== null && !valuedOnBalansdag(revaluations, period.period_end)

  // Both states below are warnings, never blockers: nothing in the bokslut
  // rules makes an unvalued FX item a bar to closing, and executeYearEndClosing
  // runs the revaluation itself in step 2. Escalating would block a close that
  // the very next step performs.
  try {
    const openFx = await countOpenFxItemsAtBalansdagen(supabase, companyId, period.period_end)

    // Loudest case first. A row with no exchange_rate is invisible to the
    // revaluation: previewCurrencyRevaluation partitions it into
    // `unconvertedFx` and drops it, so re-running the year-end will never
    // value it. It needs a rate on the invoice, and these rows are typically
    // the largest unmeasured exposure precisely because nothing warns on them.
    // The old query's `.not('exchange_rate','is',null)`, inherited from the
    // revaluation code, excluded exactly this case: a company whose only open
    // FX items were unconverted got no warning at all.
    if (openFx.unconverted > 0) {
      warnings.push(
        `${openFx.unconverted} ${openFx.unconverted === 1 ? 'post' : 'poster'} i utländsk valuta var öppna på balansdagen ${period.period_end} men saknar valutakurs: de kan inte värderas till balansdagskurs (ÅRL 4 kap. 13 §) och utelämnas ur omvärderingen. Registrera kursen på fakturan.`
      )
    }

    // Separate state, separate remedy: these can be valued, they just have not
    // been yet. Suppressed only by a revaluation dated on balansdagen. While
    // the year is open the close still values the ones that are booked, so
    // nobody books a revaluation alone for them. It never says to book the
    // others first: an invoice moved in from another program has no verifikat
    // here, and its sale is in the ledger already (lib/invoices/sale-first.ts).
    if (openFx.revaluable > 0 && notValued) {
      warnings.push(
        `${openFx.revaluable} ${openFx.revaluable === 1 ? 'post' : 'poster'} i utländsk valuta var öppna på balansdagen ${period.period_end} och har inte omvärderats till balansdagskurs (ÅRL 4 kap. 13 §)` +
          (period.is_closed || period.closing_entry_id
            ? ''
            : '. Bokslutet omvärderar de poster som är bokförda')
      )
    }
  } catch (err) {
    // A failed lookup must not read as "no FX exposure". Say the check did not
    // run rather than let silence pass for a clean bill of health.
    log.error('year-end: could not measure open FX items at balansdagen', err as Error, {
      operation: 'year_end.fx_readiness',
      companyId,
      entityType: 'fiscal_period',
      entityId: fiscalPeriodId,
    })
    warnings.push(
      'Kontrollen av öppna poster i utländsk valuta (ÅRL 4 kap. 13 §) kunde inte genomföras: stäm av dem manuellt innan bokslut'
    )
  }

  // Check: valutakonton the balansdag valuation leaves out (ÅRL 4 kap. 13 §).
  // The close values every avstämt one in step 2; one that is not avstämt, or
  // whose balance in its currency cannot be read, stays at its kronor, so it
  // is named here while the remedy is still open. Warnings, like the invoice
  // states above.
  try {
    const { excluded } = await assessForeignCashAccounts(supabase, companyId, period.period_end)
    for (const account of excluded) warnings.push(cashAccountExclusionWarning(account, period.period_end))
  } catch (err) {
    log.error('year-end: could not assess the foreign-currency cash accounts at balansdagen', err as Error, {
      operation: 'year_end.fx_cash_account_readiness',
      companyId,
      entityType: 'fiscal_period',
      entityId: fiscalPeriodId,
    })
    warnings.push(
      'Kontrollen av valutakonton (ÅRL 4 kap. 13 §) kunde inte genomföras: stäm av dem manuellt innan bokslut'
    )
  }

  // Check: continuity_verified flag from prior year-end
  if (period.continuity_verified === false) {
    blockers.push({
      code: 'CONTINUITY_MISMATCH',
      message: 'IB/UB-kontinuiteten stämmer inte för perioden: åtgärda avvikelserna innan bokslut',
    })
  }

  // Check: the year before no longer takes verifikat (previousYearStillOpen).
  // This year's opening balances are that year's closing balances, and nothing
  // carries a verifikat posted there after this close into them. A warning,
  // never a blocker. The year is named by its dates, not its name (see the
  // note on the next-period check below). A check that could not be made says
  // so.
  const previousYearCheckFailed =
    'Kontrollen av om föregående räkenskapsår är stängt eller låst kunde inte genomföras: kontrollera det manuellt innan bokslut'
  let openPreviousYear: OpenPreviousYear | null = null
  try {
    const previous = await previousYearStillOpen(supabase, companyId, period)
    if (previous === 'unknown') {
      warnings.push(previousYearCheckFailed)
    } else if (previous) {
      openPreviousYear = previous
      warnings.push(
        `Föregående räkenskapsår (${previous.period_start} till ${previous.period_end}) är varken stängt eller låst: verifikat som bokförs där ändrar det här årets ingående balanser efter bokslutet. ` +
          'Stäng eller lås det året först, eller klarmarkera det om bokslutet gjordes i ett tidigare program.'
      )
    }
  } catch (err) {
    log.error('year-end readiness: previous fiscal year check failed', err as Error, { companyId, fiscalPeriodId })
    warnings.push(previousYearCheckFailed)
  }

  // Check: next period state. A pre-existing next period (from SIE import,
  // manual creation, or a prior partial run) is fine (we'll reuse it), but
  // one with opening balances already booked blocks closing because we
  // can't post a second IB on top. "Already booked" is the pointer OR a
  // posted IB verifikat without one (findExistingOpeningBalance): an IB
  // booked as a voucher carries no pointer, and reading the pointer alone
  // let the close run and post a second IB after the irreversible step 8.
  //
  // The period name is not interpolated into the message: although the
  // name is user-supplied at create time and confined to the company,
  // surfacing DB-sourced strings through error paths is the kind of
  // injection footgun we'd rather close at the source than rely on the UI
  // to escape (text rendering and aria-label propagation differ).
  const nextPeriod = await findNextPeriod(supabase, companyId, fiscalPeriodId)
  if (nextPeriod) {
    if (await findExistingOpeningBalance(supabase, companyId, nextPeriod.id)) {
      blockers.push({
        code: 'NEXT_PERIOD_HAS_IB',
        message: 'Nästa räkenskapsperiod har redan ingående balanser bokförda',
      })
    } else {
      // The close books that IB after it has locked and closed this year, so a
      // next year that cannot take it stops the close here, before anything is
      // posted (nextYearRefusal). Only while there is a close to run.
      const refusal = period.is_closed || period.closing_entry_id ? null : nextYearRefusal(nextPeriod)
      if (refusal) {
        blockers.push({ code: refusal.blocker, message: refusal.sv })
      } else {
        warnings.push('Nästa räkenskapsperiod finns redan: ingående balanser bokförs i den')
      }
      // Not while an import fills the next year: its figures are half there.
      if (!period.is_closed && !period.closing_entry_id && !nextPeriod.is_closed && !nextPeriod.import_hold) {
        const blocker = await nextYearResultBlocker(supabase, companyId, userId, fiscalPeriodId, nextPeriod.id)
        if (blocker) blockers.push(blocker)
      }
    }
  }

  // Kontantmetoden is a legal hard gate, not an advisory: BFL 5 kap 2 §
  // requires every unpaid receivable and liability to be booked at the fiscal
  // year end. Gate before executeYearEndClosing posts its closing entry. A
  // later lock-time check would leave a partial close behind on failure.
  //
  // Not for a closed period: nothing can be posted into it any more (the
  // cut-off tool and its executor refuse a closed period, as does the
  // period-lock trigger), and PERIOD_ALREADY_CLOSED already says why this
  // close cannot run. A year marked closed outside the year-end
  // (close_fiscal_period_external) otherwise kept a blocker nobody could
  // clear (feedback seq 798354).
  if (!period.is_closed) {
    try {
      const { data: settings, error: settingsError } = await supabase
        .from('company_settings')
        .select('accounting_method, entity_type')
        .eq('company_id', companyId)
        .maybeSingle()

      if (settingsError) throw settingsError

      if (!nextPeriod) {
        const blocker = await nextYearBlocker(supabase, companyId, period.period_end, settings?.entity_type)
        if (blocker) blockers.push(blocker)
      }

      if (settings?.accounting_method === 'cash') {
        const assessment = await assessKontantmetodCutoff(
          supabase,
          companyId,
          period,
          nextPeriod?.id ?? null,
          await resolveCompanyEntityType(supabase, companyId, settings.entity_type),
        )
        for (const blocker of kontantmetodCutoffBlockers(assessment, {
          hasNextPeriod: Boolean(nextPeriod),
        })) {
          blockers.push(blocker)
        }

        // A warning, never a blocker: the assumption is the reskontra's own
        // as-of rule, and nothing in the books can date what the previous
        // system never recorded. The user can, against the bank.
        const undatedNote = undatedSettlementsNote(
          assessment.collection.undatedSettlements.length,
          period.period_end,
        )
        if (undatedNote) warnings.push(undatedNote)

        // A warning too: nothing is owed on an invoice paid beyond its
        // amount, so nothing is carried, but a payment registered twice is
        // for the user to check.
        const overpaidNote = overpaidInvoicesNote(assessment.collection.overpaid)
        if (overpaidNote) warnings.push(overpaidNote)

        // An earlier year end (or this one) closed with a legacy cut-off with
        // vändning: its figures stand, and its vändningar must not be stornoed.
        const legacyWarning = legacyKontantmetodVandningWarning(
          assessment.mode === 'legacy'
            ? [...assessment.legacyCutoffs, { periodEnd: period.period_end }]
            : assessment.legacyCutoffs,
        )
        if (legacyWarning) warnings.push(legacyWarning)
      }
    } catch (err) {
      log.warn('kontantmetoden cut-off readiness check failed', err as Error)
      blockers.push({
        code: 'KONTANTMETOD_CUTOFF_CHECK_FAILED',
        message:
          'Kontrollen av kontantmetodens bokslutsavgränsning kunde inte genomföras: försök igen innan bokslut',
      })
    }
  }

  // Check: unbooked bank transactions in the period. lockPeriod enforces this
  // at step 7 of executeYearEndClosing, AFTER the closing entry has already
  // posted at step 4: without this readiness check a period with unbooked
  // transactions reported ready: true and then aborted mid-flow, leaving a
  // posted closing entry on an unlocked, unclosed period. Same counter as the
  // lock guard (countUnbookedInPeriod), so the number reconciles with the
  // "att bokföra" badge. Fails CLOSED like lockPeriod: a check that could not
  // run must not pass.
  let unbookedTransactionCount = 0
  try {
    const unbooked = await countUnbookedInPeriod(
      supabase,
      companyId,
      period.period_start,
      period.period_end,
    )
    unbookedTransactionCount = unbooked.untriaged + unbooked.businessUnbooked
    if (unbookedTransactionCount > 0) {
      blockers.push({
        code: 'UNBOOKED_TRANSACTIONS',
        message: `${unbookedTransactionCount} transaktioner i perioden saknar bokföring: bokför dem eller markera dem som privata innan bokslut`,
      })
    }
  } catch (err) {
    log.warn('unbooked-transaction readiness check failed', err as Error)
    blockers.push({
      code: 'UNBOOKED_CHECK_FAILED',
      message: 'Kontrollen av obokförda transaktioner kunde inte genomföras: försök igen',
    })
  }

  // Check: the previous program's underlag are in. The close locks the year in
  // step 7, and a locked year takes no more of them. Asked here only, before
  // anything is posted. Fails closed, like the checks above. A year that is
  // closed or locked already is their blockers' to report.
  if (!period.is_closed && !period.locked_at) {
    try {
      const fetch = await underlagFetchHolding(supabase, companyId, period)
      if (fetch) {
        blockers.push({
          code: 'UNDERLAG_FETCH_UNFINISHED',
          message: underlagFetchMessage(period.name, fetch, 'year_end'),
          provider: fetch.provider,
        })
      }
    } catch (err) {
      log.error('year-end readiness: underlag fetch check failed, blocking', err as Error, { companyId, fiscalPeriodId })
      blockers.push({
        code: 'UNDERLAG_FETCH_CHECK_FAILED',
        message: 'Kontrollen av om årets underlag fortfarande hämtas kunde inte genomföras: försök igen',
      })
    }
  }

  return {
    ready: blockers.length === 0,
    blockers,
    errors: blockers.map((b) => b.message),
    warnings,
    draftCount: drafts,
    voucherGaps,
    unexplainedGaps,
    sequenceMismatches,
    trialBalanceBalanced,
    unbookedTransactionCount,
    openPreviousYear,
    priorResultByHand,
  }
}

/**
 * Preview year-end closing without persisting anything.
 * Shows the net result, closing account, and the journal entry lines that would be created,
 * plus the omföring the close books in the next period (`resultAppropriation`) unless the
 * caller opts out.
 */
export async function previewYearEndClosing(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  fiscalPeriodId: string,
  options: { resultAppropriation?: boolean } = {},
): Promise<YearEndPreview> {

  // Get entity type to determine closing account
  // read-error-ignored: without a hint resolveCompanyEntityType reads the form off the company itself and throws when that fails
  const { data: settings } = await supabase
    .from('company_settings')
    .select('entity_type')
    .eq('company_id', companyId)
    .single()

  const entityType = await resolveCompanyEntityType(supabase, companyId, settings?.entity_type)
  const { closing: closingAccount, closingName: closingAccountName } = resultClosingAccounts(entityType)

  // Get trial balance for individual account balances in class 3-8
  const { rows } = await generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'include' })
  const resultAccounts = rows.filter(
    (r) => r.account_class >= 3 && r.account_class <= 8
  )

  // The year's result per account, for the summary card and the tax check.
  // The accounts themselves are not closed: the closing entry books only the
  // result, through 8999 Årets resultat, so every account keeps its balance
  // and the huvudbok agrees with the resultaträkning after the close.
  const resultAccountSummary: { account_number: string; account_name: string; amount: number }[] = []
  let signedResult = 0

  for (const account of resultAccounts) {
    const netBalance = account.closing_debit - account.closing_credit

    if (Math.abs(netBalance) < ORE_TOLERANCE) continue

    resultAccountSummary.push({
      account_number: account.account_number,
      account_name: account.account_name,
      amount: netBalance,
    })

    // A credit balance (revenue) adds to the result, a debit balance (cost)
    // takes from it. Each account rounded first, as it is booked.
    signedResult += roundOre(-netBalance)
  }

  // netResult is the net of every class 3-8 account, 8999 included: positive
  // = vinst, negative = forlust. It is deliberately NOT taken from
  // generateIncomeStatement: that report excludes source_type='year_end'
  // entries, and bokslut-flow entries (annual depreciation, dispositioner)
  // carry that tag, so the income-statement figure misses them and the
  // summary card would mismatch the bokslutsverifikation table (issue #766).
  // A result already moved to equity by hand (Dr 8999 / Cr 2099) nets to 0
  // here, so it is never booked twice.
  const netResult = roundOre(signedResult)
  const resultAmount = roundOre(Math.abs(netResult))

  // The closing entry (resultatavslut): Dr 8999 / Cr the closing account
  // (2099/2010) for a profit, the reverse for a loss.
  const closingLines: CreateJournalEntryLineInput[] = []
  if (resultAmount > ORE_TOLERANCE) {
    const profit = netResult > 0
    closingLines.push(
      {
        account_number: ARETS_RESULTAT_CLOSING_ACCOUNT,
        debit_amount: profit ? resultAmount : 0,
        credit_amount: profit ? 0 : resultAmount,
        line_description: 'Årets resultat',
      },
      {
        account_number: closingAccount,
        debit_amount: profit ? 0 : resultAmount,
        credit_amount: profit ? resultAmount : 0,
        line_description: `Årets resultat → ${closingAccountName}`,
      },
    )
  }

  // Fetch fiscal period for closing date
  const { data: periodData, error: periodError } = await supabase
    .from('fiscal_periods')
    .select('period_end')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .maybeSingle()
  // A failed read is not "no revaluation, no omföring": readiness would pass
  // its next-year result check on that. The close itself
  // (resultAppropriation: false) reads neither off this row and calls this
  // after posting its revaluation, so it goes on as before.
  if (periodError && options.resultAppropriation !== false) {
    throw dbError(periodError, 'year-end preview: fiscal period')
  }

  let currencyRevaluation: YearEndPreview['currencyRevaluation'] = null
  if (periodData) {
    const revalPreview = await previewCurrencyRevaluation(
      supabase,
      companyId,
      periodData.period_end
    )
    // A currency whose closing rate is not out yet has no item, but is still
    // to be revalued: the year is not one with nothing to close.
    if (revalPreview.items.length > 0 || revalPreview.missingClosingRates.length > 0) {
      currencyRevaluation = revalPreview
    }
  }

  // Advisory check: an AB closing a profit year should normally have booked
  // bolagsskatt (Dr 8910 / Cr 2512) in the dispositions step. If none of the
  // year's tax accounts (isYearTaxAccount) is among the accounts being
  // closed, the profit is untaxed. This is a warning, not a blocker: zero tax
  // is legitimate when underskottsavdrag zeroes the taxable result. An
  // earlier year's, a refunded or a deferred tax (8920, 8930, 8940) is not
  // the year's tax, and årets resultat (8990-8999) holds manual result
  // closings, not tax.
  // Scanning resultAccountSummary is equivalent to a full trial-balance
  // scan: it is built from every class 3-8 account with a non-zero closing
  // balance, regardless of voucher series, so a booked tax entry cannot be
  // missed by this check.
  const hasTaxAccount = resultAccountSummary.some((a) => isYearTaxAccount(a.account_number))
  const bolagsskattMissing =
    closingAccount === '2099' && netResult > ORE_TOLERANCE && !hasTaxAccount

  // The close books a second verifikat: step 11's omföring of the result off
  // the result account in the next period. Disclose it with the same rule
  // (feedback seq 707985). The next period's ingående balans on the result
  // account will be what the account holds now plus this year's result,
  // including the balansdagen revaluation step 2 books first.
  const resultAppropriation = periodData && options.resultAppropriation !== false
    ? await previewResultAppropriation(supabase, companyId, {
        periodId: fiscalPeriodId,
        periodEnd: periodData.period_end,
        entityType,
        projectedIbNet: roundOre(
          resultAccountLeftover(rows, closingAccount) + netResult + (currencyRevaluation?.netEffect ?? 0),
        ),
        readPeriodRows: (nextPeriodId) => nextYearRows(supabase, companyId, nextPeriodId),
      })
    : null

  return {
    netResult,
    closingAccount,
    closingAccountName,
    closingLines,
    resultAccountSummary,
    currencyRevaluation,
    bolagsskattMissing,
    uncarriedBalance: uncarriedBalanceMessage(rows),
    resultAppropriation,
  }
}

/**
 * Execute year-end closing for a fiscal period.
 *
 * 1. Validate readiness
 * 2. Run currency revaluation (FX gains/losses to 3960/7960, valutakonton to 8331/8336)
 * 2a. Turn it back (återföring) on the next year's first day
 * 3. Generate closing preview and check öre balance
 * 4. Create closing entry (books årets resultat: Dr 8999 / Cr 2099 or 2010 for a profit)
 *    (a stop at 2a-7 takes back what the close posted, so it can run again)
 * 5. Set closing_entry_id on the period
 * 6. Resolve next fiscal period (reuse existing or create new)
 * 7. Lock the period
 * 8. Close the period (irreversible, every guard must run before this)
 * 9. Generate opening balances in next period
 * 10. Validate IB/UB continuity
 * 11. Omföra föregående års resultat (2099 → 2098) in the new period (AB only)
 *
 * Posting port (step 2g): every verifikat the close books goes through
 * lib/posting, which hands the engine its input unchanged and, while
 * POSTING_EVENTS is shadow or strict, records one business event per
 * verifikat (they are posted independently, with the lock and close between
 * them) and has the engine link it to the draft before a voucher number is
 * drawn. `posting` is what the door saw (its link basis), called only while
 * the port is on: off, the engine gets the calls it always did.
 */
export async function executeYearEndClosing(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  fiscalPeriodId: string,
  posting?: () => YearEndPostingContext,
): Promise<YearEndResult> {
  // An API key with an unattended ceiling never closes a year: the close
  // posts the year's whole result and the next year's IB (the balance sheet),
  // and it closes the year in step 8 before the IB is posted, so a refusal of
  // the IB there would leave a closed year without one. Refused before
  // anything is read or posted; a person closes the year in the app.
  const ceiling = actorUnattendedCeiling()
  if (ceiling !== null) throw new UnattendedCommitLimitExceededError(null, ceiling)

  // 1. Validate readiness
  const validation = await validateYearEndReadiness(supabase, companyId, userId, fiscalPeriodId)
  if (!validation.ready) {
    // Not a year of this company: a 404 at every door, not a close that failed.
    if (validation.blockers.some((blocker) => blocker.code === 'PERIOD_NOT_FOUND')) throw fiscalPeriodNotFound()
    // A refusal the readiness check wrote for the reader: a 4xx with its own
    // sentence, never an internal error (a second close of a closed year
    // answered 500). A check that could not read its data (a *_CHECK_FAILED
    // blocker) is a fault on our side, so it stays a retryable server error.
    const refusal = new Error(`Bokslutet kan inte verkställas: ${validation.errors.join('; ')}`)
    if (validation.blockers.some((blocker) => blocker.code === 'PERIOD_ALREADY_CLOSED')) {
      throw userFacing(refusal, 'PERIOD_ALREADY_CLOSED')
    }
    // What step 2 answers for the same state, in both languages.
    if (validation.blockers.every((blocker) => blocker.code === CURRENCY_REVALUATION_ALREADY_EXISTS)) {
      throw new CurrencyRevaluationAlreadyExistsError()
    }
    if (validation.blockers.some((blocker) => blocker.code.endsWith('_CHECK_FAILED'))) throw refusal
    throw userFacing(refusal, 'YEAR_END_FAILED')
  }

  // Fetch the period for dates
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('*')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = requireFiscalPeriod(periodRead)

  // 2. Execute currency revaluation BEFORE closing entry
  //    Revaluation posts to 3960/7960 and, for the valutakonton, 8331/8336
  //    (class 3, 7 and 8 result accounts), which the closing entry then
  //    carries into årets resultat.
  const revaluationResult = await executeCurrencyRevaluation(
    supabase,
    companyId,
    period.period_end,
    fiscalPeriodId,
    userId
  )

  // 2a. Turn the revaluation back on the next year's first day (accounted#58).
  //     It is measured from the original rate, and so are the payments that
  //     clear 1510/2440 next year and the next revaluation: left standing it
  //     reached 3960/7960 a second time. The next period is resolved (reused
  //     or created) only when there is a revaluation to turn back; step 6
  //     then finds it. Before the closing entry, so a refusal (a lock date
  //     over the next year's first day) stops the close while this year is
  //     still open and the revaluation just posted can be stornoed in it.
  let closingEntry: JournalEntry
  try {
    await syncCurrencyRevaluationReversals(
      supabase,
      companyId,
      userId,
      fiscalPeriodId,
      async () =>
        (await findNextPeriod(supabase, companyId, fiscalPeriodId)) ??
        (await createNextPeriod(supabase, companyId, userId, fiscalPeriodId)),
      { linkBasis: posting?.().linkBasis },
    )
    // 3-4a. The closing entry, with the revaluation in the result it moves.
    closingEntry = await postClosingEntry(supabase, companyId, userId, period, posting)
  } catch (err) {
    if (revaluationResult?.entry) {
      await takeRevaluationBack(supabase, companyId, userId, revaluationResult.entry, fiscalPeriodId, posting)
    }
    throw err
  }

  let nextPeriod: FiscalPeriod
  let closedYear: Awaited<ReturnType<typeof generateTrialBalance>>
  let locked = false
  try {
    // 5. Update fiscal period with closing_entry_id
    const { error: updateError } = await supabase
      .from('fiscal_periods')
      .update({ closing_entry_id: closingEntry.id })
      .eq('id', fiscalPeriodId)
      .eq('company_id', companyId)

    if (updateError) {
      throw new Error(`Failed to set closing_entry_id: ${updateError.message}`)
    }

    // 6. Resolve the next period BEFORE locking/closing this one. A pre-existing
    //    next period is common (SIE import, manual creation, prior partial
    //    year-end run); reusing it is fine as long as no IB has been booked
    //    into it. Doing this check after closePeriod would leave the books in
    //    a half-closed state if a concurrent process posted IB into the next
    //    period between validateYearEndReadiness and step 8 (TOCTOU race).
    //
    //    The thrown error is intentionally a stable English string with no
    //    DB-sourced data interpolated: the route layer maps it to a
    //    structured error code, and the next period name (if any) is surfaced
    //    only through the structured details payload after explicit checks.
    const existingNextPeriod = await findNextPeriod(supabase, companyId, fiscalPeriodId)
    if (existingNextPeriod) {
      // The pointer or a posted IB without one, as in readiness.
      if (await findExistingOpeningBalance(supabase, companyId, existingNextPeriod.id)) {
        throw new Error(
          'Next fiscal period already has opening balance entry posted; reverse it before re-running year-end'
        )
      }
      nextPeriod = existingNextPeriod
    } else {
      nextPeriod = await createNextPeriod(supabase, companyId, userId, fiscalPeriodId)
    }

    // 7. Lock the period
    await lockPeriod(supabase, companyId, userId, fiscalPeriodId, { closingEntryPosted: true })
    locked = true

    // 7b. The figures step 9 opens the next year with, read while nothing more
    //     can be posted and the close can still be stopped: a read that fails
    //     after step 8 would leave a closed year without an IB after it.
    closedYear = await generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'include' })

    // 7c. INVARIANT: 4a once more, on the locked year. A verifikat posted or
    //     stornoed between 4a and the lock (another close taking back the
    //     revaluation this closing entry was measured with, say) would be
    //     closed in for good.
    const uncarriedResult = resultNotCarried(closedYear.rows)
    if (uncarriedResult) throw uncarriedResult
  } catch (err) {
    await takeClosingEntryBack(supabase, companyId, userId, {
      closingEntry,
      revaluation: revaluationResult?.entry ?? null,
      fiscalPeriodId,
      locked,
      posting,
    })
    throw err
  }

  // 8. Close the period: irreversible per BFL. Every guard that can fail
  //    on prior state must run before this point.
  await closePeriod(supabase, companyId, userId, fiscalPeriodId)

  // 9. Generate opening balances in next period
  const openingBalanceEntry = await generateOpeningBalances(
    supabase,
    companyId,
    userId,
    fiscalPeriodId,
    nextPeriod.id,
    posting,
    closedYear,
  )

  // 10. Validate IB/UB continuity and persist result.
  // INVARIANT: any account differing by more than ORE_TOLERANCE is a hard
  // failure. Best-effort rollback of both the IB entry and the closing
  // entry so the user sees a clean state and can re-run the wizard.
  //
  // Note on atomicity: createJournalEntry uses an atomic commit_journal_entry
  // RPC per entry, but the closing + IB entries are two separate commits with
  // a period lock/close in between. Once committed, posted entries are
  // immutable by DB trigger: true rollback isn't possible. reverseEntry()
  // posts a compensating storno entry instead. The closed period was also
  // locked & closed, but reverseEntry uses an entry_date that (under the
  // period-lock trigger) may be blocked. We attempt reversal but tolerate
  // failure, surfacing the original continuity error either way.
  const continuity = await validateBalanceContinuity(supabase, companyId, nextPeriod.id)

  await supabase
    .from('fiscal_periods')
    .update({ continuity_verified: continuity.valid })
    .eq('id', nextPeriod.id)
    .eq('company_id', companyId)

  const overTolerance = continuity.discrepancies.filter(
    (d) => Math.abs(d.difference) > ORE_TOLERANCE
  )
  if (overTolerance.length > 0) {
    await safeReverse(supabase, companyId, userId, openingBalanceEntry.id, 'opening balance entry', nextPeriod.id, posting)
    await safeReverse(supabase, companyId, userId, closingEntry.id, 'closing entry', fiscalPeriodId, posting)

    throw new Error(
      `IB/UB-kontinuitet misslyckades: ${overTolerance.length} konto(n) avviker. ` +
        overTolerance
          .map(
            (d) =>
              `${d.account_number}: UB=${d.previous_ub_net}, IB=${d.current_ib_net}, diff=${d.difference}`
          )
          .join('; ')
    )
  }

  // 11. Omföra föregående års resultat: move 2099 "Årets resultat" off onto
  //     2098 in the new period so it starts the year at zero (aktiebolag only).
  //     This is a SEPARATE verifikat by design: folding it into the IB entry
  //     would make the continuity check above fail, since that check reads IB
  //     solely from the opening_balance entry. Non-fatal: the close and IB are
  //     already valid and immutable; a failure here is logged and left for the
  //     retroactive catch-up script (scripts/repair-result-appropriation.ts).
  let resultAppropriationEntry: JournalEntry | null = null
  let resultAppropriationFailed = false
  try {
    resultAppropriationEntry = await generateResultAppropriation(
      supabase,
      companyId,
      userId,
      nextPeriod.id,
      posting,
    )
  } catch (err) {
    resultAppropriationFailed = true
    // alert:true routes this to the observability sink (lib/observability) in
    // addition to the log line: a silent accounting failure must not wait for
    // a manual audit. The sink is a no-op until a provider is configured, so
    // today this reaches the JSON log only. The new period now opens with 2099 still carrying the
    // prior result; resultAppropriationFailed below drives a UI warning and the
    // catch-up script (scripts/repair-result-appropriation.ts) posts the fix.
    log.error('year-end: result appropriation omföring failed (non-fatal)', err as Error, {
      operation: 'year_end.result_appropriation',
      alert: true,
      companyId,
      entityType: 'fiscal_period',
      entityId: nextPeriod.id,
    })
  }

  // Fetch the now-closed period for the event payload. The year is closed
  // by now: a failed read is logged, never answered as a failed close.
  const { data: closedPeriod, error: closedPeriodError } = await supabase
    .from('fiscal_periods')
    .select('*')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  if (closedPeriodError) {
    log.error('year-end: closed period read failed; period.year_closed not emitted', closedPeriodError, {
      companyId,
      entityType: 'fiscal_period',
      entityId: fiscalPeriodId,
    })
  }

  if (closedPeriod) {
    await eventBus.emit({
      type: 'period.year_closed',
      payload: { period: closedPeriod as FiscalPeriod, companyId, userId },
    })
  }

  return {
    closingEntry,
    nextPeriod,
    openingBalanceEntry,
    revaluationEntry: revaluationResult?.entry ?? null,
    resultAppropriationEntry,
    resultAppropriationFailed,
    continuity,
  }
}

/**
 * Steps 3-4a of executeYearEndClosing: the closing entry, posted and checked.
 * It is taken back when the check fails; the caller takes back the revaluation.
 */
async function postClosingEntry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  period: FiscalPeriod,
  posting: (() => YearEndPostingContext) | undefined,
): Promise<JournalEntry> {
  const fiscalPeriodId = period.id

  // 3. Get closing preview (now includes revaluation effects in trial balance).
  //    Without the omföring disclosure: step 11 books it from the real IB, and
  //    here the estimate would only add queries that could fail the close.
  const preview = await previewYearEndClosing(supabase, companyId, userId, fiscalPeriodId, {
    resultAppropriation: false,
  })

  const nothing = nothingToClose(preview)
  if (nothing) throw nothing

  // 3a. INVARIANT: closing entry must balance to the öre before commit.
  // This guards against rounding drift in previewYearEndClosing: the DB
  // balance trigger would catch it too, but we want a clear Swedish error
  // surfaced to the user, not a generic Postgres exception.
  const closingBalance = lineBalance(preview.closingLines)
  if (closingBalance.difference !== 0) {
    throw new Error(
      `Bokslutsverifikationen balanserar inte: debet=${closingBalance.totalDebit}, kredit=${closingBalance.totalCredit}`
    )
  }

  // 4. Create closing entry via the journal engine, through the posting port
  //    (year_end.closing, recorded only while POSTING_EVENTS is on). Two closes
  //    at once both pass the readiness check above; the database posts one
  //    closing verifikat per year (refuse_second_year_closing, migration
  //    20261221150000), and the close that comes second stops here.
  const closingEntry = await postingPort.postJournalEntry({
    supabase,
    companyId,
    userId,
    event: () =>
      yearEndClosingBusinessEvent({
        fiscalPeriodId,
        periodEnd: period.period_end,
        netResult: preview.netResult,
        linkBasis: posting?.().linkBasis,
      }),
    input: {
      fiscal_period_id: fiscalPeriodId,
      entry_date: period.period_end,
      description: `Årsbokslut ${period.name}`,
      source_type: 'year_end',
      // No voucher_series: the engine takes the company's series for
      // year_end (default_voucher_series_per_source_type, the map the
      // systemdokumentation publishes), as every other producer does.
      lines: preview.closingLines,
    },
  }).catch((err: unknown) => {
    if (isSecondClosingRefusal(err)) {
      throw userFacing(
        new Error('Bokslutet kan inte verkställas: årets bokslutsverifikat bokfördes nyss i en annan körning. Ladda om sidan.'),
        'CONFLICT',
      )
    }
    throw err
  })

  // 4a. INVARIANT: after the closing entry, class 3-8 net must be exactly 0
  // (to the öre): 8999 carries the negated result of 3000-8989. If not, we
  // have a logic bug: fail loud rather than
  // proceed into IB generation with a corrupt trial balance.
  // createJournalEntry has no transactional grouping with the next call;
  // the engine commits atomically per-entry via commit_journal_entry RPC,
  // so a failure here means we need to reverse the just-committed entry.
  try {
    const postCloseTB = await generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'include' })
    const uncarried = resultNotCarried(postCloseTB.rows)
    if (uncarried) throw uncarried
  } catch (err) {
    // Best-effort reversal of the closing entry before re-throwing.
    await safeReverse(supabase, companyId, userId, closingEntry.id, 'closing entry', fiscalPeriodId, posting)
    throw err
  }

  return closingEntry
}

/**
 * Why the year cannot be closed on these figures, its closing entry included,
 * or null when it can: a result left on classes 3-8, or an amount outside
 * classes 1-8. Readiness passed, so a verifikat posted while the close ran
 * left the latter.
 */
function resultNotCarried(rows: Awaited<ReturnType<typeof generateTrialBalance>>['rows']): Error | null {
  let resultNet = 0
  for (const row of rows) {
    if (row.account_class >= 3 && row.account_class <= 8) {
      resultNet += row.closing_debit - row.closing_credit
    }
  }
  resultNet = roundOre(resultNet)
  if (Math.abs(resultNet) > ORE_TOLERANCE) {
    return new Error(`Resultatkonton (klass 3-8) går inte jämnt ut efter bokslutet: nettot är ${resultNet} SEK`)
  }
  const uncarried = uncarriedBalanceMessage(rows)
  return uncarried
    ? userFacing(new Error(`Bokslutet kan inte verkställas: ${uncarried}`), 'YEAR_END_CLASS_9_NOT_ZERO')
    : null
}

/**
 * refuse_second_year_closing's refusal (migration 20261221150000): the year
 * has a closing verifikat posted by another close, as createJournalEntry
 * carries it. The engine has cancelled this close's draft; no number drawn.
 */
function isSecondClosingRefusal(err: unknown): boolean {
  return (
    err instanceof BookkeepingDatabaseError &&
    err.pgCode === 'PT409' &&
    err.cause === 'YEAR_END_CLOSING_ALREADY_POSTED'
  )
}

/**
 * Generate opening balance entries in the next period from the closed period's
 * balance sheet accounts (class 1-2).
 *
 * Each account's closing balance becomes its opening balance, split per
 * project (issue #3313, lib/core/bookkeeping/opening-balance-split.ts): one
 * line per object of an accumulating dimension carrying that object's
 * closing balance, plus an untagged remainder. The VAT accounts (26xx) are
 * never split: their IB stays one untagged line. Per-account totals are the
 * trial balance's, exactly as before the split.
 * The entry must be balanced (total debit openings = total credit openings).
 *
 * Posting port (step 2g): the IB goes through lib/posting as one
 * ledger.opening_balance event, recorded only while POSTING_EVENTS is on;
 * the per-account retry links to the event its first attempt recorded.
 * `posting` is what the door saw, as for executeYearEndClosing.
 */
export async function generateOpeningBalances(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  closedPeriodId: string,
  nextPeriodId: string,
  posting?: () => YearEndPostingContext,
  /** The closed period's trial balance, every entry included, when the caller has read it. */
  closedYear?: TrialBalance,
): Promise<JournalEntry> {

  // One IB per year (ÅRL 2:4: IB is the previous year's UB). Refused before
  // anything is read or posted: a second IB verifikat doubles every balance.
  // Throws OpeningBalanceExistsError, or the read's error (fail closed).
  await assertNoOpeningBalance(supabase, companyId, nextPeriodId)

  // Get next period for the entry date
  const { data: nextPeriod, error: nextPeriodError } = await supabase
    .from('fiscal_periods')
    .select('*')
    .eq('id', nextPeriodId)
    .eq('company_id', companyId)
    .maybeSingle()

  // Nothing is posted yet here, and a retry meets assertNoOpeningBalance.
  if (nextPeriodError) throw dbError(nextPeriodError, 'opening balances: next fiscal period')
  if (!nextPeriod) {
    throw new Error('Next fiscal period not found')
  }

  // Get trial balance of closed period (includes the closing entry)
  const { rows } = closedYear ?? (await generateTrialBalance(supabase, companyId, closedPeriodId, { closingEntry: 'include' }))

  // Filter to balance sheet accounts (class 1-2) with non-zero closing balance
  const balanceSheetAccounts = rows.filter(
    (r) => r.account_class >= 1 && r.account_class <= 2
  )

  // Project split. This runs after the period was closed (irreversible), so
  // a failure must not leave the year without an IB: fall back to one line
  // per account, alert, and leave the split to be redone later. Totals are
  // identical either way.
  let objectBalances = new Map<string, ObjectBalanceSplit[]>()
  try {
    objectBalances = await fetchObjectClosingBalances(supabase, companyId, closedPeriodId)
  } catch (err) {
    log.error('year-end: opening balance project split failed, IB booked per account (non-fatal)', err as Error, {
      operation: 'year_end.opening_balance_split',
      alert: true,
      companyId,
      entityType: 'fiscal_period',
      entityId: nextPeriodId,
    })
  }

  const accountTotals = balanceSheetAccounts.map((account) => ({
    account_number: account.account_number,
    account_name: account.account_name,
    net: account.closing_debit - account.closing_credit,
  }))
  const openingLines: CreateJournalEntryLineInput[] = buildOpeningBalanceLines(accountTotals, objectBalances)

  if (openingLines.length === 0) {
    throw new Error('No balance sheet accounts with non-zero closing balance')
  }

  // Verify balance before creating
  const openingBalance = lineBalance(openingLines)
  if (openingBalance.difference !== 0) {
    throw new Error(
      `Ingående balanser balanserar inte: debet=${openingBalance.totalDebit}, kredit=${openingBalance.totalCredit}`
    )
  }

  // Create opening balance entry in next period. The project bags are copied
  // from posted history, so the registry must not refuse them: a project
  // archived during the year can still hold a 1470 balance (replayDimensions,
  // scoped to this generator; see CreateEntryOptions).
  const openingEntryInput = (lines: CreateJournalEntryLineInput[]) => ({
    fiscal_period_id: nextPeriodId,
    entry_date: nextPeriod.period_start,
    description: `Ingående balans ${nextPeriod.name}`,
    source_type: 'opening_balance' as const,
    lines,
  })
  // One event for the IB, whichever attempt posts it: its id is made once.
  let eventId: string | undefined
  const openingEvent = () =>
    openingBalanceBusinessEvent({
      id: (eventId ??= globalThis.crypto.randomUUID()),
      fiscalPeriodId: nextPeriodId,
      periodStart: nextPeriod.period_start,
      linkBasis: posting?.().linkBasis,
    })
  let openingEntry: JournalEntry
  try {
    openingEntry = await postingPort.postJournalEntry({
      supabase,
      companyId,
      userId,
      event: openingEvent,
      input: openingEntryInput(openingLines),
      options: { replayDimensions: true },
    })
  } catch (err) {
    // The period is already closed, so a split that the database refuses
    // (a line insert constraint, e.g. a legacy bag the NOT VALID
    // jel_dimensions_well_formed CHECK never saw, or a commit trigger) must
    // not leave the year without an IB. Retrying per account must never
    // double the IB, so it runs only when nothing can have been posted:
    // - create_entry_lines: the draft never reached commit_journal_entry;
    // - commit_entry with a Postgres error code: the database answered with
    //   a rejection, so the commit transaction rolled back. A commit error
    //   without one (a transport failure, a lost response) may hide a
    //   commit that succeeded, so it fails as before;
    // and only after re-reading that the next period holds no posted IB.
    // Anything else, or an IB that had no split, fails as before.
    const refusedBeforePosting =
      err instanceof BookkeepingDatabaseError &&
      (err.operation === 'create_entry_lines' || (err.operation === 'commit_entry' && Boolean(err.pgCode)))
    const hadSplit = openingLines.some((line) => line.dimensions !== undefined)
    if (!hadSplit || !refusedBeforePosting) throw err
    if (await mayHavePostedOpeningBalance(supabase, companyId, nextPeriodId)) throw err
    log.error('year-end: opening balance with project split refused, IB booked per account (non-fatal)', err as Error, {
      operation: 'year_end.opening_balance_split',
      alert: true,
      companyId,
      entityType: 'fiscal_period',
      entityId: nextPeriodId,
    })
    openingEntry = await postingPort.postJournalEntry({
      supabase,
      companyId,
      userId,
      event: openingEvent,
      input: openingEntryInput(buildOpeningBalanceLines(accountTotals, new Map())),
    })
  }

  // Mark next period with opening balance entry
  const updateError = await linkOpeningBalance(supabase, companyId, nextPeriodId, openingEntry.id)

  if (updateError) {
    throw new Error(`Failed to set opening_balance_entry_id: ${updateError.message}`)
  }

  return openingEntry
}

/**
 * True unless a read confirms the period holds no posted opening balance
 * entry. Guards the per-account IB retry: a second posted IB would double
 * every balance and count as period activity. A failed read is treated as
 * "may have posted", so the retry is skipped and the original error stands.
 */
async function mayHavePostedOpeningBalance(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('source_type', 'opening_balance')
    .eq('status', 'posted')
    .limit(1)
  if (error) return true
  return Array.isArray(data) && data.length > 0
}

/**
 * Open foreign-currency items as they stood on balansdagen, split by whether
 * the ÅRL 4 kap. 13 § valuation can reach them at all. The two states have
 * different remedies, so they are counted apart rather than summed.
 */
interface OpenFxAtBalansdagen {
  /** Carries a usable exchange_rate: revaluable to the balansdagen rate. */
  revaluable: number
  /**
   * No exchange_rate on file, so there is no original SEK value to revalue
   * from. Counted rather than dropped, the same contract `unconverted_fx_count`
   * carries on the reskontra reports (lib/reports/supplier-ledger.ts): an
   * excluded row has to show up as a number somewhere.
   */
  unconverted: number
}

/** The subset of an invoice row this check reads. */
interface FxLedgerRow {
  id: string
  status: string | null
  currency: string | null
  exchange_rate: number | string | null
  total: number | string | null
  paid_amount: number | string | null
  remaining_amount: number | string | null
  paid_at: string | null
}

/** A stored rate is usable only when present and strictly positive. */
function hasUsableFxRate(rate: number | string | null | undefined): boolean {
  return rate != null && Number(rate) > 0
}

/**
 * Count the foreign-currency receivables and payables that were still open on
 * balansdagen.
 *
 * Measured AS OF balansdagen, not as of now. ÅRL 4 kap. 13 § values monetary
 * items at the balance-sheet date, so an invoice settled in March of the
 * following year was still an open FX item on 31 December and still had to be
 * valued there; the live `status` column only says what is open today. For a
 * historical balansdagen the population is therefore widened to invoices dated
 * on or before it (including ones settled since) and the outstanding amount is
 * recomputed from the payment history, the same reconstruction the reskontra
 * reports use (lib/reports/ar-ledger.ts, lib/reports/supplier-ledger.ts). For
 * today or a future balansdagen the stored open-invoice state IS the as-of
 * state, so no reconstruction is attempted.
 *
 * Limits, inherited from `outstandingAsOf` and identical to what the reskontra
 * reports already accept: an invoice with no payment rows and no `paid_at`
 * cannot be dated, so its live outstanding is assumed to have stood at
 * balansdagen; and an invoice cancelled or credited since is treated as never
 * having been open, because neither event carries a reliable date. The status
 * population, date scoping and outstanding reconstruction are kept identical
 * to what the revaluation engine acts on (`getOpenForeignCurrencyReceivables`
 * / `...Payables` with the same as-of date).
 *
 * Deliberately NOT gated by `fxExposureScope`, unlike the revaluation itself.
 * An unbooked FX row is exactly the case worth warning about: it is not on
 * 1510/2440 yet, so the revaluation skips it, but POST /api/invoices/[id]/book
 * still books it at its own invoice_date, i.e. into the year about to close.
 * Once step 7/8 lock and close the period that remedy is gone for good, so
 * suppressing the warning here would convert a recoverable state into a
 * permanent misstatement.
 */
async function countOpenFxItemsAtBalansdagen(
  supabase: SupabaseClient,
  companyId: string,
  balansdagen: string
): Promise<OpenFxAtBalansdagen> {
  const isHistorical = balansdagen < todayIsoStockholm()
  const columns =
    'id, status, currency, exchange_rate, total, paid_amount, remaining_amount, paid_at'

  const receivables = await fetchAllRows<FxLedgerRow>(
    ({ from, to }) => {
      const base = supabase
        .from('invoices')
        .select(columns)
        .eq('company_id', companyId)
        // Proformas, delivery notes and quotes are never receivables (kept in
        // lockstep with getOpenForeignCurrencyReceivables).
        .eq('document_type', 'invoice')
        .neq('currency', 'SEK')
      // 'partially_paid' is a live status for customer invoices (payment-sync
      // sets it on partial settlements); the unpaid remainder was open on
      // balansdagen just like a 'sent' invoice. Kept in lockstep with
      // getOpenForeignCurrencyReceivables so this warning never points at
      // rows the revaluation engine cannot see.
      const scoped = isHistorical
        ? base
            .in('status', [...OWED_INVOICE_STATUSES, 'paid'])
            .lte('invoice_date', balansdagen)
        : base.in('status', OWED_INVOICE_STATUSES)
      // Stable total order for correct paging (see fetch-all.ts).
      return scoped.order('id', { ascending: true }).range(from, to)
    },
    { dedupeBy: (r) => r.id }
  )

  const payables = await fetchAllRows<FxLedgerRow>(
    ({ from, to }) => {
      const base = supabase
        .from('supplier_invoices')
        .select(columns)
        .eq('company_id', companyId)
        .neq('currency', 'SEK')
      const scoped = isHistorical
        ? base
            .in('status', ['registered', 'approved', 'overdue', 'partially_paid', 'paid'])
            .lte('invoice_date', balansdagen)
        : base.in('status', ['registered', 'approved', 'overdue', 'partially_paid'])
      return scoped.order('id', { ascending: true }).range(from, to)
    },
    { dedupeBy: (r) => r.id }
  )

  // Payment history is only needed to walk a since-settled invoice back to what
  // it owed on balansdagen, and only when there is something to walk back.
  const receivablePayments =
    isHistorical && receivables.length > 0
      ? await fetchPaymentsAsOf(supabase, 'invoice_payments', 'invoice_id', companyId, balansdagen)
      : null
  const payablePayments =
    isHistorical && payables.length > 0
      ? await fetchPaymentsAsOf(
          supabase,
          'supplier_invoice_payments',
          'supplier_invoice_id',
          companyId,
          balansdagen
        )
      : null

  const counts: OpenFxAtBalansdagen = { revaluable: 0, unconverted: 0 }

  function tally(
    rows: FxLedgerRow[],
    payments: PaymentsAsOf | null,
    liveOutstanding: (row: FxLedgerRow) => number
  ): void {
    for (const row of rows) {
      const total = Number(row.total) || 0
      const live = liveOutstanding(row)
      const outstanding = payments
        ? outstandingAsOf(row, total, live, payments, balansdagen)
        : live
      // Settled on or before balansdagen: nothing was open to value.
      if (outstanding <= 0) continue
      if (hasUsableFxRate(row.exchange_rate)) counts.revaluable += 1
      else counts.unconverted += 1
    }
  }

  // Each side uses its own reskontra's definition of outstanding so these
  // counts reconcile with what the user sees there: kundreskontran derives it
  // from paid_amount, leverantörsreskontran reads the maintained
  // remaining_amount.
  tally(receivables, receivablePayments, (r) =>
    roundOre((Number(r.total) || 0) - (Number(r.paid_amount) || 0))
  )
  tally(payables, payablePayments, (r) => Number(r.remaining_amount) || 0)

  return counts
}

/**
 * Best-effort reversal used by executeYearEndClosing's rollback paths.
 *
 * Posted journal entries are immutable per DB trigger: we can't truly
 * roll them back, only post a compensating storno via reverseEntry().
 * Closed/locked periods may also block the reversal date. We swallow
 * failures here so the caller can re-throw the original invariant error
 * with maximum diagnostic value; the orphaned entries (if any) become
 * a manual cleanup task documented in the surfaced Swedish error.
 *
 * Through the posting port: while POSTING_EVENTS is on, the storno records
 * ledger.storno of the year it belongs to (system_derived: nobody chose it).
 * Answers whether the entry is stornoed, by this storno or one before it.
 */
async function safeReverse(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  entryId: string,
  label: string,
  fiscalPeriodId: string,
  posting: (() => YearEndPostingContext) | undefined,
): Promise<boolean> {
  try {
    await postingPort.reverseJournalEntry({
      supabase,
      companyId,
      userId,
      entryId,
      event: () =>
        yearEndStornoBusinessEvent({
          fiscalPeriodId,
          occurredOn: todayIsoStockholm(),
          linkBasis: systemDerivedLinkBasis(posting?.()),
        }),
      role: 'reversal',
    })
    return true
  } catch (err) {
    if (await stornoedAlready(supabase, companyId, entryId, err)) return true
    log.error(`year-end rollback: could not reverse ${label}`, err as Error, {
      operation: 'year_end.rollback',
      companyId,
      entityType: 'journal_entry',
      entityId: entryId,
    })
    return false
  }
}

/**
 * Whether the refusal of a storno means that the entry is stornoed: by hand,
 * or by a storno whose answer was lost. "Already reversed" is also what a
 * storno answers when marking its original matched no row
 * (stornoCompareAndSetRefusal), so the posted storno is read, not assumed.
 */
async function stornoedAlready(supabase: SupabaseClient, companyId: string, entryId: string, err: unknown): Promise<boolean> {
  if (err instanceof CannotReverseNonPostedError) return err.currentStatus === 'reversed'
  if (!(err instanceof EntryAlreadyReversedError)) return false
  return standingStornoOf(supabase, companyId, entryId).then(
    (storno) => storno !== null,
    () => false,
  )
}

/**
 * Take back the revaluation of a close that stopped before its closing entry
 * stood, and then its återföring in the next year: step 2 refuses a year that
 * has a revaluation posted, so left standing it would stop the same close
 * from running again.
 *
 * Left standing while the year has a closing entry posted after it: one whose
 * storno failed, or another close's. That entry moved the result with the
 * revaluation in it, so a storno of the revaluation alone would leave the
 * result accounts off zero. A closing entry posted before the revaluation
 * cannot hold it and does not count.
 *
 * Best effort, as safeReverse: the caller throws the error that stopped the
 * close. An återföring whose storno fails is stornoed by the next close
 * (syncCurrencyRevaluationReversals).
 */
async function takeRevaluationBack(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  revaluation: JournalEntry,
  fiscalPeriodId: string,
  posting: (() => YearEndPostingContext) | undefined,
): Promise<void> {
  const [closing, reversals] = await Promise.all([
    postedClosingEntries(supabase, companyId, fiscalPeriodId)
      .gte('committed_at', revaluation.committed_at ?? '-infinity')
      .limit(1),
    supabase
      .from('journal_entries')
      .select('id, fiscal_period_id')
      .eq('company_id', companyId)
      .eq('source_type', 'currency_revaluation')
      .eq('source_id', revaluation.id)
      .eq('status', 'posted'),
  ])
  const error = closing.error ?? reversals.error
  if (error || !closing.data || closing.data.length > 0) {
    log.error('year-end rollback: the currency revaluation is left standing', error, {
      operation: 'year_end.rollback',
      companyId,
      entityType: 'journal_entry',
      entityId: revaluation.id,
      closingEntryId: closing.data?.[0]?.id ?? null,
    })
    return
  }
  if (!(await safeReverse(supabase, companyId, userId, revaluation.id, 'currency revaluation', fiscalPeriodId, posting))) return
  for (const reversal of reversals.data ?? []) {
    await safeReverse(supabase, companyId, userId, reversal.id, 'återföring of the currency revaluation', reversal.fiscal_period_id, posting)
  }
}

/**
 * Take back a close that stopped after its closing entry was checked and
 * before the year was closed: unlock the year when this close locked it,
 * storno the closing entry, detach it from the year (allowed once it is
 * stornoed, enforce_opening_balance_immutability) and take back the close's
 * own revaluation. Left linked, the closing entry would refuse every new
 * close of the year. Best effort, as safeReverse: the caller throws the error
 * that stopped the close, and a year left part way is still not closed.
 */
async function takeClosingEntryBack(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  { closingEntry, revaluation, fiscalPeriodId, locked, posting }: {
    closingEntry: JournalEntry
    revaluation: JournalEntry | null
    fiscalPeriodId: string
    /** Whether this close locked the year; a lock somebody else set stays. */
    locked: boolean
    posting: (() => YearEndPostingContext) | undefined
  },
): Promise<void> {
  const context = { operation: 'year_end.rollback', companyId, entityType: 'fiscal_period', entityId: fiscalPeriodId }
  if (locked) {
    try {
      await unlockPeriod(supabase, companyId, userId, fiscalPeriodId)
    } catch (err) {
      // The answer may be all that was lost. A year still locked refuses the storno.
      log.error('year-end rollback: could not unlock the year', err as Error, context)
    }
  }
  if (!(await safeReverse(supabase, companyId, userId, closingEntry.id, 'closing entry', fiscalPeriodId, posting))) return
  const { error } = await supabase
    .from('fiscal_periods')
    .update({ closing_entry_id: null })
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .eq('closing_entry_id', closingEntry.id)
  if (error) log.error('year-end rollback: could not detach the closing entry', error, context)
  if (revaluation) await takeRevaluationBack(supabase, companyId, userId, revaluation, fiscalPeriodId, posting)
}
