/**
 * Making a bank account a company card: who decides it, and which account
 * can become one.
 *
 * Banks hand a credit card to the bank connection as one more account. A
 * company that keeps the card's debt on a liability account (2890, 2899 and
 * the other card ledgers, ./card-ledger.ts) books the account there, and it
 * is a company card from then on: a purchase becomes a debt. A person decides
 * that in three places, and each asks here before it saves: the account step
 * of an Open Payments connection (lib/bank-feed/service.ts), the Enable
 * Banking account picker, and the ledger change of an account that already is
 * connected (./ledger-change.ts).
 *
 * The database holds what it can see: the shape of a card's row
 * (cash_accounts_card_shape) and that an end-user session makes one only as
 * owner or admin (cash_accounts_card_admin_only). It answers with a code and
 * cannot ask the service role, so the rule and its sentences are here.
 */
import { requireCompanyAdmin } from '@/lib/operations/access'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { CardRowCandidate } from './card-ledger'
import { normalizeIban, paymentDetailsPointAt, physicalAccountKey, type PaymentDetails } from './ledger-slots'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

const CARD_ADMIN_MESSAGE = 'Bara företagets ägare eller en administratör kan bokföra ett konto i bankkopplingen som företagskort.'
const CARD_ADMIN_MESSAGE_EN = 'Only the company\'s owner or an administrator can book an account of the bank connection as a company card.'

/** Owner or admin, as for a card added by hand (./manage.ts): the refusal, or null. */
export async function requireCardDecision(ctx: Pick<OperationContext, 'supabase' | 'companyId' | 'userId'>): Promise<Failure | null> {
  const denied = await requireCompanyAdmin(ctx, CARD_ADMIN_MESSAGE)
  return denied ? { ...denied, messageEn: CARD_ADMIN_MESSAGE_EN } : null
}

function refused(ledger: string, reason: string, messageSv: string, messageEn: string): Failure {
  return { ok: false, code: 'VALIDATION_ERROR', messageSv, messageEn, details: { field: 'ledger_account', reason, ledger_account: ledger } }
}

/**
 * Another account books on the liability account. The save would take that
 * account over: a card read from statement files would become this one.
 */
export function cardLedgerTaken(ledger: string): Failure {
  return refused(ledger, 'card_ledger_taken',
    `Ett annat konto bokförs redan på ${ledger}, till exempel ett kort som läses från kontoutdrag. Välj ett annat skuldkonto. Inget sparades.`,
    `Another account already books on ${ledger}, for example a card read from statement files. Choose another liability account. Nothing was saved.`)
}

/**
 * Why an account that is not a card cannot become one, or null. A renewed
 * connection, or one that takes over from another bank feed, finds a card's
 * row by its IBAN: without one the card would land on a new 19xx account
 * then. And a card is never the primary account nor where customers pay
 * invoices (cash_accounts_card_shape).
 */
export function refuseNewCard(
  account: { hasIban: boolean; is_primary?: boolean | null; invoice_payee?: boolean | null },
  ledger: string,
): Failure | null {
  if (!account.hasIban) {
    return refused(ledger, 'card_without_iban',
      'Kontot saknar IBAN, och när bankkopplingen förnyas känns ett kort igen på sitt IBAN. Därför kan kontot inte bokföras som företagskort. Inget sparades.',
      'The account has no IBAN, and a renewed bank connection recognises a card by its IBAN. So the account cannot be booked as a company card. Nothing was saved.')
  }
  if (account.is_primary) {
    return refused(ledger, 'card_primary',
      'Det primära bankkontot kan inte bokföras som företagskort. Gör ett annat konto primärt under Konton och saldo först. Inget sparades.',
      'The primary bank account cannot be booked as a company card. Make another account primary under Accounts and balances first. Nothing was saved.')
  }
  if (account.invoice_payee) {
    return refused(ledger, 'card_invoice_payee',
      'Ett konto som kunder betalar fakturor till kan inte bokföras som företagskort. Välj ett annat betalkonto för fakturorna först. Inget sparades.',
      'An account customers pay invoices to cannot be booked as a company card. Choose another payment account for invoices first. Nothing was saved.')
  }
  return null
}

/** What the rule below reads of a cash_accounts row. */
export interface CardDecisionRow extends CardRowCandidate, PaymentDetails {
  is_primary?: boolean | null
  invoice_payee?: boolean | null
  payee_iban?: string | null
}

/**
 * The same rule where a bank's accounts are chosen: may the account the
 * connection lists, which is not a card yet, become one on `ledger`?
 *
 * The account's own row, when this connection holds one, moves there in
 * place. An account it holds no row for gets a new one, so a row the company
 * already has for the same IBAN is refused: the account would then have two,
 * its history on the old one. It is connected on the account it has, and
 * moved after that.
 *
 * Customers can already be paying into it without the company having its IBAN
 * on a row: the seeded 1930 carries the payment details typed at onboarding.
 * Details that invoices print and that name this account count as its own.
 */
export function refuseNewCardAtConnect(input: {
  connectionId: string
  account: { uid: string; iban?: string | null; bban?: string | null; currency?: string | null }
  ledger: string
  rows: readonly CardDecisionRow[]
}): Failure | null {
  const { account, ledger, rows } = input
  const own = rows.find((row) => row.bank_connection_id === input.connectionId && row.external_uid === account.uid)
  if (rows.some((row) => row.ledger_account === ledger && row !== own)) return cardLedgerTaken(ledger)
  const physical = physicalAccountKey(account)
  const known = own || physical === null ? undefined : rows.find((row) => physicalAccountKey(row) === physical)
  if (known) {
    return refused(ledger, 'card_account_known',
      `Företaget bokför redan kontot på ${known.ledger_account}. Anslut det dit först och byt sedan till skuldkontot. Inget sparades.`,
      `The company already books the account on ${known.ledger_account}. Connect it there first and change it to the liability account after that. Nothing was saved.`)
  }
  const iban = normalizeIban(account.iban)
  const listed = { iban, bban: account.bban, currency: account.currency ?? 'SEK' }
  const printed = rows.some((row) => row.invoice_payee && (normalizeIban(row.payee_iban) === iban || paymentDetailsPointAt(row, listed)))
  return refuseNewCard({ hasIban: physical !== null, is_primary: own?.is_primary, invoice_payee: own?.invoice_payee || (iban !== null && printed) }, ledger)
}
