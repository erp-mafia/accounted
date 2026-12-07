/**
 * "Vem betalade?" besides the company account and a person: a company card or
 * another account of the company that no bank feed brings rows in for (a
 * card from an issuer with no bank connection, booked on 19xx or on a card
 * ledger). A receipt paid with it is booked straight against that account's
 * ledger, cost and input VAT on the other side, the same verifikat the
 * account's own statement row would get. There is no bank row to match it to,
 * so "Företagskontot" cannot book it, and "Privat" makes it a debt to a
 * person.
 *
 * An account counts when no bank row comes in for it: it has no bank
 * connection and no rows of its own (an imported statement file brings the
 * purchase in as a row, matched as the company account's are, and booking the
 * receipt beside that row would book the purchase twice). It is also switched
 * on, is not the account "Företagskontot" stands for (the primary, else the
 * only bank account: cash-accounts/primary.ts paymentBankRow), books on a cash
 * or card ledger, and is kept in the ledger currency (a currency account's
 * ledger follows its own amounts, never a typed line in kronor).
 *
 * The card number read off the receipt picks the account when it is one of a
 * registered card's numbers, and only then: a read number is never snapped to
 * a card it resembles (lib/documents/bank-match/known-cards.ts). A number two
 * of the company's cards carry picks neither, also when the other card is not
 * offered here (it holds rows): the purchase may be that card's row.
 *
 * Pure: the page reads the rows once, the focus view decides from these.
 */
import type { CashAccount } from '@/types'
import { CASH_OR_CARD_LEDGER_PATTERN, isCardCashAccount } from '@/lib/cash-accounts/card-ledger'
import { normaliseCardLast4 } from '@/lib/documents/bank-match/card-token'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { paymentBankRow } from '@/lib/cash-accounts/primary'

/** One account a purchase can be booked as paid from, as the focus view needs it. */
export interface InkorgPaymentAccount {
  id: string
  name: string | null
  ledger_account: string
  kind: 'bank' | 'card'
  /** A card's own numbers (last four digits) that no other card of the company carries; none for a bank account. */
  card_last4: string[]
}

type PaymentAccountRow = Pick<
  CashAccount,
  'id' | 'name' | 'ledger_account' | 'enabled' | 'is_primary' | 'bank_connection_id' | 'currency' | 'kind' | 'card_last4'
>

/**
 * The company's accounts a purchase can be booked as paid from, cards first,
 * then by ledger. `rows` are all its cash accounts; `withRows` the ids of
 * those that hold at least one bank row.
 */
export function inkorgPaymentAccounts(
  rows: ReadonlyArray<PaymentAccountRow>,
  withRows: ReadonlySet<string>,
): InkorgPaymentAccount[] {
  const companyAccount = paymentBankRow(rows)
  // Each number counted over every registered card, the ones left out below included.
  const holders = new Map<string, number>()
  for (const row of rows) {
    for (const card of new Set(cardNumbers(row))) holders.set(card, (holders.get(card) ?? 0) + 1)
  }
  return rows
    .filter(
      (row) =>
        row.enabled !== false &&
        !row.is_primary &&
        row !== companyAccount &&
        !row.bank_connection_id &&
        !withRows.has(row.id) &&
        isLedgerCurrency(row.currency) &&
        CASH_OR_CARD_LEDGER_PATTERN.test(row.ledger_account ?? ''),
    )
    .map((row) => ({
      id: row.id,
      name: row.name?.trim() || null,
      ledger_account: row.ledger_account,
      kind: isCardCashAccount(row) ? ('card' as const) : ('bank' as const),
      card_last4: cardNumbers(row).filter((card) => holders.get(card) === 1),
    }))
    .sort((a, b) => (a.kind === b.kind ? a.ledger_account.localeCompare(b.ledger_account) : a.kind === 'card' ? -1 : 1))
}

/** A card's own numbers, normalised; none for a bank account. */
function cardNumbers(row: PaymentAccountRow): string[] {
  if (!isCardCashAccount(row)) return []
  return (row.card_last4 ?? []).map(normaliseCardLast4).filter((c): c is string => c !== null)
}

/**
 * The account the answer names: the registered card the read card number is
 * one of, else the company's one such account unless it is a card the read
 * number is not one of (that card did not pay, as far as the reading goes).
 * Null when the person picks from the list.
 */
export function namedPaymentAccount(
  accounts: ReadonlyArray<InkorgPaymentAccount>,
  cardLast4: string | null | undefined,
): InkorgPaymentAccount | null {
  const card = paymentAccountOfCard(accounts, cardLast4)
  if (card) return card
  if (accounts.length !== 1) return null
  const read = normaliseCardLast4(cardLast4 ?? null)
  const only = accounts[0]
  return only.kind === 'card' && read !== null && !only.card_last4.includes(read) ? null : only
}

/**
 * The registered card the reading's card number is one of; null when the
 * reading names no card, the number is no registered card's, or two cards
 * carry it (then nobody can tell which paid).
 */
export function paymentAccountOfCard(
  accounts: ReadonlyArray<InkorgPaymentAccount>,
  cardLast4: string | null | undefined,
): InkorgPaymentAccount | null {
  const card = normaliseCardLast4(cardLast4 ?? null)
  if (!card) return null
  const holders = accounts.filter((account) => account.kind === 'card' && account.card_last4.includes(card))
  return holders.length === 1 ? holders[0] : null
}
