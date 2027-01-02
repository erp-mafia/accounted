import type { ReconciliationAccount, ReconciliationStatus } from '@/lib/reconciliation/schemas'

/**
 * The two checks the reconciliation verdict sentence rests on, kept apart
 * from the page so they can be tested.
 *
 * A difference the status does not know is no agreement (crm#1701): the page
 * read `Math.abs(difference ?? 0)`, so a skattekonto without any saldo from
 * Skatteverket, or an account whose ledger could not be read, said "stämmer".
 */
export function sidesAgree(status: Pick<ReconciliationStatus, 'is_reconciled' | 'difference'>): boolean {
  return status.is_reconciled || (status.difference != null && Math.abs(status.difference) < 0.005)
}

/**
 * A skattekonto with rows but no saldo from Skatteverket (a file import, or
 * a company that never fetched one): there is nothing to compare the books
 * with, and the sentence says so instead of a verdict.
 */
export function lacksSkatteverketSaldo(status: Pick<ReconciliationStatus, 'kind' | 'external_balance'>): boolean {
  return status.kind === 'skattekonto' && status.external_balance == null
}

/**
 * The skattekonto lacks a saldo because the company has no Skatteverket
 * connection (crm#1701): the page says that, not "never fetched", since a
 * company that disconnected did fetch one once.
 */
export function skatteverketNotConnected(status: Pick<ReconciliationStatus, 'kind' | 'skattekonto'>): boolean {
  return status.kind === 'skattekonto' && status.skattekonto?.saldo_missing_reason === 'not_connected'
}

/**
 * The latest date the account can be signed off through: today, and on the
 * skattekonto the day its saldo was last fetched while a new fetch can move
 * that day. On a plan that fetches no saldo it never moves, and signOffAccount
 * takes a later date with a note.
 */
export function latestSignoffDate(
  status: Pick<ReconciliationStatus, 'kind' | 'as_of'>,
  today: string,
  canFetchSaldo: boolean,
): string {
  const asOfDate = status.as_of.slice(0, 10)
  return status.kind === 'skattekonto' && canFetchSaldo && asOfDate < today ? asOfDate : today
}

/**
 * The date the sign-off is offered for: the window end, never past maxDate. A
 * skattekonto is offered the day of its last fetched saldo until that day is
 * signed, since a later one can only be signed with a note.
 */
export function defaultSignoffDate(
  status: Pick<ReconciliationStatus, 'kind' | 'as_of' | 'signoff'>,
  windowTo: string,
  maxDate: string,
): string {
  const asOfDate = status.as_of.slice(0, 10)
  const fetchedDayUnsigned =
    status.kind === 'skattekonto' && asOfDate < maxDate && (!status.signoff || status.signoff.through_date < asOfDate)
  const latest = fetchedDayUnsigned ? asOfDate : maxDate
  return windowTo < latest ? windowTo : latest
}

/** Why the bank's balance was not held against the books; null when it was, and on the other kinds. */
function balanceCheckRefusal(status: Pick<ReconciliationStatus, 'kind' | 'bank'>): string | null {
  if (status.kind !== 'bank') return null
  return (status.bank as { balance_check_refusal?: string | null } | null)?.balance_check_refusal ?? null
}

/**
 * The bank's balance could not be held against the books this time. The
 * period's movements may agree, but that the bank and the books do is then
 * not known, so the page says neither that nor nothing.
 */
export function bankBalanceUnread(status: Pick<ReconciliationStatus, 'kind' | 'bank'>): boolean {
  return balanceCheckRefusal(status) === 'READ_FAILED'
}

/**
 * The sign-off takes a balance read off a statement: a bank account no bank
 * connection feeds, kept in the currency of the books (signOffAccount
 * refuses it on any other).
 */
export function takesStatementBalance(
  status: Pick<ReconciliationStatus, 'kind' | 'bank'>,
  sourceType: ReconciliationAccount['source']['type'],
): boolean {
  return status.kind === 'bank' && sourceType !== 'psd2' && balanceCheckRefusal(status) !== 'FOREIGN_CURRENCY_ACCOUNT'
}
