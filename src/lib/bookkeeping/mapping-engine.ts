import type { SupabaseClient } from '@supabase/supabase-js'
import {
  generateInputVatLine,
  generateReverseChargePurchaseLines,
  DEFAULT_REVERSE_CHARGE_KIND,
} from './vat-entries'
import { chartVatTreatmentsLoader, type ChartVatTreatmentsLoader } from './chart-vat-treatments'
import { reconcileRcBasisWithChart } from './rc-basis-reconcile'
import { resolveSekAmount as resolveSekAmountLenient, resolveSekAmountOrNull } from './currency-utils'
import { findMatchingTemplates, buildMappingResultFromTemplate } from './booking-templates'
import {
  findCounterpartyTemplate,
  buildMappingResultFromCounterpartyTemplate,
  counterpartyRulesByName,
  mappingPatternNamesCounterparty,
  mappingPatternText,
  namesCounterparty,
  normalizeCounterpartyName,
  readSwitchedOffRulesByName,
  type SwitchedOffCounterpartyRule,
} from './counterparty-templates'
import { coerceDimensionsBag, dimensionsBagKey } from './dimension-resolver'
import { detectOwnAccountTransfer } from './own-account-detector'
import { bankSideOf, pairLearnedOnMoneyIn, settleBankLeg } from './bank-leg'
import { loadCardLedgers, needsCardLedgers } from '@/lib/cash-accounts/load-card-ledgers'
import type {
  MappingRule,
  MappingResult,
  Transaction,
  EntityType,
  VatJournalLine,
} from '@/types'
import { createLogger } from '@/lib/logger'
import { ownerSettlementAccount } from '@/lib/company/entity-type'
import { vatTreatmentForRegistration, type VatRegistration } from './vat-registration'
import { resolveSkattekontoAccount, templateTouchesSkattekonto } from '@/lib/skatteverket/skattekonto-account'
import { readSkattekontoInBooksOrDefault } from '@/lib/company/skattekonto-in-books'
import { isBookingPrecedentEnabled } from '@/lib/env/booking-precedent-switch'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { chunk } from '@/lib/utils'

const log = createLogger('mapping-engine')

// Half of prisbasbelopp per year (used for capitalization threshold)
const PRISBASBELOPP_HALVES: Record<number, number> = {
  2024: 28650,  // PBB 57,300
  2025: 29400,  // PBB 58,800
  2026: 29600,  // PBB 59,200
  2027: 29800,  // PBB 59,600 (regeringen.se, 2026-09-24)
}
const LATEST_KNOWN_YEAR = 2027

/**
 * The years with a known threshold. A year missing here silently uses
 * LATEST_KNOWN_YEAR, so lib/salary/__tests__/rates-calendar.test.ts fails CI
 * once next year is due (PAYROLL_RATES_DUE) and still absent.
 */
export const CAPITALIZATION_THRESHOLD_YEARS: ReadonlySet<number> = new Set(
  Object.keys(PRISBASBELOPP_HALVES).map(Number),
)

export function getCapitalizationThreshold(year: number): number {
  const threshold = PRISBASBELOPP_HALVES[year]
  if (threshold) return threshold
  log.warn(`No prisbasbelopp for ${year}, using ${LATEST_KNOWN_YEAR} value`)
  return PRISBASBELOPP_HALVES[LATEST_KNOWN_YEAR]
}

/**
 * The SEK value of a transaction, or null when it cannot be established.
 *
 * The strict ladder, not `resolveSekAmount()`: that helper falls back to the
 * raw foreign amount for legacy rows, which is tolerable for a line amount (the
 * entry still balances against itself) but never for a comparison against a SEK
 * limit. Both the halva-prisbasbeloppet threshold and a rule's
 * amount_min/amount_max band are SEK figures; feeding them an unconverted
 * foreign number silently picks the wrong branch. When no rate is known we
 * return null so the caller declines instead of guessing.
 */
function transactionSek(transaction: Transaction): number | null {
  return resolveSekAmountOrNull(transaction.amount, transaction.amount_sek, transaction.currency, transaction.exchange_rate)
}

/** The `source` of the row saveUserMappingRule's plain path writes ("Learned: <merchant>"). */
export const AUTO_LEARNED_MAPPING_SOURCE = 'auto'

/**
 * A company's auto-learned mapping row: written by the plain path of
 * saveUserMappingRule on a booking, never by a person. A system default
 * (company_id null) is never one, whatever its source says; a row a person
 * described (source 'user_description') is not one either.
 */
export function isAutoLearnedMappingRule(rule: { company_id?: string | null; source?: string | null }): boolean {
  return rule.company_id != null && rule.source === AUTO_LEARNED_MAPPING_SOURCE
}

/**
 * Whether the company's auto-learned mapping rows are written and read. They
 * are, except for a company in BOOKING_PRECEDENT_COMPANY_IDS
 * (lib/env/booking-precedent-switch.ts): there no booking writes one and no
 * reader takes one, while the rows already stored stay as they are.
 */
export function readsAutoLearnedMappingRules(companyId: string): boolean {
  return !isBookingPrecedentEnabled(companyId)
}

/**
 * The mapping rules a reader takes for the company: every row it was handed,
 * or those without the company's auto-learned rows where they are not read
 * (readsAutoLearnedMappingRules). Every reader of mapping_rules passes here:
 * the proposals (lib/transactions/propose.ts), evaluateMappingRules below and
 * the MCP suggestion tool. Each then reads them beside the company's
 * switched-off counterparty rules (mappingRulesBesideSwitchedOff).
 */
export function mappingRulesRead<T extends Pick<MappingRule, 'company_id' | 'source'>>(
  companyId: string,
  rules: readonly T[],
): T[] {
  return readsAutoLearnedMappingRules(companyId) ? [...rules] : rules.filter((rule) => !isAutoLearnedMappingRule(rule))
}

/** The fields of a mapping row mappingRulesBesideSwitchedOff reads. */
type LearnedRowFields = {
  company_id?: string | null
  source?: string | null
  merchant_pattern: string | null
  debit_account?: string | null
  credit_account?: string | null
}

/**
 * The mapping rules read beside the company's switched-off counterparty
 * rules (readSwitchedOffRulesByName): those handed in, less each auto-learned
 * row of a rule the company switched off. The booking that learns a
 * counterparty rule writes the auto-learned row from the same merchant text,
 * and the Regler page shows only the counterparty rule, so a pause there
 * silences the row too: a paused rule matches nothing, and resuming it brings
 * the row back.
 *
 * The row is that rule's when both hold: its merchant text, or that text's
 * counterparty key, is the rule's key or an alias; and it books the same way
 * round (money in or money out, pairLearnedOnMoneyIn), since a rule holds one
 * direction. A row a person described and a system default are rules of
 * their own and stand.
 */
export function mappingRulesBesideSwitchedOff<T extends LearnedRowFields>(
  rules: T[],
  switchedOff: ReadonlyMap<string, readonly SwitchedOffCounterpartyRule[]>,
): T[] {
  if (switchedOff.size === 0) return rules
  return rules.filter((rule) => !(isAutoLearnedMappingRule(rule) && learnedWithSwitchedOffRule(rule, switchedOff)))
}

function learnedWithSwitchedOffRule(
  rule: LearnedRowFields,
  switchedOff: ReadonlyMap<string, readonly SwitchedOffCounterpartyRule[]>,
): boolean {
  if (!rule.merchant_pattern) return false
  const merchant = mappingPatternText(rule.merchant_pattern)
  const moneyIn = pairLearnedOnMoneyIn(rule)
  return [merchant.trim().toLowerCase(), normalizeCounterpartyName(merchant)].some((name) =>
    (switchedOff.get(name) ?? []).some((off) => pairLearnedOnMoneyIn(off) === moneyIn),
  )
}

/** Ids in one delete: they travel in the request's address. */
const LEARNED_ROW_DELETE_CHUNK = 100

/**
 * Delete the auto-learned rows of one counterparty rule: the rows a pause of
 * it silences (mappingRulesBesideSwitchedOff). For a rule about to be deleted
 * for good: without it nothing silences them, no page shows them, and they
 * would propose the deleted rule's accounts with one click. Also where the
 * company's auto-learned rows are not read, so none is left to come back.
 * Throws when a read or a delete fails.
 */
export async function deleteAutoLearnedRowsOfRule(
  supabase: SupabaseClient,
  companyId: string,
  rule: Parameters<typeof counterpartyRulesByName>[0][number],
): Promise<void> {
  const rows = await fetchAllRows<LearnedRowFields & { id: string }>(({ from, to }) =>
    supabase
      .from('mapping_rules')
      .select('id, company_id, source, merchant_pattern, debit_account, credit_account')
      .eq('company_id', companyId)
      .eq('source', AUTO_LEARNED_MAPPING_SOURCE)
      .order('id')
      .range(from, to),
  )
  const byName = counterpartyRulesByName([rule])
  const ids = rows.filter((row) => isAutoLearnedMappingRule(row) && learnedWithSwitchedOffRule(row, byName)).map((row) => row.id)
  for (const batch of chunk(ids, LEARNED_ROW_DELETE_CHUNK)) {
    const { error } = await supabase.from('mapping_rules').delete().eq('company_id', companyId).in('id', batch)
    if (error) throw error
  }
}

/**
 * Evaluate all mapping rules against a transaction and return the best match
 *
 * Evaluation order (by priority):
 * 1. User override rules (priority 1-49)
 * 2. MCC code rules (priority 50-69)
 * 3. Merchant name pattern rules (priority 70-89)
 * 4. Amount threshold rules (priority 90-99)
 * 5. Counterparty templates (learned from history, fuzzy matching)
 * 6. Static booking templates (keyword/MCC matching)
 * 7. Default fallback (uncategorized)
 *
 * Steps 1-4 read the rows mappingRulesRead keeps: for a company whose
 * auto-learned rows are not read, the rows a person described and the system
 * defaults.
 *
 * A matched rule (1-4) still takes the learned dimensions of the counterparty
 * template the transaction matches, when that template books the same
 * business account (withLearnedDimensions).
 *
 * A reverse-charge result is settled on its cost account with the company's
 * chart before it is returned (reconcileRcBasisWithChart), so a caller books
 * it as it is. A caller that evaluates many transactions passes one
 * `loadChart` for all of them, so the chart is read once; omitted, it is read
 * only when a reverse-charge set needs it.
 */
export async function evaluateMappingRules(
  supabase: SupabaseClient,
  companyId: string,
  transaction: Transaction,
  entityType: EntityType,
  settlementAccount?: string,
  /** company_settings.vat_registered as the caller loaded it (lib/bookkeeping/vat-registration.ts). */
  vatRegistered?: VatRegistration,
  loadChart: ChartVatTreatmentsLoader = chartVatTreatmentsLoader(supabase, companyId),
): Promise<MappingResult> {
  return reconcileRcBasisWithChart(
    await evaluateMappingRulesUnsettled(supabase, companyId, transaction, entityType, settlementAccount, vatRegistered),
    loadChart,
  )
}

async function evaluateMappingRulesUnsettled(
  supabase: SupabaseClient,
  companyId: string,
  transaction: Transaction,
  entityType: EntityType,
  settlementAccount?: string,
  vatRegistered?: VatRegistration
): Promise<MappingResult> {
  const bankAccount = settlementAccount || '1930'
  // A proposal whose bank leg is one of the company's card ledgers (a rule or
  // template that still carries the 2890 it was booked on) settles on this
  // row's ledger like a stale 19xx leg. The card ledgers are read only then.
  const settle = async (result: MappingResult): Promise<MappingResult> =>
    applySettlementAccount(
      result,
      bankAccount,
      transaction.amount,
      needsCardLedgers(result, transaction.amount, bankAccount) ? await loadCardLedgers(supabase, companyId) : [],
    )

  // Pre-step: detect intra-company transfers. When the counterparty IBAN
  // matches another cash_accounts row for the same company, book both legs
  // as a transfer between the two ledger accounts instead of running the
  // priority rules (which would mis-categorize the outflow as an expense).
  try {
    const transfer = await detectOwnAccountTransfer(supabase, companyId, transaction)
    // A "transfer" whose counter leg is the settlement account itself is not a
    // transfer (debit == credit on one ledger): it happens when the bank stamps
    // the account's own IBAN as counterparty (interest, fees) and a sibling
    // cash_accounts row still carries that IBAN (issue #1643). Fall through to
    // normal categorization instead of proposing a cash ledger as the counter.
    if (transfer && transfer.counterLedgerAccount !== bankAccount) {
      const isFx =
        (transaction.currency || '').toUpperCase() !==
        (transfer.counterCurrency || '').toUpperCase()
      return buildOwnAccountTransferResult(
        transaction,
        bankAccount,
        transfer.counterLedgerAccount,
        isFx,
      )
    }
  } catch (err) {
    // Non-fatal: falling through to normal categorization is correct when
    // the detector fails. We log so an unexpected upstream error is visible.
    log.warn('own-account transfer detection failed', {
      companyId,
      transactionId: transaction.id,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // Fetch all active rules (user-specific + system defaults), ordered by priority
  const { data: storedRules, error } = await supabase
    .from('mapping_rules')
    .select('*')
    .eq('is_active', true)
    .or(`company_id.eq.${companyId},company_id.is.null`)
    .order('priority', { ascending: true })
  // Without the company's auto-learned rows where they are not read.
  const readRules = storedRules ? mappingRulesRead(companyId, storedRules as MappingRule[]) : storedRules
  // Beside the switched-off counterparty rules, read only when an
  // auto-learned row is the first to match (mappingRulesBesideSwitchedOff).
  // A failed read leaves the rules as read.
  const firstMatch = readRules?.find((rule) => matchesRule(rule, transaction))
  const rules =
    readRules && firstMatch && isAutoLearnedMappingRule(firstMatch)
      ? mappingRulesBesideSwitchedOff(
          readRules,
          await readSwitchedOffRulesByName(supabase, companyId).catch((err: unknown) => {
            log.warn('switched-off counterparty rules read failed; learned rows are read as stored', {
              companyId,
              transactionId: transaction.id,
              error: err instanceof Error ? err.message : String(err),
            })
            return new Map<string, SwitchedOffCounterpartyRule[]>()
          }),
        )
      : readRules

  if (error || !rules || rules.length === 0) {
    // Try counterparty templates before static template fallback
    const counterpartyResult = await evaluateCounterpartyTemplates(
      supabase, companyId, transaction, entityType, vatRegistered,
    )
    if (counterpartyResult) return settle(counterpartyResult)

    const templateResult = await evaluateTemplateRules(supabase, companyId, transaction, entityType, vatRegistered)
    if (templateResult) return settle(templateResult)
    return getDefaultResult(transaction, bankAccount)
  }

  // Evaluate each rule in priority order
  for (const rule of rules) {
    if (matchesRule(rule, transaction)) {
      const ruleResult = buildResult(rule, transaction, entityType, vatRegistered)
      return settle(await withLearnedDimensions(supabase, companyId, transaction, entityType, ruleResult, vatRegistered))
    }
  }

  // Try counterparty templates before static template fallback
  const counterpartyResult = await evaluateCounterpartyTemplates(
    supabase, companyId, transaction, entityType, vatRegistered,
  )
  if (counterpartyResult) return settle(counterpartyResult)

  // Try template-based matching before default fallback
  const templateResult = await evaluateTemplateRules(supabase, companyId, transaction, entityType, vatRegistered)
  if (templateResult) return settle(templateResult)

  return getDefaultResult(transaction, bankAccount)
}

/**
 * Evaluate booking templates as a fallback when no DB mapping rule matches.
 * Returns the best template match if confidence >= 0.3, otherwise null.
 */
async function evaluateTemplateRules(
  supabase: SupabaseClient,
  companyId: string,
  transaction: Transaction,
  entityType: EntityType,
  vatRegistered?: VatRegistration
): Promise<MappingResult | null> {
  const matches = findMatchingTemplates(transaction, entityType)
  if (matches.length === 0 || matches[0].confidence < 0.3) return null

  const best = matches[0]
  // "Insättning skattekonto" names 1630: it books the company's skattekonto
  // account (2012 for an enskild firma that runs it there, PH 175).
  const t = best.template
  let skattekontoAccount: Awaited<ReturnType<typeof resolveSkattekontoAccount>> | undefined
  if (templateTouchesSkattekonto([t.debit_account, t.credit_account, t.debit_account_ab, t.credit_account_ab])) {
    // A company that keeps its skattekonto outside the books books a payment
    // to Skatteverket against moms or the owner's own tax, and only the
    // person booking knows which: no suggestion, as for an unreadable account.
    if (!(await readSkattekontoInBooksOrDefault(supabase, companyId))) return null
    try {
      skattekontoAccount = await resolveSkattekontoAccount(supabase, companyId)
    } catch {
      // No suggestion beats one on the wrong account.
      return null
    }
  }
  const result = buildMappingResultFromTemplate(
    best.template,
    transaction,
    entityType,
    vatRegistered,
    skattekontoAccount,
  )
  // Override the confidence with the auto-match confidence (not 1.0)
  result.confidence = best.confidence
  return result
}

/**
 * Evaluate counterparty templates as a fallback when no DB mapping rule matches.
 * Source-aware threshold: auto_learned needs 0.6 (require more evidence),
 * user_approved/sie_import use 0.4 (human has validated the pattern).
 */
async function evaluateCounterpartyTemplates(
  supabase: SupabaseClient,
  companyId: string,
  transaction: Transaction,
  entityType: EntityType,
  vatRegistered?: VatRegistration
): Promise<MappingResult | null> {
  try {
    const match = await findCounterpartyTemplate(supabase, companyId, transaction)
    if (!match) return null

    const threshold = match.template.source === 'auto_learned' ? 0.6 : 0.4
    if (match.confidence < threshold) return null

    return buildMappingResultFromCounterpartyTemplate(
      match,
      transaction,
      entityType,
      vatRegistered
    )
  } catch {
    // Non-critical: fall through to next fallback
    return null
  }
}

/**
 * A matched mapping rule decides the accounts, but it carries no dimensions.
 * Every business categorize also writes a 'Learned: <merchant>' rule, so for
 * a known merchant the rule always wins and the counterparty template, where
 * the company's kostnadsställe/projekt habit is learned, was never read. When
 * that template (same match and confidence bar as when it proposes on its
 * own, same direction) books the rule's business account, its learned bag
 * rides along on the rule's business line. A multi-line pattern lends the bag
 * of its business line on that account, and only when that bag is unambiguous.
 */
async function withLearnedDimensions(
  supabase: SupabaseClient,
  companyId: string,
  transaction: Transaction,
  entityType: EntityType,
  result: MappingResult,
  vatRegistered?: VatRegistration,
): Promise<MappingResult> {
  if (result.default_private || result.dimensions) return result
  const learned = await evaluateCounterpartyTemplates(supabase, companyId, transaction, entityType, vatRegistered)
  if (!learned || learned.direction_mismatch) return result

  const isExpense = transaction.amount < 0
  const businessAccount = isExpense ? result.debit_account : result.credit_account
  let bag: Record<string, string> | undefined
  if (learned.all_lines_complete) {
    const onAccount = learned.vat_lines.filter((l) => l.business_line && l.account_number === businessAccount)
    const keys = new Set(onAccount.map((l) => dimensionsBagKey(coerceDimensionsBag(l.dimensions))))
    bag = keys.size === 1 ? coerceDimensionsBag(onAccount[0]?.dimensions) : undefined
  } else if ((isExpense ? learned.debit_account : learned.credit_account) === businessAccount) {
    bag = coerceDimensionsBag(learned.dimensions)
  }
  return bag ? { ...result, dimensions: bag } : result
}

/**
 * Check if a transaction matches a mapping rule
 */
function matchesRule(rule: MappingRule, transaction: Transaction): boolean {
  // MCC code matching
  if (rule.mcc_codes && rule.mcc_codes.length > 0) {
    if (!transaction.mcc_code || !rule.mcc_codes.includes(transaction.mcc_code)) {
      return false
    }
  }

  // Merchant name pattern matching (case-insensitive). The description leg
  // also tests original_description: since the ingest boundary started
  // stripping the trailing channel phrase off the working title
  // (classifyTransactionMethod), a rule written against the bank's full text
  // ("Telia Överföring via internet") only matches the immutable original.
  // A rule on a text that names no one ("INSÄTTNING"), stored before
  // saveUserMappingRule refused to learn one, matches nothing.
  if (rule.merchant_pattern) {
    if (!mappingPatternNamesCounterparty(rule.merchant_pattern)) return false
    const merchantName = transaction.merchant_name || transaction.description || ''
    const originalName = transaction.original_description || ''
    try {
      const regex = new RegExp(rule.merchant_pattern, 'i')
      if (!regex.test(merchantName) && !(originalName && regex.test(originalName))) {
        return false
      }
    } catch {
      // Invalid regex, try simple includes
      const needle = rule.merchant_pattern.toLowerCase()
      if (
        !merchantName.toLowerCase().includes(needle) &&
        !originalName.toLowerCase().includes(needle)
      ) {
        return false
      }
    }
  }

  // Description pattern matching: the working title OR the full bank original
  // (see the merchant_pattern note above).
  if (rule.description_pattern) {
    const originalDescription = transaction.original_description || ''
    try {
      const regex = new RegExp(rule.description_pattern, 'i')
      if (
        !regex.test(transaction.description) &&
        !(originalDescription && regex.test(originalDescription))
      ) {
        return false
      }
    } catch {
      const needle = rule.description_pattern.toLowerCase()
      if (
        !transaction.description.toLowerCase().includes(needle) &&
        !originalDescription.toLowerCase().includes(needle)
      ) {
        return false
      }
    }
  }

  // Amount threshold matching.
  //
  // `mapping_rules` has no currency column, so an amount_min/amount_max band
  // can only mean SEK: the ledger currency. Compare it against the SEK value
  // of the transaction, never the raw foreign amount (a 3000 EUR row would
  // otherwise slip through a "max 5000" band that was written to mean kronor).
  // When a non-SEK row carries neither amount_sek nor an exchange_rate the
  // band is not evaluable, so the rule does not apply: skipping is the honest
  // outcome, matching on an unconverted number is not.
  if (rule.amount_min != null || rule.amount_max != null) {
    const sekAmount = transactionSek(transaction)
    if (sekAmount === null) {
      log.warn('mapping rule with a SEK amount band skipped: transaction has no SEK value', {
        transactionId: transaction.id,
        currency: transaction.currency,
        ruleId: rule.id,
        ruleName: rule.rule_name,
        amountMin: rule.amount_min,
        amountMax: rule.amount_max,
      })
      return false
    }

    const absAmount = Math.abs(sekAmount)
    if (rule.amount_min != null && absAmount < rule.amount_min) {
      return false
    }
    if (rule.amount_max != null && absAmount > rule.amount_max) {
      return false
    }
  }

  return true
}

/**
 * Build a MappingResult from a matched rule
 */
function buildResult(
  rule: MappingRule,
  transaction: Transaction,
  entityType: EntityType,
  vatRegistered?: VatRegistration
): MappingResult {
  // VAT figures land on journal entry lines, which are always SEK, so they
  // are derived from the SEK value of the transaction. The lenient resolver
  // differs from the strict one only on a foreign row with no SEK value, and
  // buildTransactionEntryLines refuses to book exactly that row
  // (TX_MISSING_SEK_VALUE), so its fallback figure never reaches the ledger:
  // it only keeps a suggestion renderable. Mirrors buildMappingResultFromCategory.
  const absSekAmount = Math.abs(resolveSekAmountLenient(
    transaction.amount, transaction.amount_sek, transaction.currency, transaction.exchange_rate
  ))
  const isExpense = transaction.amount < 0

  let debitAccount = rule.debit_account || (isExpense ? '6991' : '1930')
  const creditAccount = rule.credit_account || (isExpense ? '1930' : '3900')

  // Capitalization threshold for equipment (IL 18 kap 4 §, "inventarier av
  // mindre värde"): below half prisbasbelopp it may be expensed straight to a
  // 54xx förbrukningsinventarie account, above it must be capitalised to 12xx
  // and depreciated.
  //
  // The threshold is a SEK figure, so the amount compared against it has to be
  // SEK as well. Comparing a raw 3000 EUR laptop (about 34 500 kr) against the
  // 29 600 kr limit for 2026 reads as "under the limit" and expenses a
  // capital asset to 5410: no avskrivning, wrong balansräkning, and a
  // skattemässig error. Only rules that can actually capitalise are affected.
  let capitalizationUndecided = false
  if (rule.capitalized_debit_account) {
    const year = new Date(transaction.date).getFullYear()
    const threshold = rule.capitalization_threshold ?? getCapitalizationThreshold(year)
    const sekAmount = transactionSek(transaction)

    if (sekAmount === null) {
      // Non-SEK row with neither amount_sek nor an exchange_rate. Both
      // branches are a guess and a wrong guess is a depreciation and tax
      // error, so decline to auto-classify and hand it to the user instead
      // of faking a conversion.
      capitalizationUndecided = true
      log.warn('capitalization threshold undecidable: transaction has no SEK value', {
        transactionId: transaction.id,
        currency: transaction.currency,
        ruleId: rule.id,
        ruleName: rule.rule_name,
      })
    } else if (Math.abs(sekAmount) > threshold) {
      debitAccount = rule.capitalized_debit_account
    }
  }

  // If default_private, use entity-specific private account
  if (rule.default_private && isExpense) {
    debitAccount = ownerSettlementAccount(entityType, 'withdrawal')
  }

  // Generate VAT lines if applicable. The rule's treatment is resolved for
  // the company's VAT registration first (lib/bookkeeping/vat-registration.ts).
  const vatTreatment = vatTreatmentForRegistration(rule.vat_treatment, vatRegistered)
  const vatLines: VatJournalLine[] = []
  if (isExpense && !rule.default_private && vatTreatment) {
    if (vatTreatment === 'reverse_charge') {
      // Reverse charge: the complete set, fiktiv moms (2645/2614) AND the
      // basbelopp pair (44xx|45xx / 4598) for rutor 20-24 (FK004 without it).
      // Mapping rules don't carry supplier-country today, so we default to EU
      // services: the most common reverse-charge scenario. A rule whose
      // account reports the basis itself loses the pair, and takes that
      // account's momssats, in evaluateMappingRules (reconcileRcBasisWithChart).
      const rcLines = generateReverseChargePurchaseLines({
        base: absSekAmount,
        rate: 0.25,
        kind: DEFAULT_REVERSE_CHARGE_KIND,
      })
      for (const rcl of rcLines) {
        vatLines.push({
          account_number: rcl.account_number,
          debit_amount: rcl.debit_amount,
          credit_amount: rcl.credit_amount,
          description: rcl.line_description || '',
        })
      }
    } else if (vatTreatment === 'standard_25' || vatTreatment === 'reduced_12' || vatTreatment === 'reduced_6') {
      const vatRate =
        vatTreatment === 'standard_25' ? 0.25
        : vatTreatment === 'reduced_12' ? 0.12
        : 0.06
      const vatLine = generateInputVatLine(absSekAmount, vatRate)
      if (vatLine) {
        vatLines.push({
          account_number: vatLine.account_number,
          debit_amount: vatLine.debit_amount,
          credit_amount: vatLine.credit_amount,
          description: vatLine.line_description || '',
        })
      }
    }
  }

  // An undecidable capitalization check must not auto-post: drop the
  // confidence under the auto-book bar (0.8 in lib/transactions/ingest.ts),
  // force review, and say why in the suggestion label so the user sees the
  // missing rate rather than a silently expensed asset.
  return {
    rule,
    debit_account: debitAccount,
    credit_account: creditAccount,
    risk_level: rule.risk_level,
    confidence: capitalizationUndecided
      ? Math.min(rule.confidence_score, 0.3)
      : rule.confidence_score,
    requires_review: capitalizationUndecided ? true : rule.requires_review,
    default_private: rule.default_private,
    vat_lines: vatLines,
    description: capitalizationUndecided
      ? `${rule.rule_name} (granska: växelkurs saknas, går inte att avgöra om beloppet överstiger halva prisbasbeloppet)`
      : rule.rule_name,
  }
}

/**
 * Default result when no rule matches (uncategorized)
 */
function getDefaultResult(transaction: Transaction, bankAccount = '1930'): MappingResult {
  const isExpense = transaction.amount < 0

  return {
    rule: null,
    debit_account: isExpense ? '6991' : bankAccount,
    credit_account: isExpense ? bankAccount : '3900',
    risk_level: 'MEDIUM',
    confidence: 0.1,
    requires_review: true,
    default_private: false,
    vat_lines: [],
    description: 'Obokförd transaktion',
  }
}

/**
 * Build a MappingResult for a detected own-account transfer.
 *
 * For an outflow (negative amount): debit the counter account, credit this
 * side's settlement account. The counter side will book the mirror entry when
 * its row is ingested.
 *
 * For an inflow (positive amount): debit this side's settlement account,
 * credit the counter account.
 *
 * Confidence is high (0.95) because IBAN match against the company's own
 * cash_accounts is an exact identity check, not a heuristic.
 *
 * `isFx` flips `requires_review` to true when the two legs sit on different
 * currencies (e.g. SEK 1930 → EUR 1932). A cross-currency leg generally
 * realises a kursvinst/kursförlust on 3960/7960 (ÅRL 4 kap 10 §) that the
 * two-line transfer entry doesn't capture: a human must confirm the FX gain
 * or loss line rather than auto-booking a potentially incomplete entry.
 * Same-currency transfers stay auto-bookable.
 */
function buildOwnAccountTransferResult(
  transaction: Transaction,
  bankAccount: string,
  counterAccount: string,
  isFx: boolean = false,
): MappingResult {
  const isOutflow = transaction.amount < 0
  return {
    rule: null,
    debit_account: isOutflow ? counterAccount : bankAccount,
    credit_account: isOutflow ? bankAccount : counterAccount,
    risk_level: isFx ? 'MEDIUM' : 'LOW',
    confidence: isFx ? 0.7 : 0.95,
    requires_review: isFx,
    default_private: false,
    vat_lines: [],
    description: isFx
      ? 'Överföring mellan egna konton (FX: granska kursvinst/förlust)'
      : 'Överföring mellan egna konton',
  }
}

/**
 * Book a mapping result's bank leg on the transaction's actual settlement
 * account. The bank leg is the side buildTransactionEntryLines settles the
 * full amount on (credit for an outflow, debit for an inflow); when it names
 * any cash ledger (the 1930 placeholder of the catalog and categories, or the
 * ledger a counterparty template or mapping rule was learned on) it moves to
 * the settlement account. The counter leg is never rewritten, so a transfer
 * to another own account keeps its other end (see settleBankLeg).
 */
export function applySettlementAccount(
  result: MappingResult,
  bankAccount: string,
  transactionAmount: number,
  /** The company's card ledgers (load-card-ledgers.ts): a bank leg on one moves too. */
  moneyLedgers: readonly string[] = [],
): MappingResult {
  return settleBankLeg(result, bankSideOf(transactionAmount), bankAccount, moneyLedgers)
}

/**
 * Save a user-level mapping rule learned from categorization.
 *
 * When userDescription is provided, the rule gets:
 * - source: 'user_description' (instead of 'auto')
 * - priority: 5 (beats auto-learned at 10)
 * - confidence_score: 0.98
 * - The original user text and template_id stored for UI display
 *
 * User-described rules for the same merchant replace prior user-described rules
 * (latest description wins).
 *
 * Without a description the rule is auto-learned ("Learned: <merchant>"). A
 * company that does not read auto-learned rows (readsAutoLearnedMappingRules)
 * gets none written; a described rule is saved for every company.
 *
 * A merchant text that only says how the money moved ("INSÄTTNING",
 * "KORTKÖP", "ÖVERFÖRING", "BG-BETALNING") names no one and teaches nothing:
 * the next row with that text is someone else (crm#1707). No rule is saved
 * then, whichever door booked the row; matchesRule ignores such a rule too.
 */
export async function saveUserMappingRule(
  supabase: SupabaseClient,
  companyId: string,
  merchantName: string,
  debitAccount: string,
  creditAccount: string,
  isPrivate: boolean,
  userDescription?: string,
  templateId?: string
): Promise<void> {
  if (!namesCounterparty(merchantName)) return

  // Escape special regex characters in merchant name
  const escapedMerchant = merchantName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  if (userDescription) {
    // Delete existing user_description rule for this merchant (latest wins)
    await supabase
      .from('mapping_rules')
      .delete()
      .eq('company_id', companyId)
      .eq('merchant_pattern', escapedMerchant)
      .eq('source', 'user_description')

    const { error } = await supabase.from('mapping_rules').insert({
      company_id: companyId,
      rule_name: `Described: ${merchantName}`,
      rule_type: 'merchant_name',
      priority: 5,
      merchant_pattern: escapedMerchant,
      debit_account: debitAccount,
      credit_account: creditAccount,
      risk_level: 'NONE',
      default_private: isPrivate,
      requires_review: false,
      confidence_score: 0.98,
      source: 'user_description',
      user_description: userDescription,
      template_id: templateId || null,
    })

    if (error) {
      // Silently fail: saving learned rules is non-critical
    }
  } else {
    // No auto-learned row is written for a company that does not read them.
    if (!readsAutoLearnedMappingRules(companyId)) return

    const { error } = await supabase.from('mapping_rules').insert({
      company_id: companyId,
      rule_name: `Learned: ${merchantName}`,
      rule_type: 'merchant_name',
      priority: 10,
      merchant_pattern: escapedMerchant,
      debit_account: debitAccount,
      credit_account: creditAccount,
      risk_level: 'NONE',
      default_private: isPrivate,
      requires_review: false,
      confidence_score: 0.95,
      source: AUTO_LEARNED_MAPPING_SOURCE,
    })

    if (error) {
      // Silently fail: saving learned rules is non-critical
    }
  }
}
