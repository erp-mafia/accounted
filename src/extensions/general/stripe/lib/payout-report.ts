import type Stripe from 'stripe'
import { roundOre } from '@/lib/money'
import type { PayoutReportModel } from '@/lib/webshop-orders/payout-report-underlag'
import { describeBalanceTxn, isoDate, withheldTaxOf, type BalanceTxnLike } from './transaction-sync'

/**
 * What a Stripe payout is made of, as Stripe's own payout reconciliation
 * states it: every payment, refund and fee in the payout, and that they add
 * up to it. payout-reports.ts archives it as the payout's underlag; the PDF
 * is lib/webshop-orders/payout-report-underlag.tsx.
 */

/** The part of a Stripe payout the report states. */
type ReportedPayout = Pick<Stripe.Payout, 'id' | 'amount' | 'currency' | 'created' | 'arrival_date' | 'balance_transaction'>

/** Lines the report lists one by one; a larger payout is listed per day and kind. */
export const MAX_LISTED = 500

const KINDS = [
  'Betalningar',
  'Återbetalningar',
  'Tvister',
  'Justeringar',
  'Stripe-avgifter',
  'Moms som Stripe redovisar',
  'Andra utbetalningar',
  'Återförda utbetalningar',
  'Övrigt',
] as const
type Kind = (typeof KINDS)[number]

function kindOf(txn: BalanceTxnLike): Kind {
  // Widened to string: live Stripe sends types the SDK union doesn't model.
  switch (txn.type as string) {
    case 'charge':
    case 'payment':
      return 'Betalningar'
    case 'refund':
    case 'refund_failure':
    case 'payment_refund':
    case 'payment_failure_refund':
    case 'payment_reversal':
      return 'Återbetalningar'
    case 'adjustment':
      // Disputes surface as adjustments; the reporting_category tells them apart.
      return (txn.reporting_category ?? '').startsWith('dispute') ? 'Tvister' : 'Justeringar'
    case 'stripe_fee':
    case 'stripe_fx_fee':
    case 'tax':
    case 'tax_fee':
      return 'Stripe-avgifter'
    case 'payout':
      // Another payout than this one: one the account made by hand since the last automatic one.
      return 'Andra utbetalningar'
    case 'payout_failure':
    case 'payout_cancel':
      return 'Återförda utbetalningar'
    default:
      return 'Övrigt'
  }
}

/** One line of the report, in Stripe's minor unit. */
interface Line {
  created: number
  kind: Kind
  text: string
  gross: number
  fee: number
}

/**
 * A balance transaction as the feed's own rows state it, in their words, so
 * the two can be matched: the tax Stripe withheld inside the fee of a Managed
 * Payments sale is no fee of Stripe's, and gets a line of its own.
 */
function linesOf(txn: BalanceTxnLike): Line[] {
  const tax = withheldTaxOf(txn)
  const text = describeBalanceTxn(txn)
  const line: Line = { created: txn.created, kind: kindOf(txn), text, gross: txn.amount, fee: txn.fee - tax }
  if (!tax) return [line]
  return [line, { ...line, kind: 'Moms som Stripe redovisar', text: `Moms som Stripe redovisar (${text})`, gross: -tax, fee: 0 }]
}

/** Sums in Stripe's minor unit, so nothing is rounded before the last step. */
interface Sum {
  count: number
  gross: number
  fee: number
}

const NOTHING: Sum = { count: 0, gross: 0, fee: 0 }

function plus(sum: Sum, line: Line): Sum {
  return { count: sum.count + 1, gross: sum.gross + line.gross, fee: sum.fee + line.fee }
}

function addTo(sums: Map<string, Sum>, key: string, line: Line): void {
  sums.set(key, plus(sums.get(key) ?? NOTHING, line))
}

/** Amounts as the report prints them: the fee as the deduction it is, so gross + fee = net. */
function printed(sum: { gross: number; fee: number }): { gross: number; fee: number; net: number } {
  return {
    gross: roundOre(sum.gross / 100),
    fee: roundOre(-sum.fee / 100),
    net: roundOre((sum.gross - sum.fee) / 100),
  }
}

/**
 * The report of one payout from the balance transactions Stripe lists for it
 * (the payout's own is among them and is left out). Null when they do not add
 * up to the payout: a report that states another sum is no underlag for it.
 *
 * Only the payout's own is left out. A payout the account made by hand since
 * the last automatic one is listed too, and took its part of the balance:
 * without it the rest adds up to more than this payout.
 */
export function buildPayoutReport(
  payout: ReportedPayout,
  txns: readonly BalanceTxnLike[],
  accountLabel: string,
): PayoutReportModel | null {
  const own = typeof payout.balance_transaction === 'string' ? payout.balance_transaction : payout.balance_transaction?.id
  const parts = txns.filter((txn) => txn.id !== own).sort((a, b) => a.created - b.created)
  if (parts.some((txn) => txn.currency.toLowerCase() !== payout.currency.toLowerCase())) return null
  const lines = parts.flatMap(linesOf)
  const total = lines.reduce(plus, NOTHING)
  if (lines.length === 0 || total.gross - total.fee !== payout.amount) return null

  const byKind = new Map<string, Sum>()
  for (const line of lines) addTo(byKind, line.kind, line)
  const perDay = lines.length > MAX_LISTED
  let rows: PayoutReportModel['rows']
  if (perDay) {
    const byDay = new Map<string, Sum>()
    for (const line of lines) addTo(byDay, `${isoDate(line.created)} ${line.kind}`, line)
    rows = [...byDay].map(([key, sum]) => ({
      date: key.slice(0, 10),
      text: `${key.slice(11)}, ${sum.count} st`,
      ...printed(sum),
    }))
  } else {
    rows = lines.map((line) => ({ date: isoDate(line.created), text: line.text, ...printed(line) }))
  }

  return {
    payoutId: payout.id,
    accountLabel,
    currency: payout.currency.toUpperCase(),
    date: isoDate(payout.created),
    arrivalDate: isoDate(payout.arrival_date),
    kinds: KINDS.flatMap((label) => {
      const sum = byKind.get(label)
      return sum ? [{ label, count: sum.count, ...printed(sum) }] : []
    }),
    rows,
    perDay,
    count: total.count,
    ...printed(total),
  }
}

/** What every report's file name starts with. */
export const PAYOUT_REPORT_NAME = 'Stripe-utbetalning_'

/** One name per payout: how a run knows that the payout's report is already archived (payout-reports.ts). */
export function payoutReportFilename(payout: Pick<ReportedPayout, 'id' | 'created'>): string {
  return `${PAYOUT_REPORT_NAME}${isoDate(payout.created)}_${payout.id}.pdf`
}
