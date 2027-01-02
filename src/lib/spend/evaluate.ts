import type { SpendExpenseKind, SpendRejectionCode } from '@accounted/connect-contract'
import { multiplyDivideOre, roundOre, sumOre } from '@/lib/money'
import {
  generateReverseChargePurchaseLines,
  reverseChargePurchasesOn,
  type ChartVatTreatments,
  type ReverseChargeKind,
} from '@/lib/bookkeeping/vat-entries'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { grossVat } from '@/lib/bookkeeping/gross-split'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { isPersonbilLeaseOrHireAccount } from '@/lib/bookkeeping/personbil-accounts'
import { isNotVatRegistered, sellerVatIsCost, type VatRegistration } from '@/lib/bookkeeping/vat-registration'
import { PERSONBIL_VAT_RULE } from '@/lib/bookkeeping/personbil-vat-rule'
import { personbilVatAboveHalf, type PlausibilityLine, type VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { formatCurrency } from '@/lib/utils'
import { REPRESENTATION_BASE_PER_PERSON, representationVatDeduction, type RepresentationVatRule } from '@/lib/vat/representation-cap'
import type { CreateJournalEntryLineInput } from '@/types'
import type { SpendSettings } from './settings'
import type { SpendExpenseModel } from './types'
import { findSpendVatCode, REPRESENTATION_ACCOUNTS, SIMPLIFIED_RECEIPT_VAT_LIMIT } from './vat-codes'

/**
 * Provider-neutral: from a spend expense (the contract's model) and the
 * company's context to where the expense stands and the verifikat it books
 * as. Pure, so the intake, the list, the preview, the booking and the tests
 * all agree.
 *
 * Three outcomes at intake:
 *
 *   rejected  sent back to the provider with a reason in Swedish: the coding
 *             cannot be booked here (an unknown account or VAT code, a locked
 *             period). The person fixes it at the provider and exports again.
 *   review    received, but a person looks before it is booked: something
 *             Swedish law or the company decides that the coding alone does
 *             not (a receipt missing for the VAT, representation, the VAT on
 *             leasing or hiring a personbil, payroll).
 *   ready     received and bookable as it is, alone or in a batch.
 *
 * Kinds that move money between the company's own accounts (a wallet top-up
 * or unload, a reimbursement paid outside the provider) are no_entry: the
 * bank row is where that money moved and where it is booked, once.
 *
 * The verifikat, one per expense (BFL 5 kap 6 §):
 *
 *   debit   each line's account, the net (VAT excluded)
 *   debit   input VAT on 2641, from the receipt, for Swedish VAT codes;
 *           on representation only the part the cap leaves deductible
 *           (lib/vat/representation-cap.ts), the rest staying in the cost
 *   either  the reverse-charge set for reverse codes (2645 / 2614 and the
 *           basis pair), from generateReverseChargePurchaseLines; held for
 *           a person when the company is not VAT registered
 *   credit  the counter side the kind names: the wallet for card spend, the
 *           utlägg account for what is owed to a person
 *
 * Amounts are signed (positive is money out); a refund swaps every side.
 */

export type SpendReviewCode =
  | 'vat_without_receipt'
  | 'vat_over_simplified_limit'
  | 'representation'
  | 'representation_vat'
  | 'representation_participants_needed'
  | 'representation_names_needed'
  | 'representation_names_too_long'
  | 'representation_meal_unconfirmed'
  | 'representation_occasion_unconfirmed'
  | 'reverse_charge_without_receipt'
  | 'reverse_charge_mixed_signs'
  | 'reverse_charge_not_registered'
  | 'foreign_merchant_domestic_vat'
  | 'vat_amount_mismatch'
  | 'personbil_vat'
  | 'payroll_related'
  | 'counter_account_needed'
  | 'wallet_account_differs'
  | 'no_fiscal_period'
  | 'provider_issue'

export type SpendReasonCode = SpendRejectionCode | SpendReviewCode

export interface SpendReason {
  code: SpendReasonCode
  /** Values the UI interpolates; never prose. */
  params: Record<string, string | number>
  /** For provider_issue: the service's own wording, shown as is. */
  message?: string
}

export type SpendEvaluationStatus = 'ready' | 'review' | 'rejected' | 'no_entry'

export interface SpendEvaluation {
  status: SpendEvaluationStatus
  reasons: SpendReason[]
  /** Set when status is rejected: what the provider is told. */
  rejection: { code: SpendRejectionCode; reasonSv: string } | null
}

export interface SpendEvaluationContext {
  /** True when the engine can book on the account: active in the chart, or a standard BAS account not deactivated. */
  isBookableAccount: (account: string) => boolean
  vatRegistered: VatRegistration
  settings: SpendSettings
  providerName: string
  /** The expense date's lock verdict (checkBookingPeriod): a year a person's booking opens is there. */
  period: { locked: boolean; hasFiscalPeriod: boolean }
  /** The first dimension pair the registry refuses, when dimensions are switched on; null when every pair is known. */
  dimensionProblem: { dimension: string; value: string } | null
}

/** Card spend and its reversals: the counter side is the wallet. */
const WALLET_KINDS: ReadonlySet<SpendExpenseKind> = new Set(['card_purchase', 'card_invoice', 'fee', 'refund', 'chargeback', 'cashback'])
/** Owed to the person until paid back: the counter side is the utlägg account. */
const PAYABLE_KINDS: ReadonlySet<SpendExpenseKind> = new Set(['out_of_pocket', 'mileage', 'per_diem'])
/** The person picks the debit side: a receivable, an eget uttag, cash held. */
const PERSON_DECIDES_KINDS: ReadonlySet<SpendExpenseKind> = new Set(['personal_spend', 'atm_withdrawal'])
/** Money between the company's own accounts: booked from the bank row. */
export const NO_ENTRY_KINDS: ReadonlySet<SpendExpenseKind> = new Set(['wallet_topup', 'wallet_unload', 'external_reimbursement'])
/** Not booked from this feed yet. */
const UNSUPPORTED_KINDS: ReadonlySet<SpendExpenseKind> = new Set(['invoice', 'invoice_payment', 'balance_adjustment', 'other'])

/** VAT the provider states may differ this much from the rate's VAT before a person looks. */
const VAT_TOLERANCE = 1

const KIND_LABELS_SV: Record<SpendExpenseKind, string> = {
  card_purchase: 'Kortköp',
  card_invoice: 'Kortbetald faktura',
  fee: 'Avgift',
  refund: 'Återbetalning',
  chargeback: 'Återkrav',
  cashback: 'Cashback',
  out_of_pocket: 'Utlägg',
  mileage: 'Milersättning',
  per_diem: 'Traktamente',
  reimbursement: 'Återbetalt utlägg',
  external_reimbursement: 'Utlägg återbetalt utanför plattformen',
  wallet_topup: 'Insättning på kortkontot',
  wallet_unload: 'Uttag från kortkontot',
  atm_withdrawal: 'Kontantuttag',
  personal_spend: 'Privat köp',
  invoice: 'Leverantörsfaktura',
  invoice_payment: 'Fakturabetalning',
  balance_adjustment: 'Saldojustering',
  other: 'Utgift',
}

export function spendKindLabel(kind: SpendExpenseKind): string {
  return KIND_LABELS_SV[kind]
}

/** The wallet account a wallet-side booking uses: the company's choice first, the provider's mapping second. */
export function resolveWalletAccount(expense: Pick<SpendExpenseModel, 'walletAccount'>, settings: SpendSettings): string | null {
  return settings.wallet_account ?? expense.walletAccount ?? null
}

function touchesWallet(kind: SpendExpenseKind): boolean {
  return WALLET_KINDS.has(kind) || PERSON_DECIDES_KINDS.has(kind) || kind === 'reimbursement'
}

function needsCodedLines(kind: SpendExpenseKind): boolean {
  return WALLET_KINDS.has(kind) || PAYABLE_KINDS.has(kind)
}

function reject(code: SpendRejectionCode, reasonSv: string, params: Record<string, string | number> = {}): SpendEvaluation {
  return { status: 'rejected', reasons: [{ code, params }], rejection: { code, reasonSv } }
}

export function evaluateSpendExpense(expense: SpendExpenseModel, ctx: SpendEvaluationContext): SpendEvaluation {
  const kind = expense.kind
  if (UNSUPPORTED_KINDS.has(kind)) {
    return reject(
      'kind_unsupported',
      `Accounted tar ännu inte emot ${spendKindLabel(kind).toLowerCase()} härifrån. Bokför den direkt i Accounted.`,
      { kind },
    )
  }
  if (NO_ENTRY_KINDS.has(kind)) return { status: 'no_entry', reasons: [], rejection: null }

  if (!isLedgerCurrency(expense.currency)) {
    return reject(
      'currency_unsupported',
      `Accounted tar ännu bara emot utgifter från ett kortkonto i svenska kronor (det här är ${expense.currency}).`,
      { currency: expense.currency },
    )
  }

  if (needsCodedLines(kind)) {
    if (expense.lines.length === 0) {
      return reject('account_missing', 'Utgiften saknar konto. Välj en kategori som har ett konto och exportera igen.')
    }
    for (const line of expense.lines) {
      if (!line.account) {
        return reject('account_missing', 'En rad saknar konto. Välj en kategori som har ett konto och exportera igen.')
      }
      if (!ctx.isBookableAccount(line.account)) {
        return reject(
          'account_unknown',
          `Konto ${line.account} finns inte i Accounted eller är avstängt. Välj ett annat konto, eller aktivera kontot i Accounted, och exportera igen.`,
          { account: line.account },
        )
      }
      if (!line.vat || !line.vat.code) {
        return reject('vat_code_missing', 'En rad saknar momskod. Välj en av momskoderna från Accounted och exportera igen.')
      }
      if (!findSpendVatCode(line.vat.code, ctx.vatRegistered)) {
        return reject(
          'vat_code_unknown',
          `Momskoden ${line.vat.code} finns inte i Accounted. Välj en av momskoderna från Accounted och exportera igen.`,
          { vat_code: line.vat.code },
        )
      }
    }
    const linesTotal = sumOre(expense.lines.map((line) => line.amount))
    if (roundOre(linesTotal - expense.amount) !== 0) {
      return reject(
        'amounts_mismatch',
        'Raderna blir tillsammans inte utgiftens belopp. Kontrollera uppdelningen och exportera igen.',
        { lines_total: linesTotal, amount: expense.amount },
      )
    }
  }

  const reasons: SpendReason[] = []
  if (touchesWallet(kind)) {
    const wallet = resolveWalletAccount(expense, ctx.settings)
    if (!wallet) {
      return reject(
        'wallet_account_unknown',
        `Inget konto för kortkontot är valt. Välj det i Accounted under Inställningar, Källor, ${ctx.providerName}, eller ange ett motkonto här.`,
      )
    }
    if (!ctx.isBookableAccount(wallet)) {
      return reject(
        'account_unknown',
        `Konto ${wallet} för kortkontot finns inte i Accounted eller är avstängt. Lägg upp det i Accounted och exportera igen.`,
        { account: wallet },
      )
    }
    if (ctx.settings.wallet_account && expense.walletAccount && expense.walletAccount !== ctx.settings.wallet_account) {
      reasons.push({ code: 'wallet_account_differs', params: { settings: ctx.settings.wallet_account, provider: expense.walletAccount } })
    }
  }
  if (PAYABLE_KINDS.has(kind) || kind === 'reimbursement') {
    if (!ctx.isBookableAccount(ctx.settings.out_of_pocket_account)) {
      return reject(
        'account_unknown',
        `Utläggskontot ${ctx.settings.out_of_pocket_account} finns inte i Accounted eller är avstängt. Välj ett annat i Accounted och exportera igen.`,
        { account: ctx.settings.out_of_pocket_account },
      )
    }
  }

  if (ctx.period.locked) {
    return reject('period_locked', `Perioden för ${expense.date} är låst i Accounted, så utgiften kan inte bokföras där.`, { date: expense.date })
  }
  if (ctx.dimensionProblem) {
    return reject(
      'dimension_unknown',
      `${ctx.dimensionProblem.dimension} ${ctx.dimensionProblem.value} finns inte i Accounted. Välj en annan tagg, eller lägg upp den i Accounted, och exportera igen.`,
      { dimension: ctx.dimensionProblem.dimension, value: ctx.dimensionProblem.value },
    )
  }
  if (!ctx.period.hasFiscalPeriod) reasons.push({ code: 'no_fiscal_period', params: { date: expense.date } })

  const hasReceipt = expense.files.length > 0
  let domesticVat = false
  let reverseVat = false
  for (const line of expense.lines) {
    const definition = line.vat?.code ? findSpendVatCode(line.vat.code, ctx.vatRegistered) : null
    if (!definition) continue
    if (definition.handling.kind === 'domestic') {
      domesticVat = true
      if (line.vat?.amount != null) {
        const expected = grossVat(line.amount, definition.handling.rate)
        if (Math.abs(line.vat.amount - expected) > VAT_TOLERANCE) {
          // Kronor: an expense in any other currency was rejected above.
          reasons.push({ code: 'vat_amount_mismatch', params: { stated_sek: line.vat.amount, expected_sek: expected } })
        }
      }
    }
    if (definition.handling.kind === 'reverse') reverseVat = true
  }
  if (reverseVat && isNotVatRegistered(ctx.vatRegistered)) reasons.push({ code: 'reverse_charge_not_registered', params: {} })
  if (reverseVat && reverseChargeMixesSigns(expense, ctx.vatRegistered)) {
    reasons.push({ code: 'reverse_charge_mixed_signs', params: {} })
  }
  if ((domesticVat || reverseVat) && !hasReceipt && needsCodedLines(kind)) {
    reasons.push({ code: 'vat_without_receipt', params: {} })
  }
  if (domesticVat && Math.abs(expense.amount) > SIMPLIFIED_RECEIPT_VAT_LIMIT) {
    reasons.push({ code: 'vat_over_simplified_limit', params: { amount_sek: expense.amount, limit_sek: SIMPLIFIED_RECEIPT_VAT_LIMIT } })
  }
  if (expense.lines.some((line) => line.account && REPRESENTATION_ACCOUNTS.has(line.account))) {
    reasons.push({ code: 'representation', params: { attendees: expense.attendees.length } })
  }
  const personbilVat = spendPersonbilVatWarning(expense, ctx.vatRegistered)
  if (personbilVat) {
    reasons.push({
      code: 'personbil_vat',
      params: { accounts: (personbilVat.details.accounts as string[]).join(', '), input_vat_sek: Number(personbilVat.details.input_vat) },
    })
  }
  if (domesticVat && expense.merchant?.country && expense.merchant.country !== 'SE') {
    reasons.push({ code: 'foreign_merchant_domestic_vat', params: { country: expense.merchant.country } })
  }
  if (kind === 'mileage' || kind === 'per_diem') reasons.push({ code: 'payroll_related', params: { kind } })
  if (PERSON_DECIDES_KINDS.has(kind)) reasons.push({ code: 'counter_account_needed', params: { kind } })
  for (const issue of expense.issues) {
    reasons.push({ code: 'provider_issue', params: { code: issue.code }, message: issue.message })
  }

  return reasons.length > 0 ? { status: 'review', reasons, rejection: null } : { status: 'ready', reasons: [], rejection: null }
}

// ---------------------------------------------------------------------------
// The verifikat
// ---------------------------------------------------------------------------

export interface SpendEntryContext {
  settings: SpendSettings
  vatRegistered: VatRegistration
  chart: ChartVatTreatments
  /** The provider as the verifikat notes name it (spendItemNotes): representation books only when its names fit there. */
  providerName: string
  /** For personal_spend and atm_withdrawal: the account the person chose for the debit side. */
  debitAccount?: string
  /**
   * Representation with Swedish VAT on its receipt: everyone who took part,
   * the company's own people included, as a person gave it. The deduction is
   * counted per person (ML 13 kap 24-25 §§), so without it no verifikat is
   * built.
   */
  representationParticipants?: number
  /**
   * A person confirmed it is a meal at a representation (with guests, or a
   * staff party): the 300 kr per person cap is for meals, and tickets, room
   * hire, a hotel or a gift on the same accounts have other rules, which the
   * receipt's VAT rate does not tell apart.
   */
  representationMealConfirmed?: boolean
  /**
   * Representation: the names of those who ate beyond the attendees the
   * provider sent and the card holder. The deduction rests only on people
   * the verifikat names, so a head count above them needs these.
   */
  representationParticipantNames?: readonly string[]
  /**
   * Representation: the card holder's other representation expenses that
   * day (lib/spend/representation-occasion.ts). The cap is per occasion and
   * one meal on several receipts is capped together, so with any the expense
   * books here only once a person confirms it is an occasion of its own.
   */
  representationSameDay?: readonly SpendSameDayRepresentation[]
  /** Representation: a person confirmed it is not the same meal as representationSameDay. */
  representationSeparateOccasion?: boolean
}

/** Another representation expense of the same card holder, dated the same day or the day before or after. */
export interface SpendSameDayRepresentation {
  item_id: string
  status: string
  /**
   * Set when the expense is booked or linked: the verifikat that books it
   * now, the rättelse a storno put in its place included, else the one it is
   * linked to.
   */
  journal_entry_id: string | null
  /**
   * The verifikat that books it, while one stands (posted, or the rättelse a
   * storno put in its place): it deducted on its own, so one meal is booked
   * by hand only once it is reversed with storno. Null when the expense is
   * not booked, or its verifikat is reversed with nothing in its place or
   * not posted yet.
   */
  voucher_series: string | null
  voucher_number: number | null
}

/** What the VAT deduction of a representation receipt rests on. */
export interface SpendRepresentationPlan {
  /** The head count the deduction was computed with; null until one is given. */
  participants: number | null
  /** The attendees the provider sent: the count a person confirms or corrects. */
  suggestedParticipants: number
  mealConfirmed: boolean
  /** The names a person added for those who ate beyond the attendees and the card holder, as given. */
  participantNames: string[]
  /** Everyone the verifikat names for the head count: the attendees, the names added, the card holder when the count needs them. */
  namedParticipants: string[]
  /** People in the head count the verifikat names nobody for; 0 before a head count is given. */
  unnamed: number
  /**
   * The names fit on the verifikat notes, with the split and the purpose
   * (spendItemNotes, SPEND_NOTES_MAX). When they do not, it is booked by
   * hand with the list of participants as an attachment.
   */
  namesFit: boolean
  /** The card holder's other representation expenses from the day before to the day after. */
  sameDay: SpendSameDayRepresentation[]
  /** A person confirmed it is an occasion of its own, not the same meal as sameDay. */
  separateOccasion: boolean
  /** The receipt's representation VAT and the part of it deductible (lib/vat/representation-cap.ts); null until the head count is given. */
  deduction: {
    rule: RepresentationVatRule
    vat: number
    deductibleVat: number
    nonDeductibleVat: number
    perPersonCap: number | null
  } | null
}

export interface SpendEntryPlan {
  lines: CreateJournalEntryLineInput[]
  /** Reasons the verifikat cannot be built; empty when `lines` balance. */
  problems: SpendReason[]
  /** The Swedish input VAT the lines deduct, in kronor (0 when none or not built). */
  deductibleVat: number
  /** Set when the expense is representation whose VAT the cap decides, also while a person still has to give the head count or confirm the meal. */
  representation?: SpendRepresentationPlan
}

/** The representation deduction as the API and the dashboard read it. */
export interface SpendRepresentationJson {
  participants: number | null
  participants_suggested: number
  meal_confirmed: boolean
  participant_names: string[]
  unnamed: number
  names_fit: boolean
  /** The card holder's other representation from the day before to the day after; null when it could not be read. */
  same_day: SpendSameDayRepresentation[] | null
  separate_occasion: boolean
  deduction: {
    rule: RepresentationVatRule
    vat: number
    deductible_vat: number
    non_deductible_vat: number
    per_person_cap: number | null
  } | null
}

export function spendRepresentationJson(plan: SpendRepresentationPlan): SpendRepresentationJson {
  const deduction = plan.deduction
  return {
    participants: plan.participants,
    participants_suggested: plan.suggestedParticipants,
    meal_confirmed: plan.mealConfirmed,
    participant_names: plan.participantNames,
    unnamed: plan.unnamed,
    names_fit: plan.namesFit,
    same_day: plan.sameDay,
    separate_occasion: plan.separateOccasion,
    deduction: deduction
      ? {
          rule: deduction.rule,
          vat: deduction.vat,
          deductible_vat: deduction.deductibleVat,
          non_deductible_vat: deduction.nonDeductibleVat,
          per_person_cap: deduction.perPersonCap,
        }
      : null,
  }
}

/** A signed amount as one journal line on the side its sign says; null for zero. */
function signedLine(
  accountNumber: string,
  side: 'debit' | 'credit',
  amount: number,
  description: string,
  dimensions?: Record<string, string>,
): CreateJournalEntryLineInput | null {
  const rounded = roundOre(amount)
  if (rounded === 0) return null
  const effective = rounded > 0 ? side : side === 'debit' ? 'credit' : 'debit'
  const value = Math.abs(rounded)
  return {
    account_number: accountNumber,
    debit_amount: effective === 'debit' ? value : 0,
    credit_amount: effective === 'credit' ? value : 0,
    line_description: description,
    ...(dimensions && Object.keys(dimensions).length > 0 ? { dimensions } : {}),
  }
}

/** The reverse-charge set mirrored for a refund: every debit becomes a credit and back. */
function mirror(lines: CreateJournalEntryLineInput[]): CreateJournalEntryLineInput[] {
  return lines.map((line) => ({ ...line, debit_amount: line.credit_amount, credit_amount: line.debit_amount }))
}

/** The line's own text, else the merchant, else the kind: a blank description is no text. */
function lineText(expense: SpendExpenseModel, description: string | null): string {
  return (description?.trim() || expense.merchant?.name || spendKindLabel(expense.kind)).slice(0, 200)
}

/**
 * Whether one reverse-charge set (one kind at one rate) holds both purchases
 * and credits. The shared planner books one basis for a set and never a
 * negative basis adjustment, so the basis it reports and the VAT base could
 * differ: such an expense is not booked from card spend.
 */
function reverseChargeMixesSigns(expense: SpendExpenseModel, vatRegistered: SpendEntryContext['vatRegistered']): boolean {
  const signs = new Map<string, Set<number>>()
  for (const line of expense.lines) {
    const handling = findSpendVatCode(line.vat?.code, vatRegistered)?.handling
    if (handling?.kind !== 'reverse' || line.amount === 0) continue
    const key = `${handling.reverseKind}:${handling.rate}`
    const set = signs.get(key) ?? new Set<number>()
    set.add(Math.sign(line.amount))
    signs.set(key, set)
  }
  return [...signs.values()].some((set) => set.size > 1)
}

/** The Swedish VAT a line carries on its receipt: the stated amount when it fits inside the line, else the rate's. */
function receiptVat(line: SpendExpenseModel['lines'][number], rate: number): number {
  const stated = line.vat?.amount
  return stated != null && Math.abs(stated) <= Math.abs(line.amount) ? roundOre(stated) : grossVat(line.amount, rate)
}

/**
 * The question about leasing or hire of a personbil (personbilVatAboveHalf,
 * the one rule): the Swedish VAT on a receipt is booked in full below, and of
 * such a line at most half may be deducted unless an exception holds, which a
 * person knows. Only those lines are judged, each with its own VAT, so other
 * costs on the receipt never hide it. A line on the same account without
 * Swedish VAT does count in the hire: that is how half the VAT is coded on two
 * lines. The price is a miss: beside such a line that is something else, more
 * than half can pass without the question. Null when it does not arise: no such
 * line, no VAT deducted (no receipt, a company that is not VAT registered).
 * Reverse charge is not asked: the rule leaves it out. Nor is a refund that
 * takes back more than half: Kortköp's question and its way out are about a
 * deduction, and asking would hold a refund that is ready today.
 */
export function spendPersonbilVatWarning(expense: SpendExpenseModel, vatRegistered: VatRegistration): VoucherWarning | null {
  if (!needsCodedLines(expense.kind) || expense.files.length === 0 || sellerVatIsCost(vatRegistered, false)) return null
  const debit = (account_number: string, amount: number): PlausibilityLine => ({ account_number, debit_amount: amount, credit_amount: 0 })
  const lines = expense.lines.flatMap((line) => {
    if (!line.account || !isPersonbilLeaseOrHireAccount(line.account)) return []
    const handling = findSpendVatCode(line.vat?.code, vatRegistered)?.handling
    if (handling?.kind !== 'domestic') return [debit(line.account, line.amount)]
    const vat = receiptVat(line, handling.rate)
    return [debit(line.account, roundOre(line.amount - vat)), debit(handling.account, vat)]
  })
  const warning = personbilVatAboveHalf(lines, isPersonbilLeaseOrHireAccount)
  return warning?.details.refund ? null : warning
}

/** The same warning said once for several expenses, with how many they are and their VAT together. */
export function spendPersonbilVatWarningOfSeveral(warnings: readonly VoucherWarning[]): VoucherWarning | null {
  if (warnings.length < 2) return warnings[0] ?? null
  const accounts = [...new Set(warnings.flatMap((warning) => warning.details.accounts as string[]))].sort()
  const inputVat = sumOre(warnings.map((warning) => Number(warning.details.input_vat)))
  const [count, on, vat] = [warnings.length, accounts.join(', '), formatCurrency(inputVat)]
  return {
    code: 'PERSONBIL_VAT_ABOVE_HALF',
    message_sv: `${count} av utgifterna drar av mer än hälften av momsen på leasing eller hyra av personbil på ${on} (ingående moms ${vat}). ${PERSONBIL_VAT_RULE.sv}`,
    message_en: `${count} of the expenses deduct more than half the VAT on leasing or hiring a passenger car on ${on} (input VAT ${vat}). ${PERSONBIL_VAT_RULE.en}`,
    details: { accounts, input_vat: inputVat, expenses: count },
  }
}

/**
 * What the cap deducts, shared over the representation lines by the VAT each
 * carries (multiplyDivideOre, to the öre), so each cost line keeps its own
 * part of what is not deducted. The line with the most VAT takes what the
 * rounding leaves, so the shares sum to the deduction exactly.
 */
function deductedPerLine(deductible: number, vats: readonly number[]): number[] {
  const total = sumOre(vats)
  if (total <= 0) return vats.map(() => 0)
  const largest = vats.indexOf(Math.max(...vats))
  const shares = vats.map((vat, index) => (index === largest ? 0 : multiplyDivideOre(deductible, vat, total)))
  shares[largest] = roundOre(deductible - sumOre(shares))
  return shares
}

interface RepresentationBooking {
  /** Null when the rule cannot compute the receipt: then the one problem says why it is held. */
  plan: SpendRepresentationPlan | null
  /** Why no verifikat is built yet; empty when it is. */
  problems: SpendReason[]
  /** Per line (its place in expense.lines): the part of the line's VAT that is deducted. */
  shares: Map<number, number>
  /** Where the deducted part goes; null when held. */
  inputVatAccount: string | null
  deductibleVat: number
}

/** Representation Kortköp does not book: the one problem says why, and a person books it by hand. */
function heldRepresentation(account: string, cause: string): RepresentationBooking {
  return { plan: null, problems: [{ code: 'representation_vat', params: { account, cause } }], shares: new Map(), inputVatAccount: null, deductibleVat: 0 }
}

/** A name or a company as people are told apart: Unicode form, case and spacing make no other person. */
const nameKey = (name: string) => name.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('sv')

/**
 * The forms a typed name may name one person by: as typed, the name ahead
 * of a company in brackets ("Name (Company)", as the dialog shows an
 * attendee) or after a comma ("Name, Company"), and "Last, First" turned
 * round.
 */
function typedNameKeys(text: string): string[] {
  const typed = text.trim()
  const keys = [nameKey(typed)]
  const bracketed = /^(.+?)\s*\([^()]*\)$/.exec(typed)
  if (bracketed) keys.push(nameKey(bracketed[1]))
  const comma = /^([^,]+),(.+)$/.exec(typed)
  if (comma) keys.push(nameKey(comma[1]), nameKey(`${comma[2]} ${comma[1]}`))
  return keys.filter(Boolean)
}

/**
 * The people the verifikat names for a representation head count: the
 * attendees the provider sent, the names a person added, and the card holder
 * when the count needs them too. The rest of the count is unnamed.
 *
 * Each attendee the provider sent is a person of their own, two of one name
 * included: the provider listed them apart. A name a person adds counts only
 * when it names nobody already there, the attendees, the card holder and the
 * names added before it, in any of its forms and under any company or none:
 * a variant (another or a shortened company) asks for another name instead of
 * counting one person twice. The card holder is among the attendees only as
 * one of the company's own people of that name: a guest of the same name is
 * someone else, and is never named in the card holder's place.
 */
function representationNames(expense: SpendExpenseModel, added: readonly string[], participants: number): { names: string[]; unnamed: number } {
  const names = expense.attendees.map((attendee) => (attendee.company ? `${attendee.name} (${attendee.company})` : attendee.name))
  const holder = expense.person?.name?.trim() ?? ''
  const holderKey = nameKey(holder)
  const known = new Set(expense.attendees.map((attendee) => nameKey(attendee.name)))
  if (holderKey) known.add(holderKey)
  for (const text of added) {
    const keys = typedNameKeys(text)
    if (keys.length === 0 || keys.some((key) => known.has(key))) continue
    for (const key of keys) known.add(key)
    names.push(text.trim())
  }
  const holderAttends = expense.attendees.some((attendee) => attendee.internal && nameKey(attendee.name) === holderKey)
  if (holderKey && !holderAttends && names.length < participants) names.push(holder)
  return { names, unnamed: Math.max(0, participants - names.length) }
}

/**
 * The VAT deduction on a representation receipt: the lines on a
 * representation account with a Swedish VAT code, when the receipt is there
 * and the company deducts VAT at all (the same gate as every other line's
 * input VAT). The cap is the rule's (lib/vat/representation-cap.ts), counted
 * on everyone who took part; the deductible part is shared over the lines by
 * the VAT each carries, so each cost line keeps its own non-deductible part.
 * Null when no line is representation of that kind.
 *
 * The rule is asked only about Swedish VAT: foreign VAT is never deductible
 * (ML 13 kap 4 §), so the expense must be in kronor from a seller in Sweden.
 * A seller abroad or of no known country keeps the expense held, as all
 * representation was before the cap was computed here.
 */
function representationBooking(expense: SpendExpenseModel, ctx: SpendEntryContext): RepresentationBooking | null {
  // Reverse charge on representation would deduct the self-assessed VAT in
  // full, where the cap holds it too: held whatever the receipt or the
  // registration, and booked by hand.
  const reverse = expense.lines.find(
    (line) => line.account !== null && REPRESENTATION_ACCOUNTS.has(line.account) && findSpendVatCode(line.vat?.code, ctx.vatRegistered)?.handling.kind === 'reverse',
  )
  if (reverse?.account) return heldRepresentation(reverse.account, 'reverse_charge')
  if (expense.files.length === 0 || sellerVatIsCost(ctx.vatRegistered, false)) return null
  const found: Array<{ index: number; account: string; inputVatAccount: string; rate: number; vat: number; net: number }> = []
  for (const [index, line] of expense.lines.entries()) {
    if (!line.account || !REPRESENTATION_ACCOUNTS.has(line.account)) continue
    const handling = findSpendVatCode(line.vat?.code, ctx.vatRegistered)?.handling
    if (handling?.kind !== 'domestic') continue
    const vat = receiptVat(line, handling.rate)
    found.push({ index, account: line.account, inputVatAccount: handling.account, rate: handling.rate, vat, net: roundOre(line.amount - vat) })
  }
  if (found.length === 0) return null
  const inputVatAccount = found[0].inputVatAccount
  const held = (cause: string) => heldRepresentation(found[0].account, cause)
  if (!isLedgerCurrency(expense.currency) || expense.merchant?.country !== 'SE') return held('vat_not_swedish')
  const participants = ctx.representationParticipants
  // The rule reads the lines before the head count: a receipt it cannot
  // compute (a refund, a line coded with VAT that carries none) is held
  // whoever took part, before anyone is asked.
  const result = representationVatDeduction({ participants: participants ?? 0, lines: found.map(({ rate, net, vat }) => ({ rate, net, vat })) })
  if (!result.ok) return held(result.reason)
  const mealConfirmed = ctx.representationMealConfirmed === true
  const participantNames = (ctx.representationParticipantNames ?? []).map((name) => name.trim()).filter(Boolean)
  const named = participants === undefined ? null : representationNames(expense, participantNames, participants)
  const sameDay = [...(ctx.representationSameDay ?? [])]
  const separateOccasion = ctx.representationSeparateOccasion === true
  const plan: SpendRepresentationPlan = {
    participants: participants ?? null,
    suggestedParticipants: expense.attendees.length,
    mealConfirmed,
    participantNames,
    namedParticipants: named?.names ?? [],
    unnamed: named?.unnamed ?? 0,
    namesFit: true,
    sameDay,
    separateOccasion,
    deduction:
      participants === undefined
        ? null
        : {
            rule: result.rule,
            vat: roundOre(result.deductibleVat + result.nonDeductibleVat),
            deductibleVat: result.deductibleVat,
            nonDeductibleVat: result.nonDeductibleVat,
            perPersonCap: result.perPersonCap,
          },
  }
  // Everyone the head count rests on, and the purpose, go on the verifikat
  // (C5): a list longer than its notes hold is booked by hand, the list of
  // participants attached, never cut short here.
  if (named) plan.namesFit = verifikatNotes(expense, ctx.providerName, plan).length <= SPEND_NOTES_MAX
  const problems: SpendReason[] = []
  if (participants === undefined) problems.push({ code: 'representation_participants_needed', params: { suggested: expense.attendees.length } })
  if (!plan.namesFit) problems.push({ code: 'representation_names_too_long', params: { max: SPEND_NOTES_MAX } })
  // The deduction rests only on people the verifikat names (C5).
  if (named && named.unnamed > 0) problems.push({ code: 'representation_names_needed', params: { unnamed: named.unnamed } })
  if (!mealConfirmed) problems.push({ code: 'representation_meal_unconfirmed', params: {} })
  // Per occasion, not per receipt: another receipt that day, or the day before or after, may be the same meal.
  if (sameDay.length > 0 && !separateOccasion) {
    const booked = sameDay.filter((other) => other.voucher_number !== null).length
    problems.push({ code: 'representation_occasion_unconfirmed', params: { same_day: sameDay.length, booked } })
  }
  if (problems.length > 0) return { plan, problems, shares: new Map(), inputVatAccount, deductibleVat: 0 }
  const shares = deductedPerLine(result.deductibleVat, found.map((line) => line.vat))
  return {
    plan,
    problems,
    shares: new Map(found.map((line, i) => [line.index, shares[i]])),
    inputVatAccount,
    deductibleVat: result.deductibleVat,
  }
}

export function buildSpendItemEntry(expense: SpendExpenseModel, ctx: SpendEntryContext): SpendEntryPlan {
  const kind = expense.kind
  if (UNSUPPORTED_KINDS.has(kind) || NO_ENTRY_KINDS.has(kind)) {
    return { lines: [], problems: [{ code: 'kind_unsupported', params: { kind } }], deductibleVat: 0 }
  }
  const lines: CreateJournalEntryLineInput[] = []
  const push = (line: CreateJournalEntryLineInput | null) => {
    if (line) lines.push(line)
  }
  const wallet = resolveWalletAccount(expense, ctx.settings)

  if (kind === 'reimbursement') {
    if (!wallet) return { lines: [], problems: [{ code: 'wallet_account_unknown', params: {} }], deductibleVat: 0 }
    push(signedLine(ctx.settings.out_of_pocket_account, 'debit', expense.amount, 'Återbetalt utlägg'))
    push(signedLine(wallet, 'credit', expense.amount, 'Utbetalt från kortkontot'))
    return { lines, problems: [], deductibleVat: 0 }
  }

  if (PERSON_DECIDES_KINDS.has(kind)) {
    if (!wallet) return { lines: [], problems: [{ code: 'wallet_account_unknown', params: {} }], deductibleVat: 0 }
    if (!ctx.debitAccount) return { lines: [], problems: [{ code: 'counter_account_needed', params: { kind } }], deductibleVat: 0 }
    push(signedLine(ctx.debitAccount, 'debit', expense.amount, spendKindLabel(kind)))
    push(signedLine(wallet, 'credit', expense.amount, spendKindLabel(kind)))
    return { lines, problems: [], deductibleVat: 0 }
  }

  const counter = PAYABLE_KINDS.has(kind) ? ctx.settings.out_of_pocket_account : wallet
  if (!counter) return { lines: [], problems: [{ code: 'wallet_account_unknown', params: {} }], deductibleVat: 0 }
  if (expense.lines.length === 0) return { lines: [], problems: [{ code: 'account_missing', params: {} }], deductibleVat: 0 }

  const hasReceipt = expense.files.length > 0
  // A company that is not VAT registered may not deduct input VAT, and the
  // reverse-charge set deducts the self-assessed VAT on 2645 in full: such
  // an expense is booked by a person, never from here.
  if (isNotVatRegistered(ctx.vatRegistered) && expense.lines.some((line) => findSpendVatCode(line.vat?.code, ctx.vatRegistered)?.handling.kind === 'reverse')) {
    return { lines: [], problems: [{ code: 'reverse_charge_not_registered', params: {} }], deductibleVat: 0 }
  }
  if (reverseChargeMixesSigns(expense, ctx.vatRegistered)) {
    return { lines: [], problems: [{ code: 'reverse_charge_mixed_signs', params: {} }], deductibleVat: 0 }
  }
  // Representation whose VAT the cap decides books once a person gave the
  // head count and confirmed it is a meal at a representation.
  const representation = representationBooking(expense, ctx)
  if (representation && representation.problems.length > 0) {
    return { lines: [], problems: representation.problems, deductibleVat: 0, ...(representation.plan ? { representation: representation.plan } : {}) }
  }
  let deductibleVat = 0
  // Reverse-charge purchases are collected per kind and rate and booked once
  // through the sanctioned generator, against the cost lines they sit on.
  const reverse = new Map<string, { kind: ReverseChargeKind; rate: number; base: number; costLines: Array<{ account: string; amount: number }> }>()

  for (const [index, line] of expense.lines.entries()) {
    if (!line.account) return { lines: [], problems: [{ code: 'account_missing', params: {} }], deductibleVat: 0 }
    const definition = findSpendVatCode(line.vat?.code, ctx.vatRegistered)
    if (!definition) return { lines: [], problems: [{ code: 'vat_code_unknown', params: { vat_code: line.vat?.code ?? '' } }], deductibleVat: 0 }
    const text = lineText(expense, line.description)
    const handling = definition.handling
    // Reverse charge books the self-assessed pair, its deduction included,
    // in full. Whether that deduction may be taken before the receipt is
    // here is not settled in this path, so the expense waits for its receipt
    // here (or a person books it by hand with what the company has).
    if (handling.kind === 'reverse' && !hasReceipt) {
      return { lines: [], problems: [{ code: 'reverse_charge_without_receipt', params: {} }], deductibleVat: 0 }
    }

    if (handling.kind === 'domestic' && hasReceipt && !sellerVatIsCost(ctx.vatRegistered, false)) {
      if (REPRESENTATION_ACCOUNTS.has(line.account)) {
        // Representation deducts VAT only up to a cap per person and occasion
        // (ML 13 kap 24-25 §§): the deductible part goes to input VAT once,
        // below, and the part the cap leaves stays in the cost. A line the
        // cap did not decide is never booked with its VAT in full.
        const share = representation?.shares.get(index)
        if (share === undefined) {
          return { lines: [], problems: [{ code: 'representation_vat', params: { account: line.account } }], deductibleVat: 0 }
        }
        push(signedLine(line.account, 'debit', roundOre(line.amount - share), text, line.dimensions))
        continue
      }
      const vat = receiptVat(line, handling.rate)
      push(signedLine(line.account, 'debit', roundOre(line.amount - vat), text, line.dimensions))
      push(signedLine(handling.account, 'debit', vat, `Ingående moms ${Math.round(handling.rate * 100)} %`))
      deductibleVat = roundOre(deductibleVat + vat)
      continue
    }

    // No deductible VAT: the gross is the cost (no VAT at all, foreign VAT,
    // a company that is not registered, or a receipt still missing).
    push(signedLine(line.account, 'debit', line.amount, text, line.dimensions))
    if (handling.kind === 'reverse') {
      const key = `${handling.reverseKind}:${handling.rate}`
      const group = reverse.get(key) ?? { kind: handling.reverseKind, rate: handling.rate, base: 0, costLines: [] }
      group.base = roundOre(group.base + line.amount)
      group.costLines.push({ account: line.account, amount: Math.abs(line.amount) })
      reverse.set(key, group)
    }
  }

  if (representation?.plan && representation.inputVatAccount && representation.deductibleVat > 0) {
    push(
      signedLine(representation.inputVatAccount, 'debit', representation.deductibleVat, `Ingående moms representation, ${representation.plan.participants} deltagare`),
    )
    deductibleVat = roundOre(deductibleVat + representation.deductibleVat)
  }

  for (const group of reverse.values()) {
    const base = Math.abs(group.base)
    if (base === 0) continue
    const purchases = reverseChargePurchasesOn({ base, rate: group.rate, kind: group.kind }, group.costLines, ctx.chart)
    const set = purchases.flatMap((purchase) => generateReverseChargePurchaseLines(purchase))
    lines.push(...(group.base < 0 ? mirror(set) : set))
  }

  const debit = sumOre(lines.map((line) => line.debit_amount))
  const credit = sumOre(lines.map((line) => line.credit_amount))
  push(signedLine(counter, 'credit', roundOre(debit - credit), PAYABLE_KINDS.has(kind) ? 'Att betala till den som la ut' : 'Betalt med företagskort'))

  const balance = lineBalance(lines)
  if (!balance.balanced) {
    return { lines: [], problems: [{ code: 'amounts_mismatch', params: { debit: balance.totalDebit, credit: balance.totalCredit } }], deductibleVat: 0 }
  }
  return { lines, problems: [], deductibleVat, ...(representation?.plan ? { representation: representation.plan } : {}) }
}

/** The longest verifikat text. */
const DESCRIPTION_MAX = 200

/**
 * The verifikat text: what, who, and from which system. At most 200
 * characters; a long note is shortened, never the system it came from.
 */
export function spendItemDescription(expense: SpendExpenseModel, providerName: string): string {
  const what = expense.merchant?.name ? `${spendKindLabel(expense.kind)} ${expense.merchant.name}` : spendKindLabel(expense.kind)
  const who = expense.person?.name ? ` (${expense.person.name})` : ''
  const note = expense.note ? `: ${expense.note.replace(/\s+/g, ' ').trim()}` : ''
  const source = `, ${providerName}`
  const head = `${what}${who}${note}`
  if (head.length + source.length <= DESCRIPTION_MAX) return `${head}${source}`
  return `${head.slice(0, Math.max(0, DESCRIPTION_MAX - source.length))}${source}`.slice(0, DESCRIPTION_MAX)
}

/** How the representation VAT was split, as the verifikat says it: the head count, the part deducted and why. */
function representationNote(participants: number, deduction: NonNullable<SpendRepresentationPlan['deduction']>): string {
  const kr = (amount: number) => formatCurrency(amount)
  const rest = `${kr(deduction.nonDeductibleVat)} bokförs som kostnad (ML 13 kap 24-25 §§)`
  const part = `${kr(deduction.deductibleVat)} av momsen ${kr(deduction.vat)} dras av`
  const cap = deduction.perPersonCap === null ? '' : kr(deduction.perPersonCap)
  switch (deduction.rule) {
    case 'no_participants':
      return `Representation utan angivna deltagare: ingen moms dras av, hela momsen ${kr(deduction.vat)} bokförs som kostnad`
    case 'actual':
      return `Representation, ${participants} deltagare: hela momsen ${kr(deduction.vat)} dras av`
    case 'cap_single_rate':
      return `Representation, ${participants} deltagare: ${part}, högst ${cap} per person, och ${rest}`
    case 'schablon_mixed':
      return `Representation, ${participants} deltagare: ${part}, schablonen ${cap} per person för mat och dryck, och ${rest}`
    case 'proportional_mixed':
      return `Representation, ${participants} deltagare: ${part}, momsen på ${REPRESENTATION_BASE_PER_PERSON} kr per person fördelad på momssatserna, och ${rest}`
  }
}

/** The longest verifikat notes, as every door that writes them takes them. */
export const SPEND_NOTES_MAX = 2000

/** The verifikat notes in full, before they are held to SPEND_NOTES_MAX. */
function verifikatNotes(expense: SpendExpenseModel, providerName: string, representation?: SpendRepresentationPlan): string {
  const parts: string[] = []
  if (expense.reference) parts.push(`${providerName} ${expense.reference}`)
  if (expense.original) parts.push(`Ursprungligt belopp ${expense.original.amount} ${expense.original.currency}`)
  const split = representation?.deduction && representation.participants !== null ? representationNote(representation.participants, representation.deduction) : null
  if (split) parts.push(split)
  const purpose = split ? expense.note?.replace(/\s+/g, ' ').trim() : null
  if (purpose) parts.push(`Syfte: ${purpose}`)
  // Representation names everyone its head count rests on; other expenses the attendees as sent.
  const names = split ? representation!.namedParticipants : expense.attendees.map((a) => (a.company ? `${a.name} (${a.company})` : a.name))
  if (names.length > 0) parts.push(`Deltagare: ${names.join(', ')}`)
  if (expense.files.length === 0) parts.push('Inget kvitto från utgiftsplattformen.')
  return parts.join('. ')
}

/**
 * The verifikat notes: the provider's reference, the original currency, the
 * attendees. Representation also says how its VAT was split and its purpose
 * (the note, which the verifikat text may shorten), ahead of the names so a
 * long list never cuts them, and names everyone its head count rests on (the
 * attendees, the names a person added, the card holder when counted). Its
 * notes are never cut: representation whose names do not fit is held
 * (namesFit). Other notes are cut at SPEND_NOTES_MAX.
 */
export function spendItemNotes(expense: SpendExpenseModel, providerName: string, representation?: SpendRepresentationPlan): string {
  return verifikatNotes(expense, providerName, representation).slice(0, SPEND_NOTES_MAX)
}
