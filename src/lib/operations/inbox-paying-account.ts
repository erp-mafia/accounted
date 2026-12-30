/**
 * An underlag is booked on the account for what was bought, not only on the
 * one that paid.
 *
 * The doors that book an inbox item on a person's own lines (book-direct, the
 * staged voucher and its approval) take the payment side from who paid: 2018
 * for the owner of an enskild firma, 2893, 2890 or 2820 for another person, a
 * card's account, or the bank. With the same account picked for what was
 * bought, the verifikat takes itself back (D 2018 / K 2018): the cost is
 * missing and the underlag reads as booked. With moms on the lines only the
 * moms is left, deducted for a purchase the books do not have.
 *
 * Refused, as an utlägg with a line on its own debt account is
 * (EXPENSE_CLAIM_LINE_ON_LIABILITY_ACCOUNT, planExpenseClaim), but only when
 * nothing else is booked. A private part on the paying account beside a cost
 * comes out right here (D 5410 800, D 2018 200, K 2018 1 000): no payout of
 * the whole amount follows these lines, as it follows an utlägg.
 *
 * Only the accounts a purchase is paid from are judged. Another account may
 * stand on both sides for a real event: a credit set off on 2440, a loan
 * renewed on 2350.
 *
 * A bank row and a voucher with no known underlag ask the same as a warning the
 * person confirms (onPayingAccountWarning, lib/bookkeeping/voucher-warnings-guard.ts):
 * two bank accounts kept on one ledger account make a transfer between them such
 * a verifikat.
 *
 * Pure.
 */
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { isImportBasisAccount, isReverseChargeBasisLeg } from '@/lib/bookkeeping/vat-entries'
import { CASH_OR_CARD_LEDGER_PATTERN } from '@/lib/cash-accounts/card-ledger'
import { ENTITY_TYPES } from '@/lib/company/entity-type'
import { resolveExpenseLiabilityAccount } from '@/lib/expenses/payer'
import { ORE_ROUNDING_ACCOUNT, isZeroOre } from '@/lib/money'
import { isBasisOffsetAccount, isDeclarationVatAccount, VILANDE_VAT_ACCOUNTS } from '@/lib/vat/moms-box-mapping'

export const ON_PAYING_ACCOUNT_CODE = 'INBOX_BOOK_ON_PAYING_ACCOUNT'

/** What a private purchase is booked against: the employee's account and each legal form's owner's. */
const PERSON_ACCOUNTS: ReadonlySet<string> = new Set([
  resolveExpenseLiabilityAccount(null, 'employee'),
  ...ENTITY_TYPES.map((form) => resolveExpenseLiabilityAccount(form, 'owner')),
])

const paysPurchases = (account: string) => PERSON_ACCOUNTS.has(account) || CASH_OR_CARD_LEDGER_PATTERN.test(account)

/** The moms of a purchase or a sale, vilande too. Not 2650 or 2660: a tax paid is an event of its own. */
const isVatOfTrade = (account: string) => isDeclarationVatAccount(account) || VILANDE_VAT_ACCOUNTS.has(account)

/** Either leg of the pair that reports a purchase from abroad in its VAT boxes (45xx D / 4598 K): it books no cost while it nets to zero. */
const isBasisLeg = (account: string) => isReverseChargeBasisLeg(account) || isImportBasisAccount(account) || isBasisOffsetAccount(account)

interface PayingAccountLine {
  account_number: string
  debit_amount?: number | null
  credit_amount?: number | null
}

/**
 * The refusal, naming the paying account that stands in both debit and credit
 * while nothing but moms, a basis pair and öresutjämning is left beside it;
 * null when the lines book something.
 */
export function refuseOnPayingAccount(
  lines: readonly PayingAccountLine[],
): { code: typeof ON_PAYING_ACCOUNT_CODE; details: { account: string } } | null {
  const debited = new Set<string>()
  const credited = new Set<string>()
  const net = new Map<string, number>()
  for (const { account_number: account, debit_amount, credit_amount } of lines) {
    const debit = Number(debit_amount) || 0
    const credit = Number(credit_amount) || 0
    if (debit > 0) debited.add(account)
    if (credit > 0) credited.add(account)
    net.set(account, (net.get(account) ?? 0) + debit - credit)
  }
  const basis = [...net].reduce((sum, [account, amount]) => (isBasisLeg(account) ? sum + amount : sum), 0)
  const booked = [...net.keys()].filter(
    (account) =>
      !isZeroOre(net.get(account) ?? 0) &&
      !isVatOfTrade(account) &&
      account !== ORE_ROUNDING_ACCOUNT &&
      !(isBasisLeg(account) && isZeroOre(basis)),
  )
  const account = [...debited].find(
    (candidate) => credited.has(candidate) && paysPurchases(candidate) && booked.every((other) => other === candidate),
  )
  return account ? { code: ON_PAYING_ACCOUNT_CODE, details: { account } } : null
}

/** The same finding as a warning, for the doors that cannot know that the lines are about a purchase. */
export function onPayingAccountWarning(lines: readonly PayingAccountLine[]): VoucherWarning | null {
  const found = refuseOnPayingAccount(lines)
  if (!found) return null
  const { account } = found.details
  return {
    code: 'PAYING_ACCOUNT_BOTH_SIDES',
    message_sv: `Konto ${account} står i både debet och kredit, så köpet eller betalningen blir inte bokförd. Byt konto på den ena raden, till exempel till ett kostnadskonto.`,
    message_en: `Account ${account} is on both the debit and the credit side, so the purchase or payment itself is not booked. Change the account on one of the lines, for example to a cost account.`,
    details: { account },
  }
}
