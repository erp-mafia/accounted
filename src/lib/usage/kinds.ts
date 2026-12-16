/**
 * The priced services: each one a month includes some of (signed documents:
 * the company's first few in all), and charges a unit price for above that,
 * billed in arrears (accounted.se/priser).
 *
 * This file is the one place a price lives. The usage view, the monthly
 * statements and the invoice lines all read it, so a price change is one
 * line here.
 *
 * Prices are whole öre exkl. moms. A kind whose price is not decided has
 * `unitPriceOre: null`: it is counted and shown, never billed. A kind that is
 * always included has `unitPriceOre: 0`.
 *
 * Nothing is billed until a kind is switched on in USAGE_BILLING_KINDS
 * (billedUsageKinds below): until then the monthly statements are previews.
 * This file imports nothing, so any module may read it.
 */

/**
 * The emails a month includes for a company without the email_send
 * capability: invoices, credit notes, copies, reminders, payment
 * confirmations and payslips together. A company with it emails without a
 * limit. Enforced by lib/usage/free-email.ts; here so the screens can say it.
 */
export const FREE_EMAILS_PER_MONTH = 25

export const USAGE_KINDS = ['bank_payment', 'peppol_send', 'kivra_send', 'billo_send', 'signing', 'bank_account', 'ai_document', 'peppol_addon'] as const

export type UsageKind = (typeof USAGE_KINDS)[number]

export interface UsagePrice {
  /** What a month includes; null when the kind has no included amount (not priced yet, or always included), or is included once. */
  includedPerMonth: number | null
  /** What a company's first units include in all, never renewed by a new month (signed documents). */
  includedOnce?: number
  /** Öre exkl. moms per unit above the included amount; null when not priced yet, 0 when always included. */
  unitPriceOre: number | null
  /**
   * The unit price instead for a company whose Peppol is part of its plan
   * (peppol_access.included_in_plan); set only where the two differ
   * (unitPriceOreFor).
   */
  inPlanUnitPriceOre?: number
}

/**
 * Bank payments, Peppol sends and live bank accounts carry the prices
 * published on accounted.se/priser (2026-10-30); Kivra sends and signed
 * documents the prices set 2026-11-02, with a company's first 3 signed
 * documents included in all, not 3 a month.
 * Billo is included. An annual report's
 * signing is not counted (counters.ts), so it is always included. Documents
 * our AI read are always included, without a limit (Emil, 2026-12-16):
 * counted and shown, never stopped or billed.
 *
 * The bank payments figure is BANK_PAYMENTS_INCLUDED_PER_MONTH: written out
 * here because lib/payments/usage.ts reads this file, and a test pins the two
 * equal.
 *
 * The Peppol add-on (2026-12-07) is a monthly fee for a company whose Peppol
 * is not part of its plan (peppol_access.included_in_plan): counted as a
 * state like a live bank account, one while its Peppol is on. It covers
 * sending and receiving; the sends a month includes stay peppol_send's, the
 * same for every company. Above them a send costs 2 kr (2026-12-08), and
 * 1 kr for a company whose Peppol is part of its plan (inPlanUnitPriceOre).
 */
export const USAGE_PRICES: Readonly<Record<UsageKind, UsagePrice>> = Object.freeze({
  bank_payment: { includedPerMonth: 10, unitPriceOre: 200 },
  peppol_send: { includedPerMonth: 10, unitPriceOre: 200, inPlanUnitPriceOre: 100 },
  kivra_send: { includedPerMonth: 0, unitPriceOre: 300 },
  billo_send: { includedPerMonth: null, unitPriceOre: 0 },
  signing: { includedPerMonth: null, includedOnce: 3, unitPriceOre: 1000 },
  bank_account: { includedPerMonth: 2, unitPriceOre: 2000 },
  ai_document: { includedPerMonth: null, unitPriceOre: 0 },
  peppol_addon: { includedPerMonth: 0, unitPriceOre: 4900 },
})

/** What a kind is called on the invoice line (Swedish: the invoice is). */
export const USAGE_INVOICE_LABELS: Readonly<Record<UsageKind, string>> = Object.freeze({
  bank_payment: 'Betalningar via banken',
  peppol_send: 'Skickade e-fakturor via Peppol',
  kivra_send: 'Utskick till Kivra',
  billo_send: 'Utskick till Billo',
  signing: 'Signerade dokument med BankID',
  bank_account: 'Kopplade bankkonton',
  ai_document: 'Underlag lästa med AI',
  peppol_addon: 'E-faktura via Peppol, tillägg',
})

/** The units in a Swedish sentence ("Månadens 10 bankbetalningar som ingår är använda"). */
export const USAGE_UNITS_SV: Readonly<Record<UsageKind, string>> = Object.freeze({
  bank_payment: 'bankbetalningar',
  peppol_send: 'e-fakturor via Peppol',
  kivra_send: 'utskick till Kivra',
  billo_send: 'utskick till Billo',
  signing: 'signeringar',
  bank_account: 'kopplade bankkonton',
  ai_document: 'underlag lästa med AI',
  peppol_addon: 'Peppol-tillägg',
})

/** What turning a kind on gives, in a Swedish sentence ("Anna Berg slog på fler signeringar"). */
export const USAGE_MORE_SV: Readonly<Record<UsageKind, string>> = Object.freeze({
  bank_payment: 'fler bankbetalningar',
  peppol_send: 'fler e-fakturor via Peppol',
  kivra_send: 'utskick till Kivra',
  billo_send: 'utskick till Billo',
  signing: 'fler signeringar',
  bank_account: 'fler bankkonton',
  ai_document: 'fler underlag lästa med AI',
  peppol_addon: 'e-faktura via Peppol',
})

/**
 * The kinds whose paid action stops at the included amount until the charge
 * is open for the company: an owner or an admin of a company with a payer
 * opens it with the press that states the price, and any other member or a
 * company without a payer asks and an operator opens it (lib/usage/gate.ts
 * and requests.ts; bank payments in
 * lib/payments/allowance.ts; bank accounts where accounts are switched on;
 * the Peppol add-on in lib/invoices/peppol-plan-rule.ts, which switches
 * Peppol on only once the charge is open).
 * A kind gets a price only once its action is here: a test fails on a priced
 * kind that is not, so nothing is ever charged that nobody asked for.
 */
export const USAGE_GATED_KINDS: ReadonlySet<UsageKind> = new Set<UsageKind>(['bank_payment', 'peppol_send', 'kivra_send', 'signing', 'bank_account', 'peppol_addon'])

export function isUsageKind(value: unknown): value is UsageKind {
  return typeof value === 'string' && (USAGE_KINDS as readonly string[]).includes(value)
}

/**
 * What one company pays per unit of a kind above the included amount: the
 * kind's inPlanUnitPriceOre when the company's Peppol is part of its plan
 * and the kind has one, else unitPriceOre. A company without Peppol has it
 * as the add-on when it asks, so it reads as not in the plan.
 */
export function unitPriceOreFor(kind: UsageKind, facts: { peppolInPlan: boolean }): number | null {
  const price = USAGE_PRICES[kind]
  return facts.peppolInPlan && price.inPlanUnitPriceOre !== undefined ? price.inPlanUnitPriceOre : price.unitPriceOre
}

/** Whether the kind's price depends on the company (unitPriceOreFor), so a caller must read the company's Peppol first. */
export function priceDependsOnCompany(kind: UsageKind): boolean {
  return USAGE_PRICES[kind].inPlanUnitPriceOre !== undefined
}

/** Whether the kind has a price above zero, so it can be billed at all. */
export function isPricedKind(kind: UsageKind): boolean {
  const price = USAGE_PRICES[kind].unitPriceOre
  return price !== null && price > 0
}

/**
 * The kinds the monthly statements bill: USAGE_BILLING_KINDS, comma-separated
 * kinds, or `*` for every priced kind. Unset or empty bills nothing, so a
 * deploy alone never starts charging anyone. A listed kind without a price
 * is ignored.
 */
export function billedUsageKinds(env: Record<string, string | undefined> = process.env): Set<UsageKind> {
  const raw = env.USAGE_BILLING_KINDS?.trim()
  if (!raw) return new Set()
  const wanted = raw === '*' ? [...USAGE_KINDS] : raw.split(',').map((s) => s.trim())
  return new Set(wanted.filter(isUsageKind).filter(isPricedKind))
}

/** One kind's month for one company: what was used, what is included, and what that costs. */
export interface UsageLine {
  kind: UsageKind
  used: number
  /** What the month includes (for a kind included once, what earlier months left); null when the kind has no included amount. */
  included: number | null
  /** Units above the included amount that carry a price; 0 for an unpriced or included kind. */
  billable: number
  /** Null when not priced yet. */
  unit_price_ore: number | null
  /** billable x unit_price_ore, whole öre. */
  amount_ore: number
}

/**
 * What a month of `kind` includes for a company that used `usedBefore` units
 * in earlier months: the month's amount, or for a kind included once what
 * the earlier months left of it.
 */
export function includedThisMonth(kind: UsageKind, usedBefore: number): number | null {
  const price = USAGE_PRICES[kind]
  if (price.includedOnce !== undefined) return Math.max(0, price.includedOnce - usedBefore)
  return price.includedPerMonth
}

/**
 * The line for `used` units of a kind in a month. `includedOverride`
 * replaces the registry's included amount for one company: a bank payments
 * allowance an operator set plus bought packs, or what is left of an amount
 * included once (includedThisMonth). Without it a kind included once counts
 * the whole amount as left. `unitPriceOre` is the company's price
 * (unitPriceOreFor); without it the kind's unitPriceOre. Integer arithmetic
 * only: öre never pass through a float.
 */
export function usageLine(
  kind: UsageKind,
  used: number,
  includedOverride?: number | null,
  unitPriceOre: number | null = USAGE_PRICES[kind].unitPriceOre,
): UsageLine {
  const included = includedOverride ?? includedThisMonth(kind, 0)
  const unit = unitPriceOre
  const billable = unit ? Math.max(0, used - (included ?? 0)) : 0
  return { kind, used, included, billable, unit_price_ore: unit, amount_ore: billable * (unit ?? 0) }
}

/**
 * Kinds counted as a state at the moment of reading (live bank accounts, a
 * Peppol add-on that is on), not as events in the month: the current month
 * shows today's count, and the monthly close bills what is live when it
 * runs, the first of the next month.
 */
export const USAGE_GAUGE_KINDS: ReadonlySet<UsageKind> = new Set<UsageKind>(['bank_account', 'peppol_addon'])

/**
 * Whether the company turns the charge off with a press. Not for a kind
 * counted as a state: a connected bank account or Peppol goes on costing
 * until the account or Peppol itself is gone, so turning only the charge off
 * would leave the service running unbilled.
 */
export function canTurnUsageChargeOff(kind: UsageKind): boolean {
  return USAGE_GATED_KINDS.has(kind) && !USAGE_GAUGE_KINDS.has(kind)
}

/** "2,00 kr" for 200 öre: the invoice line's unit price, without a float. */
export function formatOre(ore: number): string {
  const kronor = Math.trunc(ore / 100)
  const rest = Math.abs(ore % 100)
  return `${kronor.toLocaleString('sv-SE')},${String(rest).padStart(2, '0')} kr`
}
