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
 *     here is taken out (dividendsOfEarlierYears): on the verifikat it names,
 *     up to its own amount. A payout nobody has given a decision day counts:
 *     the ledger does not say which year it belongs to.
 *
 * Interest is summed per calendar year (the inkomstår a kontrolluppgift
 * covers). The caller passes posted verifikat only, without stornos: a
 * reversed verifikat and its storno are no event. An opening balance is
 * passed only where the books start with it (is_opening_balance). A year
 * whose interest nets to nothing (booked, then corrected away) is no trigger.
 */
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
  /** The opening balance the books start with: on 2898 the debt of a dividend decided before them, in a year they do not say. */
  is_opening_balance?: boolean
}

/** A dividend the register has in an inkomstår before these lines, and the verifikat it names (a DividendRow). */
export interface EarlierYearDividend {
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
 * The utdelning these lines paid out, or decided when they paid none, less
 * what the dividends of earlier years account for: the payout each one names
 * and the decision it names, up to its own amount, since one verifikat can pay
 * an old dividend and pay or decide this year's. One paid here but not decided
 * here came in with the opening balance, so it is taken off that debt as well.
 */
function dividendAmount(lines: readonly KuSignalLine[], earlier: readonly EarlierYearDividend[]): number {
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
  for (const { payout_entry_id, decision_entry_id, total_amount } of earlier) {
    const paidHere = payout_entry_id !== null && paid.has(payout_entry_id)
    const decidedHere = decision_entry_id !== null && decided.has(decision_entry_id)
    if (paidHere) paid.set(payout_entry_id, Math.max(0, paid.get(payout_entry_id)! - total_amount))
    if (decidedHere) decided.set(decision_entry_id, Math.max(0, decided.get(decision_entry_id)! - total_amount))
    if (paidHere && !decidedHere) carriedIn -= total_amount
  }
  const paidOut = sumOre([...paid.values()])
  return paidOut > 0 ? paidOut : sumOre([...decided.values(), Math.max(0, carriedIn)])
}

/**
 * The triggers in these lines, interest years with the most recent first.
 * `excludedEntryIds` are verifikat that are no business event (the
 * bokslutsverifikat that moves the year's result). `hasRegister` is passed on
 * to the dividend trigger.
 */
export function kuSignalTriggers(
  lines: KuSignalLine[],
  { excludedEntryIds = new Set(), earlierYearDividends = [], hasRegister = false }: {
    excludedEntryIds?: ReadonlySet<string>
    earlierYearDividends?: readonly EarlierYearDividend[]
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
  const dividend = dividendAmount([...byEntry.values()].flat(), earlierYearDividends)
  if (dividend > 0) triggers.push({ kind: 'dividend', account_number: DIVIDEND_ACCOUNT, amount: dividend, has_register: hasRegister })
  return triggers
}
