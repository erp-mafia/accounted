import type { SupabaseClient } from '@supabase/supabase-js'
import type { BookingTemplateAmountMode, BookingTemplateLibrary, BookingTemplateLibraryLine, VatTreatment } from '@/types'
import type { BookingTemplate } from '@/lib/bookkeeping/booking-templates'
import type { FormLine } from '@/components/bookkeeping/JournalEntryForm'
import {
  fiktivOutputVatRate,
  getVatRate,
  isBasisOffsetAccount,
  isImportBasisAccount,
  isReverseChargeBasisAccount,
  isReverseChargeVatAccount,
  outputVatTreatmentOfAccount,
  RC_BASIS_OFFSET_ACCOUNT,
  vatAccountNature,
} from '@/lib/bookkeeping/vat-entries'
import { rcBasisAccountRate } from '@/lib/reports/vat-filing-gate'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { mergeDimensionBags } from '@/lib/bookkeeping/dimension-bag'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { formatAmountInput, roundOre } from '@/lib/money'
import { grossVat, netVat, splitGrossVat, treatmentForRate } from '@/lib/bookkeeping/gross-split'
import {
  resolveSkattekontoAccount,
  templateSkattekontoAccount,
  templateTouchesSkattekonto,
  type SkattekontoLedgerAccount,
} from '@/lib/skatteverket/skattekonto-account'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'

/**
 * Prefix for library template ids when they are mapped into the
 * static BookingTemplate shape used by the transaction picker.
 */
export const LIBRARY_TEMPLATE_PREFIX = 'library:'
export function isLibraryTemplateId(id: string): boolean { return id.startsWith(LIBRARY_TEMPLATE_PREFIX) }

/** Whether a library template's lines name the skattekonto (1630). */
export function libraryLinesTouchSkattekonto(lines: ReadonlyArray<BookingTemplateLibraryLine> | null | undefined): boolean {
  return templateTouchesSkattekonto((lines ?? []).map((l) => l.account))
}

/**
 * A system library template (a pack: "Insättning skattekonto", "Momsbetalning
 * via skattekonto", F-skatt, AGI) names the skattekonto as 1630; for a
 * company that runs its skattekonto on 2012 it books 2012 (PH 175). Applied
 * where a company reads or books a system template; a company's own template
 * keeps the accounts its author wrote.
 */
export function libraryLinesForSkattekonto(
  lines: BookingTemplateLibraryLine[],
  skattekontoAccount: SkattekontoLedgerAccount | undefined,
): BookingTemplateLibraryLine[] {
  if (!skattekontoAccount || !libraryLinesTouchSkattekonto(lines)) return lines
  return lines.map((l) => ({ ...l, account: templateSkattekontoAccount(l.account, skattekontoAccount) }))
}

/**
 * libraryLinesForSkattekonto with this company's skattekonto account, read
 * (resolveSkattekontoAccount, which throws when it cannot be read) only when
 * the lines name the skattekonto; any other lines come back as they are.
 */
export async function libraryLinesForCompanySkattekonto(
  supabase: SupabaseClient,
  companyId: string,
  lines: BookingTemplateLibraryLine[],
): Promise<BookingTemplateLibraryLine[]> {
  return libraryLinesTouchSkattekonto(lines)
    ? libraryLinesForSkattekonto(lines, await resolveSkattekontoAccount(supabase, companyId))
    : lines
}

/** Looks up an account's name in the company's chart; undefined when it has none. */
export type TemplateAccountName = (account: string) => string | undefined

/**
 * Whether a template takes an amount typed on each line when it is used
 * (amount_mode 'per_line') instead of one total split by the lines' shares.
 * A row without the column, and every system template, is a ratio template.
 */
export function isPerLineTemplate(template: { amount_mode?: BookingTemplateAmountMode | null }): boolean {
  return template.amount_mode === 'per_line'
}

/**
 * A template line's text as it is booked and shown: its own label, or the
 * account's name from the company's chart when the line was saved without
 * one; empty when neither is known.
 */
export function templateLineLabel(
  line: Pick<BookingTemplateLibraryLine, 'account' | 'label'>,
  accountName?: TemplateAccountName,
): string {
  const own = String(line.label ?? '')
  return own.trim() ? own : accountName?.(line.account)?.trim() || ''
}

/**
 * The momssats a template's moms line books at: the rate set on the line, or,
 * when it has none, the rate its account is for (2611 is 25 %, 2621 12 %,
 * 2631 6 %, read by outputVatTreatmentOfAccount). Undefined for an account
 * that is for no one rate, such as 2641.
 */
export function templateLineVatRate(line: Pick<BookingTemplateLibraryLine, 'account' | 'vat_rate'>): number | undefined {
  if (typeof line.vat_rate === 'number') return line.vat_rate
  const treatment = outputVatTreatmentOfAccount(line.account)
  return treatment ? getVatRate(treatment) : undefined
}

/** The rate the template editor starts a moms line on when its account is for no one rate. */
export const DEFAULT_TEMPLATE_VAT_RATE = 0.25

/**
 * Another account on a line in the template editor. A moms line whose rate
 * follows its account (none set, or exactly the old account's own rate)
 * follows the new one, so 2611 at 25 % changed to 2621 is 12 %; a rate that
 * differs from the old account's was chosen and stays.
 */
export function withTemplateLineAccount(
  line: BookingTemplateLibraryLine,
  account: string,
): BookingTemplateLibraryLine {
  if (line.type !== 'vat') return { ...line, account }
  const followsAccount = line.vat_rate === undefined || line.vat_rate === templateLineVatRate({ account: line.account })
  if (!followsAccount) return { ...line, account }
  const { vat_rate: _followedRate, ...rest } = line
  return { ...rest, account }
}

/**
 * The lines as the template editor saves them: a moms line without a rate
 * gets the one its account is for, else DEFAULT_TEMPLATE_VAT_RATE, which is
 * what the editor showed; a per-line template's lines carry no shares, since
 * its amounts are typed on each line when it is used.
 */
export function templateLinesToSave(
  lines: readonly BookingTemplateLibraryLine[],
  mode: BookingTemplateAmountMode,
): BookingTemplateLibraryLine[] {
  return lines.map((line) => {
    const rated: BookingTemplateLibraryLine =
      line.type === 'vat' && line.vat_rate === undefined
        ? { ...line, vat_rate: templateLineVatRate(line) ?? DEFAULT_TEMPLATE_VAT_RATE }
        : line
    if (mode !== 'per_line') return rated
    const { ratio: _ratio, ...withoutShare } = rated
    return withoutShare
  })
}

/** One template line as a form line with the amount on its side; a business line keeps its dimensions bag. */
function templateFormLine(
  line: BookingTemplateLibraryLine,
  amountInput: string,
  accountName: TemplateAccountName | undefined,
): FormLine {
  const formLine: FormLine = {
    account_number: line.account,
    debit_amount: line.side === 'debit' ? amountInput : '',
    credit_amount: line.side === 'credit' ? amountInput : '',
    line_description: templateLineLabel(line, accountName),
  }
  const dimensions = line.type === 'business' ? mergeDimensionBags(null, line.dimensions) : undefined
  return dimensions ? { ...formLine, dimensions } : formLine
}

/**
 * A per-line template's lines as form lines: every line with its account,
 * text and dimensions and no amount, to be typed line by line. Lines left
 * without an amount are not booked (checkTemplateLines), and the verifikat
 * books only once debit and credit agree. One form line per template line,
 * in order.
 */
export function perLineTemplateFormLines(
  lines: readonly BookingTemplateLibraryLine[],
  accountName?: TemplateAccountName,
): FormLine[] {
  return lines.map((line) => templateFormLine(line, '', accountName))
}

/**
 * The form lines a library template starts a verifikat with: a per-line
 * template's lines without amounts (perLineTemplateFormLines), a ratio
 * template's lines computed from the total (applyTemplate).
 */
export function templateFormLines(
  template: Pick<BookingTemplateLibrary, 'lines' | 'amount_mode'>,
  totalAmount: number,
  accountName?: TemplateAccountName,
): FormLine[] {
  return isPerLineTemplate(template)
    ? perLineTemplateFormLines(template.lines, accountName)
    : applyTemplate(template.lines, totalAmount, accountName)
}

/**
 * Convert a template's line pattern + total amount into form lines
 * ready for the JournalEntryForm.
 *
 * The algorithm:
 *   1. VAT lines on ordinary accounts: amount = totalAmount × vat_rate / (1 + vat_rate)
 *      (the total is VAT-inclusive; the VAT is extracted out of it)
 *   2. VAT lines on fiktiv-moms accounts (reverse charge/import, 2614 etc.):
 *      amount = totalAmount × vat_rate. Under omvänd skattskyldighet the
 *      supplier charged no VAT, so the total IS the beskattningsunderlag and
 *      the self-assessed VAT goes on top, netting to zero across the
 *      offsetting 2645/2614 pair. Extracting rate/(1+rate) here understates
 *      Ruta 30-32 and Ruta 48 by rate/(1+rate) (25% became 20%).
 *   3. Settlement lines: amount = totalAmount (the full payment)
 *   4. Business lines: amount = totalAmount × ratio (cost/revenue net of VAT handled separately)
 *   5. A mall with one cost/revenue line (templateShareLines) whose only moms
 *      line is on an ordinary moms account (utgående 261x-263x or ingående
 *      264x, not reverse charge) and on the same side, with no reverse-charge or import
 *      basis account in it, whose share is unset, 1 or the net's share, and
 *      whose other lines carry the gross on the other side (so the verifikat
 *      balances with it), books the cost/revenue line at the net of the gross split
 *      (splitGrossVat): the total less the VAT the moms line takes out of it.
 *      The mall editor shows no share on a lone line, so at total × 1 the
 *      verifikat was short by exactly the VAT; and a share for 12 % or 6 %
 *      (0.892857) cannot be typed to the öre. Any other shape keeps
 *      total × ratio, so a mistake in another line (input moms on a credit
 *      line, 2641 beside reverse charge, two rates taken out of one total,
 *      a share that leaves a part without moms) still shows as a verifikat
 *      that does not balance.
 *   6. Business lines: the line's dimensions bag, when it has one, is copied
 *      onto the form line. A settlement or VAT line never gets one.
 *
 * A VAT line's rate is the one set on it, else the rate its account is for
 * (templateLineVatRate). A line's text is its label, else the account's name
 * (templateLineLabel, from `accountName` when the caller has the chart).
 *
 * For simple two-line templates (no VAT), the ratio is typically 1.0
 * on both sides and totalAmount is used directly.
 */
export function applyTemplate(
  lines: BookingTemplateLibraryLine[],
  totalAmount: number,
  accountName?: TemplateAccountName,
): FormLine[] {
  const amounts = lines.map((line) => {
    const vatRate = line.type === 'vat' ? templateLineVatRate(line) : undefined

    if (line.type === 'vat' && vatRate) {
      return isReverseChargeVatAccount(line.account)
        ? // Self-assessed VAT on top of the base (the total)
          netVat(totalAmount, vatRate)
        : // VAT extracted from the total inclusive amount
          grossVat(totalAmount, vatRate)
    }
    // Settlement and business lines: use ratio (default 1.0)
    return roundOre(totalAmount * (line.ratio ?? 1))
  })

  const formLines = (lineAmounts: number[]) =>
    lines.map((line, i) => templateFormLine(line, formatAmountInput(lineAmounts[i], '.'), accountName))

  // One cost/revenue line beside one ordinary moms line books the net (step 5).
  const shares = templateShareLines(lines)
  // Every moms line counts: one without a rate books total × share like a
  // business line, and the net beside it would unbalance a mall that balanced.
  const moms = lines.filter((line) => line.type === 'vat')
  const rate = moms.length === 1 ? (templateLineVatRate(moms[0]) ?? 0) : 0
  const share = shares[0]?.ratio
  if (
    shares.length === 1 &&
    rate > 0 &&
    // A moms line on an account that holds no ordinary moms (5710, 2650) is a
    // mistake the unbalanced verifikat must keep showing.
    vatAccountNature(moms[0].account) !== null &&
    !isReverseChargeVatAccount(moms[0].account) &&
    moms[0].side === shares[0].side &&
    !lines.some((line) => isReverseChargeBasisAccount(line.account) || isImportBasisAccount(line.account) || isBasisOffsetAccount(line.account)) &&
    // Unset or 1 is the editor's hidden default; the net's share of the gross,
    // as a mall saved from a balanced verifikat stores it to four decimals, is
    // the other. Any other share, 0.8001 at 25 % too, records a part without
    // moms, which the full rate's moms would overstate.
    (share === undefined || share === 1 || Math.round(share * 10000) === Math.round((1 - rate / (1 + rate)) * 10000))
  ) {
    const net = [...amounts]
    net[lines.indexOf(shares[0])] = splitGrossVat(totalAmount, rate).net
    // Only where the lines across carry the gross: a mall whose payment is
    // total × 1.2 (the total is the net) balanced at total × share and keeps it.
    const withNet = formLines(net)
    if (lineBalance(withNet).difference === 0) return withNet
  }

  return formLines(amounts)
}

/**
 * Scope label for displaying where a template comes from.
 */
export function getTemplateScope(template: {
  is_system: boolean
  team_id: string | null
  company_id: string | null
}): 'system' | 'team' | 'company' {
  if (template.is_system) return 'system'
  if (template.team_id) return 'team'
  return 'company'
}

/**
 * The lines without their dimensions: how a team template is stored and
 * edited. A dimension tag is one company's own cost centre or project code,
 * and a team template is booked by every company of the team, so it carries
 * none.
 */
export function linesWithoutDimensions<L extends { dimensions?: unknown }>(
  lines: readonly L[],
): Array<Omit<L, 'dimensions'>> {
  return lines.map(({ dimensions: _dimensions, ...line }) => line)
}

/**
 * Convert a user-created library template to the BookingTemplate shape the
 * transaction TemplatePicker consumes.
 *
 * Only simple shapes (one business line + one settlement line, optionally
 * one VAT line) are returned: complex multi-account templates cannot be
 * expressed as a single debit/credit pair and must be applied via the full
 * journal entry form instead.
 *
 * The id is prefixed with "library:" so downstream code can recognise a
 * library template and look it up through the library APIs rather than the
 * static registry.
 */
export function convertLibraryToBookingTemplate(
  lib: BookingTemplateLibrary,
): BookingTemplate | null {
  if (!Array.isArray(lib.lines)) return null
  // A per-line template has no total to take from a bank row: it is used
  // through the journal-entry form, where each line gets its own amount.
  if (isPerLineTemplate(lib)) return null

  const business = lib.lines.filter((l) => l.type === 'business')
  const settlement = lib.lines.filter((l) => l.type === 'settlement')
  const vat = lib.lines.filter((l) => l.type === 'vat')

  if (business.length !== 1 || settlement.length !== 1) return null
  if (business[0].side === settlement[0].side) return null

  const debitLine = business[0].side === 'debit' ? business[0] : settlement[0]
  const creditLine = business[0].side === 'credit' ? business[0] : settlement[0]

  const direction: 'expense' | 'income' = business[0].side === 'debit' ? 'expense' : 'income'

  let vatTreatment: VatTreatment | null = null
  let vatRate = 0
  if (vat.length > 0) {
    const rated = vat.map((v) => ({ side: v.side, rate: templateLineVatRate(v) }))
    const inputVat = rated.find((v) => v.side === 'debit' && v.rate)
      ?? rated.find((v) => v.rate)
    if (inputVat?.rate) {
      const treatment = treatmentForRate(inputVat.rate)
      if (treatment) {
        vatTreatment = treatment
        vatRate = inputVat.rate
      }
    }
    // Reverse-charge is recognised by the presence of 2614/2624/2634 (fictitious output VAT)
    if (vat.some((v) => v.account === '2614' || v.account === '2624' || v.account === '2634')) {
      vatTreatment = 'reverse_charge'
    }
  }

  return {
    id: `${LIBRARY_TEMPLATE_PREFIX}${lib.id}`,
    name_sv: lib.name,
    name_en: lib.name,
    group: 'financial',
    direction,
    entity_applicability: lib.entity_type ?? 'all',
    debit_account: debitLine.account,
    credit_account: creditLine.account,
    vat_treatment: vatTreatment,
    vat_rate: vatRate,
    deductibility: 'full',
    special_rules_sv: lib.description || undefined,
    mcc_codes: [],
    keywords: [],
    risk_level: 'NONE',
    requires_review: false,
    impact_score: 0,
    auto_match_confidence: 0,
    default_private: false,
    fallback_category: direction === 'expense' ? 'expense_other' : 'income_services',
    description_sv: lib.description || '',
    common: false,
  }
}

// ---------------------------------------------------------------------------
// Deriving a template from a concrete booking
// ---------------------------------------------------------------------------

/** A single concrete booking row, as produced by the manual-booking forms
 *  (BookDirectlyDialog / JournalEntryForm). Amounts are strings straight from
 *  the inputs; either debit or credit is set, not both. */
export interface BookingRowInput {
  account_number: string
  debit_amount: string
  credit_amount: string
  /** The row's dimensions bag; kept on derived business lines only. */
  dimensions?: Record<string, string>
}

/** A line as the basis pair rule reads it: a booked amount, or a mall line's share. */
interface PairLine {
  account: string
  side: 'debit' | 'credit'
  amount: number
}

/** The most units (basis accounts, or basis lines) whose combinations basisPairLegs tries. */
const MAX_PAIR_SUBSET_UNITS = 10

/**
 * The legs of the basis pairs among a booking's lines, by index. A pair is
 * booked beside the user's own cost line (45xx D / 4598 K, as a momskod
 * generates it): the basis on a reverse-charge (rutor 20-24) or import
 * (4545-4547, ruta 50) basis account, and the offset that balances it on the
 * other side, BAS 4598 or a chart's own 4599 (isBasisOffsetAccount). It nets
 * to zero and is no part of the payment: never the total, the settlement leg
 * or one of the shares the cost is split by.
 *
 * An offset pairs with one basis line of its amount, the nearest in row order
 * (a pair is booked side by side, and a share typed on another line of a mall
 * does not take its place). An offset left then pairs with the basis lines
 * left across from it that add up to it (one offset for a basis split by
 * rate), and the offsets left on a side together the same way (several
 * offsets for one basis): every such line, else every line on some of their
 * accounts, else, among a few lines, some of them. A line that balances
 * nothing is an ordinary line: a cost booked straight on a basis account, or
 * a chart's own 4590 for costs to re-invoice. `same` says whether two amounts
 * agree, given how many lines were added up to get them.
 */
function basisPairLegs(
  lines: readonly PairLine[],
  same: (a: number, b: number, terms: number) => boolean,
): Set<number> {
  const legs = new Set<number>()
  const isBasis = (account: string) => isReverseChargeBasisAccount(account) || isImportBasisAccount(account)
  const basisAgainst = (side: PairLine['side']) =>
    lines.flatMap((l, i) => (isBasis(l.account) && l.side !== side && !legs.has(i) ? [i] : []))
  const offsets = lines.flatMap((l, i) => (isBasisOffsetAccount(l.account) ? [i] : []))
  for (const o of offsets) {
    const nearest = basisAgainst(lines[o].side)
      .filter((i) => same(lines[i].amount, lines[o].amount, 2))
      .sort((a, b) => Math.abs(a - o) - Math.abs(b - o) || a - b)[0]
    if (nearest !== undefined) legs.add(o).add(nearest)
  }
  const sum = (indices: readonly number[]) => indices.reduce((s, i) => s + lines[i].amount, 0)
  const balancing = (offs: readonly number[], candidates: readonly number[]): readonly number[] | undefined => {
    const balances = (subset: readonly number[]) => same(sum(subset), sum(offs), offs.length + subset.length)
    if (candidates.length === 0) return undefined
    if (balances(candidates)) return candidates
    const byAccount = new Map<string, number[]>()
    for (const i of candidates) byAccount.set(lines[i].account, [...(byAccount.get(lines[i].account) ?? []), i])
    for (const units of [[...byAccount.values()], candidates.map((i) => [i])]) {
      if (units.length > MAX_PAIR_SUBSET_UNITS) continue
      for (let mask = 1; mask < (1 << units.length) - 1; mask++) {
        const subset = units.filter((_, k) => mask & (1 << k)).flat()
        if (balances(subset)) return subset
      }
    }
    return undefined
  }
  const pair = (offs: readonly number[], side: PairLine['side']) => {
    const basis = balancing(offs, basisAgainst(side))
    for (const i of basis ? [...offs, ...basis] : []) legs.add(i)
  }
  for (const side of ['debit', 'credit'] as const) {
    const leftOn = () => offsets.filter((o) => !legs.has(o) && lines[o].side === side)
    for (const o of leftOn()) pair([o], side)
    const left = leftOn()
    if (left.length > 1) pair(left, side)
  }
  // BAS keeps nothing but the offset on 4598, so one that balances no basis
  // (legs a few öre apart, a mall line with its share unset) is read as main
  // always read it: it and every reverse-charge basis line left are legs.
  if (offsets.some((o) => !legs.has(o) && lines[o].account === RC_BASIS_OFFSET_ACCOUNT)) {
    lines.forEach((l, i) => {
      if (l.account === RC_BASIS_OFFSET_ACCOUNT || isReverseChargeBasisAccount(l.account)) legs.add(i)
    })
  }
  return legs
}

/**
 * Whether two sums of a mall's shares agree. A share is stored to four
 * decimals, so each is half a unit of the fourth decimal off at most and a sum
 * of n shares n such halves; two shares of one amount are equal.
 */
const sameShare = (a: number, b: number, terms: number) => Math.abs(a - b) <= Math.max(0.0002, 0.00005 * terms)

/**
 * The cost/revenue lines whose ratios split a template's total, as the
 * template editor shows them: the business lines without a basis pair's legs.
 */
export function templateShareLines(lines: BookingTemplateLibraryLine[]): BookingTemplateLibraryLine[] {
  const legs = basisPairLegs(lines.map((l) => ({ account: l.account, side: l.side, amount: l.ratio ?? 1 })), sameShare)
  return lines.filter((l, i) => l.type === 'business' && !legs.has(i))
}

/**
 * Whether a mall's shares leave debit and credit apart, as the editor warns
 * of: the mall applied to 1 000 kr, within the krona that shares typed to
 * three decimals round away. The shares themselves need not add up to 1: a
 * pension with its särskild löneskatt (1 and 0.2426 in debit, 0.2426 in
 * credit beside the payment) balances, and cost lines beside a moms line add
 * up to the net.
 */
export function templateSharesUnbalanced(lines: BookingTemplateLibraryLine[]): boolean {
  return Math.abs(lineBalance(applyTemplate(lines, 1000)).difference) > 1
}

/** Standard Swedish VAT rates a template line can carry (matches the rate
 *  selector in the template editor). 0 = no/foreign VAT. */
const STANDARD_VAT_RATES = [0.25, 0.12, 0.06, 0] as const

/**
 * Snap a VAT line's implied rate to the nearest standard rate. For an ordinary
 * VAT line the implied rate is vatAmount / net where net = total − vatAmount
 * (the same relationship applyTemplate inverts: vat = total × rate / (1 + rate)).
 * For a fiktiv-moms line (reverse charge/import) the total IS the base, so the
 * implied rate is vatAmount / total (applyTemplate inverts: vat = total × rate).
 */
function snapVatRate(vatAmount: number, total: number, isReverseCharge: boolean): number {
  const base = isReverseCharge ? total : total - vatAmount
  const implied = base > 0 ? vatAmount / base : 0
  return STANDARD_VAT_RATES.reduce<number>(
    (best, rate) => (Math.abs(rate - implied) < Math.abs(best - implied) ? rate : best),
    0.25,
  )
}

/**
 * The rate of a fiktiv-moms leg read from the basis it was self-assessed on:
 * a reverse-charge basis line (a 45xx/44xx pair leg, or a cost line on 4531
 * and its siblings) whose amount at the account's own rate is the leg's
 * amount, to the öre. A split verifikat books the fiktiv moms on one cost
 * line's share, which the whole total misreads (150 on a 600 share of 1000
 * snapped to 12 %). Null without such a line: fiktivLegRates goes on to the
 * amounts and the output account.
 */
function fiktivRateFromBasis(
  vatAmount: number,
  rows: ReadonlyArray<{ account: string; amount: number }>,
): number | null {
  for (const row of rows) {
    const rate = rcBasisAccountRate(row.account)
    if (rate !== null && Math.abs(Math.round(netVat(row.amount, rate) * 100) - Math.round(vatAmount * 100)) <= 1) {
      return rate
    }
  }
  return null
}

/** Whether two amounts differ by at most a rounding öre, as fiktivRateFromBasis allows. */
const withinAnOre = (a: number, b: number) => Math.abs(roundOre(a - b)) <= 0.01

/**
 * The rate of each fiktiv-moms leg of a booking, by row; null for any other
 * row. A leg's own rate is the one of the basis line it was self-assessed on
 * (fiktivRateFromBasis); else the rate its amount implies against the total,
 * snapped, when applyTemplate books the leg back at that rate (the total ×
 * the rate, on top); else its output account's (fiktivOutputVatRate:
 * 2614/2624/2634, 2615/2625/2635), else that snapped rate. An input leg
 * (2645/2647, for no one rate) that offsets an output leg (on the other
 * side, the same amount within a rounding öre, each output leg once, in row
 * order) takes that leg's rate, so a pair keeps one rate and the mall
 * balances. While an input leg offsets none (part of the moms deducted, one
 * line for two rates), an output leg left without a pair keeps the snapped
 * rate: its account's rate alone would split it from the input leg it may
 * belong with.
 */
function fiktivLegRates(
  rows: ReadonlyArray<{ account: string; side: 'debit' | 'credit'; amount: number }>,
  total: number,
): Array<number | null> {
  const offsets: Array<number | null> = rows.map(() => null)
  const unpaired = rows.flatMap((row, index) => (fiktivOutputVatRate(row.account) === null ? [] : [index]))
  let inputLeft = false
  rows.forEach((row, index) => {
    if (!isReverseChargeVatAccount(row.account) || fiktivOutputVatRate(row.account) !== null) return
    const at = unpaired.findIndex((o) => rows[o].side !== row.side && withinAnOre(rows[o].amount, row.amount))
    if (at === -1) {
      inputLeft = true
      return
    }
    offsets[index] = unpaired[at]
    unpaired.splice(at, 1)
  })
  const ownRate = (index: number): number => {
    const { account, amount } = rows[index]
    const snapped = snapVatRate(amount, total, true)
    const booksBack = snapped > 0 && withinAnOre(netVat(total, snapped), amount)
    const accountRate = inputLeft && unpaired.includes(index) ? null : fiktivOutputVatRate(account)
    return fiktivRateFromBasis(amount, rows) ?? (booksBack ? snapped : accountRate ?? snapped)
  }
  return rows.map((row, index) =>
    isReverseChargeVatAccount(row.account) ? ownRate(offsets[index] ?? index) : null)
}

/**
 * Account number to name for the labels of a template derived from a booking:
 * the company's own chart first, the BAS catalogue for a standard account the
 * company has not activated yet. A company's own account (one that is not in
 * BAS) is only in its chart; read from the catalogue alone its line was
 * labelled with the bare number (crm#1821).
 */
export function templateAccountNames(
  chart: ReadonlyArray<{ account_number: string; account_name: string }>,
  catalog: ReadonlyArray<{ account_number: string; account_name: string }>,
): Record<string, string> {
  const names: Record<string, string> = {}
  for (const a of catalog) names[a.account_number] = a.account_name
  for (const a of chart) {
    if (a.account_name?.trim()) names[a.account_number] = a.account_name
  }
  return names
}

/**
 * Derive amount-parameterised template lines from a concrete, balanced set of
 * booking rows - the inverse of {@link applyTemplate}, used by "Spara som mall".
 *
 * A booking stores literal debit/credit amounts; a template stores ratios of a
 * total plus VAT rates. The mapping:
 *   - total = the larger of Σdebit / Σcredit (equal when the entry balances),
 *     excluding fiktiv-moms legs (reverse charge/import) and a basis pair
 *     (basisPairLegs: a reverse-charge or import basis and the 4598 or 4599
 *     offset that balances it): they net to zero and are no part of the
 *     payment, so counting them would inflate the total and shrink every
 *     derived business ratio. A verifikat that is the pair alone, beside its
 *     fiktiv moms at most, counts the pair
 *   - a 26xx line → a VAT line. Moms on a base (less than the total) on an
 *     account for one rate (2611 is 25 %, 2621 12 %, 2631 6 %:
 *     templateLineVatRate) takes that rate, as the template editor saves such
 *     a line: read off the amounts, each moms line of a verifikat with two
 *     rates (a dagskassa at 6 % and 12 %) was measured against the whole total
 *     and missed. A fiktiv-moms leg takes the rate of the basis line it was
 *     self-assessed on when the booking has one, else the rate its amount
 *     implies when that books the leg back, else its output account's rate,
 *     and an input leg the rate of the output leg it offsets
 *     (fiktivLegRates): read off the amounts alone, a verifikat typed with
 *     one amount on every line missed. Otherwise, on an account for no one
 *     rate (2641) and on a line that carries the whole total, the rate its
 *     amount implies against the total, snapped to the nearest standard rate
 *   - the non-VAT line closest to the total → the settlement leg (the bank /
 *     counter account), ratio 1; on a tie the bank or cash line (BAS 19xx)
 *   - every other non-VAT line → a business (cost/revenue) line, ratio = amount/total,
 *     with the row's dimensions bag when it has one; a VAT or settlement
 *     line carries none
 *
 * Which non-VAT leg is tagged settlement vs business does not change the
 * accounts: a template books its literal accounts regardless of the tag (see
 * the "blind to business/settlement tagging" regression), and on a bank
 * transaction only its bank line moves to the transaction's ledger
 * (templateBankLeg). The classification is a best-effort starting point that
 * the user reviews and can re-tag in the editor before saving.
 *
 * Rows without a 4-digit account or with no amount are dropped. Returns [] when
 * fewer than two usable lines remain or the total is non-positive.
 */
export function deriveTemplateLinesFromBooking(
  rows: BookingRowInput[],
  accountNames: Record<string, string> = {},
): BookingTemplateLibraryLine[] {
  const parsed = rows
    .map((row) => {
      const account = row.account_number.trim()
      const debit = Math.abs(parseFloat(row.debit_amount) || 0)
      const credit = Math.abs(parseFloat(row.credit_amount) || 0)
      const side: 'debit' | 'credit' = debit >= credit ? 'debit' : 'credit'
      return { account, side, amount: Math.max(debit, credit), dimensions: mergeDimensionBags(null, row.dimensions) }
    })
    .filter((row) => ACCOUNT_NUMBER_RE.test(row.account) && row.amount > 0)

  if (parsed.length < 2) return []

  // A basis pair nets to zero as well: counted, it doubled the total and
  // halved every ratio (crm#1096). A verifikat that is the pair alone, beside
  // its fiktiv moms at most (import moms booked on its own), has no payment
  // to leave it out of: its legs are then the lines that carry the total.
  const totalLeaving = (legs: ReadonlySet<number>) => {
    const counts = (r: { account: string }, i: number) => !isReverseChargeVatAccount(r.account) && !legs.has(i)
    const sumDebit = parsed.reduce((s, r, i) => (r.side === 'debit' && counts(r, i) ? s + r.amount : s), 0)
    const sumCredit = parsed.reduce((s, r, i) => (r.side === 'credit' && counts(r, i) ? s + r.amount : s), 0)
    return roundOre(Math.max(sumDebit, sumCredit))
  }
  const pairLegs = basisPairLegs(parsed, withinAnOre)
  const withoutPair = totalLeaving(pairLegs)
  const legs: ReadonlySet<number> = withoutPair > 0 ? pairLegs : new Set()
  const total = withoutPair > 0 ? withoutPair : totalLeaving(legs)
  if (total <= 0) return []

  const isVat = (account: string) => account.startsWith('26')

  // Pick the settlement leg among the non-VAT lines: the one closest to the
  // total, which it takes in full (ratio 1). Equal distances prefer a bank or
  // cash line (BAS 19xx), where the money moved, then a credit leg, then the
  // later row. Without the bank preference 1930 D / 1580 K at one amount
  // tagged the receivable "Betalning" (crm#1321).
  let settlementIndex = -1
  let bestDistance = Infinity
  let bestIsCredit = false
  let bestIsCash = false
  parsed.forEach((row, index) => {
    if (isVat(row.account) || legs.has(index)) return
    const distance = Math.abs(row.amount - total)
    const isCash = isCashLedger(row.account)
    const isCredit = row.side === 'credit'
    const closer = distance < bestDistance - 0.005
    const tie = Math.abs(distance - bestDistance) <= 0.005
    const tieWins = tie && (isCash !== bestIsCash ? isCash : isCredit || !bestIsCredit)
    if (settlementIndex === -1 || closer || tieWins) {
      settlementIndex = index
      bestDistance = distance
      bestIsCredit = isCredit
      bestIsCash = isCash
    }
  })

  const label = (account: string) => accountNames[account]?.trim() || account
  const fiktivRates = fiktivLegRates(parsed, total)

  return parsed.map((row, index) => {
    if (isVat(row.account)) {
      const isFiktiv = isReverseChargeVatAccount(row.account)
      // A moms line that carries the whole total is no moms on a base: it
      // moves a moms balance (vilande to ordinary moms, onto the
      // skattekonto). It keeps the 0 % it snaps to, which books the whole total.
      const onBase = total - row.amount > 0.005
      return {
        account: row.account,
        label: label(row.account),
        side: row.side,
        type: 'vat',
        vat_rate: (onBase ? templateLineVatRate({ account: row.account }) : undefined)
          ?? (isFiktiv ? fiktivRates[index] : null)
          ?? snapVatRate(row.amount, total, isFiktiv),
      }
    }
    if (index === settlementIndex) {
      return { account: row.account, label: label(row.account), side: row.side, type: 'settlement', ratio: 1 }
    }
    return {
      account: row.account,
      label: label(row.account),
      side: row.side,
      type: 'business',
      ratio: Math.round((row.amount / total) * 10000) / 10000,
      ...(row.dimensions ? { dimensions: row.dimensions } : {}),
    }
  })
}
