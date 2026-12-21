/**
 * What in the ledger means an aktiebolag (or ekonomisk förening) has to file
 * kontrolluppgifter on 31 January that the arbetsgivardeklaration never
 * covers, and which postings say so.
 *
 *   - Ränta to a private lender. A loan from the owner or another närstående
 *     person sits on 2393 (långfristig) or 2893 (kortfristig). The loan
 *     itself reports nothing: principal in and out is no income, and an
 *     interest-free loan has no kontrolluppgift at all. Interest paid or
 *     credited on it does (SFL 17 kap. 1-3 §§), whatever the amount: the
 *     100 kr exception of SFL 17 kap. 4 § 2 is for interest on konton, and a
 *     loan from the owner is none (Skatteverket, KU20: "Observera att uppgift
 *     om ränta av annat slag än ränta på konto alltid ska lämnas, oavsett
 *     belopp.") (swedish-daily-bookkeeping, references/skattekonto-and-owner.md, 2.4).
 *     The company books it on the 8400-8429 räntekostnader in the same
 *     verifikat as the loan account: interest added to the loan
 *     (D 84xx / K 2393), paid with an amortisation (D 2393 + D 84xx /
 *     K 1930), or accrued beside a loan movement. Interest paid in a
 *     verifikat of its own (D 84xx / K 1930) cannot be told from interest to
 *     a bank and is not counted.
 *   - Utdelning on 2898 Outtagen vinstutdelning (KU31): what was paid out, or
 *     only decided so far. KU31 belongs to the year the dividend could be
 *     drawn, not the year it was paid out (IL 42 kap. 12 §; ku31IncomeYear),
 *     so what a dividend the register has in a year before these lines moves
 *     here is taken out (dividendsOfOtherYears): on the verifikat it names, up
 *     to its own amount. A payout nobody has given a decision day counts: the
 *     ledger does not say which year it belongs to.
 *
 * Interest is summed per calendar year (the inkomstår a kontrolluppgift
 * covers). The caller passes posted verifikat only, without stornos: a
 * reversed verifikat and its storno are no event. An opening balance is
 * passed only where it alone says there is a dividend (openingDebtDay). A
 * year whose interest nets to nothing (booked, then corrected away) is no
 * trigger.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre, sumOre } from '@/lib/money'

/** Lån från närstående personer: långfristig and kortfristig del. */
export const OWNER_LOAN_ACCOUNTS = ['2393', '2893'] as const
/** Outtagen vinstutdelning. */
export const DIVIDEND_ACCOUNT = '2898'

/** Räntekostnader 8400-8429, without tax interest (8423) and supplier late interest (8422). */
export function isOwnerLoanInterestAccount(accountNumber: string): boolean {
  if (!/^84[0-2]\d$/.test(accountNumber)) return false
  return accountNumber !== '8422' && accountNumber !== '8423'
}

export interface KuSignalLine {
  journal_entry_id: string
  account_number: string
  debit_amount: number
  credit_amount: number
  /** entry_date of the verifikat, YYYY-MM-DD. */
  entry_date: string
  /** The opening balance of openingDebtDay: on 2898 the debt of a dividend decided before the books began, in a year they do not say. */
  is_opening_balance?: boolean
}

/** A posted line as it is read, with its verifikat. */
export interface KuLedgerRow {
  journal_entry_id: string
  account_number: string
  debit_amount: number | string
  credit_amount: number | string
  journal_entries: { entry_date: string; source_type: string | null }
}

const isOpening = (row: KuLedgerRow) => row.journal_entries.source_type === 'opening_balance'

/**
 * The day of the opening balance that alone says there is a dividend on 2898
 * in these rows, which start at `from`. It carries the debt of a decision
 * before its day. On `from` itself that decision is older than the rows, and
 * after another posting on 2898 it is in them, counted by itself: null for
 * both. Null too, for the caller to ask, when the books go back past `from`
 * (booksStartBefore).
 */
export function openingDebtDay(rows: readonly KuLedgerRow[], from: string): string | null {
  const onAccount = rows.filter((r) => r.account_number === DIVIDEND_ACCOUNT)
  const [first] = onAccount.map((r) => r.journal_entries.entry_date).sort()
  const opens = first !== undefined && first > from && onAccount.some((r) => isOpening(r) && r.journal_entries.entry_date === first)
  return opens ? first : null
}

/** Whether the company has a posted verifikat before `day`. Throws on a failed read. */
export async function booksStartBefore(supabase: SupabaseClient, companyId: string, day: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id')
    .eq('company_id', companyId)
    .eq('status', 'posted')
    .lt('entry_date', day)
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`journal_entries read failed: ${error.message}`)
  return data !== null
}

/** The rows as the rule reads them: no opening balance but the one of `debtDay` (openingDebtDay). */
export function kuSignalLines(rows: readonly KuLedgerRow[], debtDay: string | null): KuSignalLine[] {
  return rows
    .filter((r) => !isOpening(r) || r.journal_entries.entry_date === debtDay)
    .map((r) => ({
      journal_entry_id: r.journal_entry_id,
      account_number: r.account_number,
      debit_amount: Number(r.debit_amount) || 0,
      credit_amount: Number(r.credit_amount) || 0,
      entry_date: r.journal_entries.entry_date,
      is_opening_balance: isOpening(r),
    }))
}

/** A dividend of another inkomstår than these lines' and the verifikat it accounts for (dividendsOfOtherYears). */
export interface OtherYearDividend {
  total_amount: number
  decision_entry_id: string | null
  payout_entry_id: string | null
}

export type KuSignalTrigger =
  | {
      kind: 'owner_loan_interest'
      year: number
      amount: number
      interest_accounts: string[]
      loan_accounts: string[]
    }
  | {
      kind: 'dividend'
      account_number: typeof DIVIDEND_ACCOUNT
      amount: number
      /** Whether the company has the dividend register (/bolaget/kapital), where an earlier decision day is given. */
      has_register: boolean
    }

/**
 * What these lines paid out on 2898, what they decided on it, and the debt
 * they began with (an opening balance passed in), each less what the dividends
 * of other years account for: the payout each one names and the decision it
 * names, up to its own amount, since one verifikat can pay an old dividend and
 * pay or decide this year's. A decision accounts for no more than it credits
 * 2898: what its dividend's payout here took beyond that came in with the
 * opening balance, so it is taken off that debt as well.
 */
export function ledgerDividendParts(lines: readonly KuSignalLine[], otherYears: readonly OtherYearDividend[]): { paid: number; decided: number; carriedIn: number } {
  const paid = new Map<string, number>()
  const decided = new Map<string, number>()
  let carriedIn = 0
  for (const line of lines) {
    if (line.account_number !== DIVIDEND_ACCOUNT) continue
    if (line.is_opening_balance) {
      carriedIn += line.credit_amount - line.debit_amount
      continue
    }
    paid.set(line.journal_entry_id, (paid.get(line.journal_entry_id) ?? 0) + line.debit_amount)
    decided.set(line.journal_entry_id, (decided.get(line.journal_entry_id) ?? 0) + line.credit_amount)
  }
  for (const { payout_entry_id, decision_entry_id, total_amount } of otherYears) {
    const credit = decision_entry_id === null ? 0 : (decided.get(decision_entry_id) ?? 0)
    const decidedHere = Math.min(credit, total_amount)
    if (decidedHere > 0) decided.set(decision_entry_id!, credit - decidedHere)
    if (payout_entry_id === null || !paid.has(payout_entry_id)) continue
    const debit = paid.get(payout_entry_id)!
    const own = Math.min(debit, total_amount)
    paid.set(payout_entry_id, debit - own)
    carriedIn -= Math.max(0, own - decidedHere)
  }
  return { paid: sumOre([...paid.values()]), decided: sumOre([...decided.values()]), carriedIn: Math.max(0, roundOre(carriedIn)) }
}

/**
 * The utdelning these lines paid out on 2898, or decided when they paid none,
 * less what the dividends of other years account for (ledgerDividendParts).
 * The one rule behind the suggestion here and the KU31 reminder
 * (ku31YearHasDividend).
 */
export function ledgerDividendAmount(lines: readonly KuSignalLine[], otherYears: readonly OtherYearDividend[]): number {
  const { paid, decided, carriedIn } = ledgerDividendParts(lines, otherYears)
  return paid > 0 ? paid : sumOre([decided, carriedIn])
}

/**
 * The triggers in these lines, interest years with the most recent first.
 * `excludedEntryIds` are verifikat that are no business event (the
 * bokslutsverifikat that moves the year's result). `hasRegister` is passed on
 * to the dividend trigger.
 */
export function kuSignalTriggers(
  lines: KuSignalLine[],
  { excludedEntryIds = new Set(), otherYearDividends = [], hasRegister = false }: {
    excludedEntryIds?: ReadonlySet<string>
    otherYearDividends?: readonly OtherYearDividend[]
    hasRegister?: boolean
  } = {},
): KuSignalTrigger[] {
  const byEntry = new Map<string, KuSignalLine[]>()
  for (const line of lines) {
    if (excludedEntryIds.has(line.journal_entry_id)) continue
    const group = byEntry.get(line.journal_entry_id) ?? []
    group.push(line)
    byEntry.set(line.journal_entry_id, group)
  }

  const interestByYear = new Map<number, { amount: number; interest: Set<string>; loans: Set<string> }>()
  for (const group of byEntry.values()) {
    const loans = group.filter((l) => (OWNER_LOAN_ACCOUNTS as readonly string[]).includes(l.account_number))
    if (loans.length === 0) continue
    const interest = group.filter((l) => isOwnerLoanInterestAccount(l.account_number))
    if (interest.length === 0) continue
    const year = Number(group[0].entry_date.slice(0, 4))
    const bucket = interestByYear.get(year) ?? { amount: 0, interest: new Set<string>(), loans: new Set<string>() }
    for (const line of interest) {
      bucket.amount += line.debit_amount - line.credit_amount
      bucket.interest.add(line.account_number)
    }
    for (const line of loans) bucket.loans.add(line.account_number)
    interestByYear.set(year, bucket)
  }

  const triggers: KuSignalTrigger[] = []
  for (const [year, bucket] of [...interestByYear].sort((a, b) => b[0] - a[0])) {
    const amount = roundOre(bucket.amount)
    if (amount <= 0) continue
    triggers.push({
      kind: 'owner_loan_interest',
      year,
      amount,
      interest_accounts: [...bucket.interest].sort(),
      loan_accounts: [...bucket.loans].sort(),
    })
  }
  const dividend = ledgerDividendAmount([...byEntry.values()].flat(), otherYearDividends)
  if (dividend > 0) triggers.push({ kind: 'dividend', account_number: DIVIDEND_ACCOUNT, amount: dividend, has_register: hasRegister })
  return triggers
}
