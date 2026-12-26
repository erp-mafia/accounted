/**
 * What a company on kontantmetoden still has to book under that method: the
 * sales and purchases a move to faktureringsmetoden would leave unbooked or in
 * the wrong year. Read by the check on the setting
 * (lib/company/accounting-method-change.ts).
 *
 * The books follow the setting as it is today, and two things only a company
 * on kontantmetoden can book:
 *
 *  - the cut-off of a year that has ended and is still open. An invoice unpaid
 *    at the year's end and paid after it was booked by its payment, in the new
 *    year. The sale or purchase and its moms belong to the old one (BFL 5 kap
 *    2 §; ML 2023:200 7 kap. 16 §), and the cut-off is what moves them there;
 *  - Skatteverket's share of a ROT/RUT invoice the customer has paid. The
 *    payment booked the customer's share, and the payout, or the cut-off of a
 *    year that ended first, books the rest
 *    (lib/invoices/rot-rut-payout-recognition.ts). After the move the payout
 *    credits 1513, which nothing has debited.
 *
 * Positive evidence only, from the cut-off's own assessment: a posted verifikat
 * that booked the sale or purchase at its payment. A setting that was wrong
 * from the start leaves none for the imported history, whose sales sit on
 * imported verifikat, so it can still be corrected although the assessment
 * would call that year incomplete.
 *
 * Reads only.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { EntityType } from '@/types'
import { isResultatkonto, isRevenueAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import { hasEnded } from '@/lib/dates/iso'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import {
  assessKontantmetodCutoff,
  isCorrectionKeepableAccount,
  type PaidBeforePostingManual,
} from './kontantmetod-cutoff'

/** An ended year, still open, whose cut-off is left to book. */
export interface PendingCutoffYear {
  fiscalPeriodId: string
  fiscalYear: string | null
  periodEnd: string
  /** The invoices only its cut-off can book right, by number. */
  references: string[]
}

export interface LeftToBookUnderKontantmetoden {
  cutoffYears: PendingCutoffYear[]
  /** Invoices paid in the running year that wait for Skatteverket's payout, by number. */
  deductionShares: string[]
}

/**
 * Whether the account shows that a payment booked the sale or purchase: its
 * moms, its revenue or its cost. A bank fee or an öre difference is part of
 * any payment (isCorrectionKeepableAccount), and so is a cost on a customer's,
 * such as a card or factoring fee.
 */
function holdsSaleOrPurchase(side: PaidBeforePostingManual['side'], account: string): boolean {
  if (isCorrectionKeepableAccount(account)) return false
  return side === 'supplier' || isRevenueAccount(account) || !isResultatkonto(account)
}

/**
 * The verifikat, among payments the cut-off cannot correct by itself, that
 * booked the sale or purchase. One that cleared the reskontra beside a bank
 * fee did not.
 */
async function bookedAtPayment(
  supabase: SupabaseClient,
  payments: readonly PaidBeforePostingManual[],
): Promise<PaidBeforePostingManual[]> {
  const generated = payments.filter((p) => p.reason === 'shared_verifikat')
  const others = payments.filter((p) => p.reason === 'not_generated_cash_entry' && p.entryId)
  if (others.length === 0) return generated
  const { data, error } = await readInSlices<{ journal_entry_id: string; account_number: string }>(
    [...new Set(others.map((p) => p.entryId!))],
    (slice) => supabase.from('journal_entry_lines').select('journal_entry_id, account_number').in('journal_entry_id', slice),
  )
  if (error) throw new Error(error.message)
  const accounts = new Map<string, string[]>()
  for (const line of data) {
    accounts.set(line.journal_entry_id, [...(accounts.get(line.journal_entry_id) ?? []), line.account_number])
  }
  return [
    ...generated,
    ...others.filter((p) =>
      (accounts.get(p.entryId!) ?? []).some((account) => holdsSaleOrPurchase(p.side, account))),
  ]
}

export async function leftToBookUnderKontantmetoden(
  supabase: SupabaseClient,
  companyId: string,
  entityType: EntityType,
  today: string,
): Promise<LeftToBookUnderKontantmetoden> {
  const { data, error } = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end')
    .eq('company_id', companyId)
    .eq('is_closed', false)
    .lte('period_start', today)
    .order('period_start', { ascending: true })
  if (error) throw new Error(error.message)

  const cutoffYears: PendingCutoffYear[] = []
  const deductionShares: string[] = []
  for (const period of (data ?? []) as Array<{ id: string; name: string | null; period_start: string; period_end: string }>) {
    const ended = hasEnded(period.period_end, today)
    // The running year is read as if it ended today: what its cut-off would
    // carry of Skatteverket's shares is what no payout has booked yet.
    const assessment = await assessKontantmetodCutoff(
      supabase,
      companyId,
      { ...period, period_end: ended ? period.period_end : today },
      null,
      entityType,
    )
    // An aggregate cut-off from before one verifikat per invoice is posted already.
    if (assessment.mode === 'legacy') continue
    const { collection } = assessment
    const shares = collection.carries.filter((doc) => doc.side === 'customer' && doc.deductionShare).map((doc) => doc.reference)
    if (!ended) {
      deductionShares.push(...shares)
      continue
    }
    const paidAfter = [
      ...collection.paidBeforePosting,
      ...(await bookedAtPayment(supabase, collection.paidBeforePostingManual)),
    ].map((payment) => payment.reference)
    const references = [...new Set([...paidAfter, ...shares])]
    if (references.length > 0) {
      cutoffYears.push({ fiscalPeriodId: period.id, fiscalYear: period.name, periodEnd: period.period_end, references })
    }
  }
  return { cutoffYears, deductionShares }
}
