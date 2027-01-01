import { roundOre } from '@/lib/money'
import { refusesPayingAccount } from '@/lib/payments/orders/failed-payment-reason'
import { ENDED_UNPAID_PAYMENT_ORDER_STATUSES } from '@/lib/payments/orders/status'
import {
  cancelUnsentPaymentOrder,
  unapprovePaymentOrders,
  type PaymentOrder,
  type SigningView,
  type SkattekontoPaymentPreview,
  type SkattekontoPaymentWarning,
} from './payments-client'

/**
 * What a person can do from the signing screen when the bank did not take the
 * signing. The sentence beside the buttons (provider_<code>) says why.
 *   account: pay from another account, the payments made anew there
 *   signer:  let somebody else sign
 *   again:   sign again, at once or when what the bank wants is put right
 */
export type NextStep = 'account' | 'signer' | 'again'

/** By the bank's reason, the best first. A reason that is not named here leaves signing again. */
const STEPS_AFTER: Readonly<Record<string, readonly NextStep[]>> = {
  // What the signer lacks, somebody else in the company may have.
  PSU_RIGHTS_MISSING: ['account', 'signer'],
  PSU_OPEN_BANKING_RIGHTS_MISSING: ['signer', 'account'],
  PSU_CREDENTIALS_INVALID: ['signer', 'account'],
  BANKID_NOT_ACTIVATED: ['signer'],
  BANKID_EXTENDED_USE_REQUIRED: ['signer'],
  PSU_ACCOUNT_LIMIT_EXCEEDED: ['signer', 'again'],
  // The account, or what the company has agreed with its bank.
  DEBTOR_ACCOUNT_INVALID: ['account'],
  BANK_AGREEMENT_MISSING: ['account'],
  PAYMENT_PRODUCT_AGREEMENT_MISSING: ['account'],
  KYC_INVALID: ['account'],
  FUNDS_NOT_AVAILABLE: ['account', 'again'],
  // A limit for the day is raised in the online bank, or has passed tomorrow.
  DAILY_PAYMENT_LIMIT_EXCEEDED: ['again', 'account'],
  AMOUNT_LIMITATION_CONTROL_FAILED: ['again', 'account'],
  // The company's verification has a button of its own (asksForVerification), and a bank that signs on its own page only has none.
  TPP_KYC_INVALID: [],
  SCA_REDIRECT_UNSUPPORTED: [],
}

const ANY_OTHER: readonly NextStep[] = ['again']

export function nextStepsAfter(code: string | null | undefined): readonly NextStep[] {
  return (code ? STEPS_AFTER[code] : undefined) ?? ANY_OTHER
}

/** The bank asks for the company's own verification, which the screen can open. */
export function asksForVerification(code: string | null | undefined): boolean {
  return code === 'TPP_KYC_INVALID'
}

/**
 * No payment of the signing is left at the bank, which may still pay it: each
 * one waits for a signature here, or has ended unpaid. Never so of an answer
 * that names none and let none go (letGo: how many): it does not say where
 * they are, and they may be in another signing by now.
 */
export function nothingAtBank(signing: Pick<SigningView, 'orders'> | null, letGo: number): boolean {
  const named = signing?.orders ?? []
  return letGo + named.length > 0 && named.every((o) => o.status === 'approved' || ENDED_UNPAID_PAYMENT_ORDER_STATUSES.has(o.status))
}

/** The payment can be made by hand in the bank instead: never one the bank may still pay, nor one it says that it has already. */
export function payableByHand(code: string | null | undefined, nothingAtBank: boolean): boolean {
  return nothingAtBank && code !== 'PAYMENT_DUPLICATES_EXISTS'
}

/**
 * The steps that lead somewhere from this screen. Each takes the payments the
 * signing let go with it (letGo: how many). With none, only another account
 * is left, where the payments are made anew: never while the bank keeps one,
 * which it may still pay.
 */
export function stepsOffered(
  code: string | null | undefined,
  from: { letGo: number; nothingAtBank: boolean; otherAccount: boolean; signingLink: boolean },
): NextStep[] {
  return nextStepsAfter(code).filter((step) => {
    if (step === 'account') return from.otherAccount && (from.letGo > 0 || from.nothingAtBank)
    return from.letGo > 0 && (step === 'again' || from.signingLink)
  })
}

/**
 * What is said of the payments that wait where no button pays them: a text in
 * bank_payments, and how many it speaks of. Signed by whom the link went to,
 * cancelled first and paid from another account, or signed once what the bank
 * wants is put right (`waits`: how many of those). On the signing link, whose
 * signer has no login, it is for the person who sent the link to do. Where the
 * bank still keeps some (`kept`), what is said of them names the same place.
 */
export function waitingText(
  code: string | null | undefined,
  from: { letGo: number; waits: number; kept: number; steps: readonly NextStep[]; linkSent: boolean; onLink: boolean },
): { key: string; count: number } | null {
  if (from.linkSent) return { key: 'signing_link_out', count: from.letGo }
  if (refusesPayingAccount(code)) {
    if (from.letGo === 0 || from.steps.includes('account')) return null
    if (from.onLink) return { key: 'signing_waits_account_link', count: from.letGo }
    return from.kept === 0 ? { key: 'signing_waits_account', count: from.letGo } : null
  }
  return from.waits > 0 ? { key: from.onLink ? 'signing_waits_link' : 'signing_waits', count: from.waits } : null
}

/**
 * Cancelled one at a time, before the same is paid any other way: one that
 * stayed approved could still be signed, and be paid twice. Throws on the
 * first that is not cancelled, as one that somebody else has signed meanwhile.
 * Returns what each was to pay when it was cancelled.
 */
export async function cancelAll(ids: readonly string[]): Promise<number[]> {
  const amounts: number[] = []
  for (const id of ids) amounts.push((await cancelUnsentPaymentOrder(id)).amount)
  return amounts
}

/**
 * The payments nobody signed, out of the way before the same are made from
 * another account: they become drafts again, which the new payments replace.
 * Not one to the tax account, which is cancelled (cancelAll): a new one for
 * its day would be added to it.
 */
export async function makeWay(ids: readonly string[]): Promise<void> {
  if (ids.length > 0) await unapprovePaymentOrders([...ids])
}

/**
 * What a payment to the tax account that nobody signed is made again with, from
 * another account. The day stays the payment's own: one payment is open a day,
 * so the server refuses it when somebody has paid meanwhile. The amount is
 * named only when more was in the payment than the screen had asked for
 * (`asked`), as one of the same day it was added to: else it is asked for as
 * it was, and left to the server it is nothing once somebody has paid.
 * `cancelled`: what it was to pay when it was cancelled. One the bank refused
 * has ended already, and was to pay what it was made for.
 */
export function madeAgainWith(
  order: Pick<PaymentOrder, 'amount' | 'requested_execution_date'>,
  cancelled: number | undefined,
  asked: number | undefined,
): { day: string; amount: number | null } {
  const whole = cancelled ?? Number(order.amount)
  return { day: order.requested_execution_date, amount: whole === asked ? null : whole }
}

/**
 * A tax account payment that is, or would be (`now`), more than the screen
 * said (`shown`): somebody made one for the same day after the preview was
 * read, and this one is added to it. The preview as it stands now, to be shown
 * before any of it is signed; null when the screen has said it already.
 *
 * Of what the server answered then (`answer`), only what it says of that other
 * payment is added: that it is of the same amount, or looks paid by its bank
 * row. The rest it says of the amount as of one typed in, which the first
 * answer may have known more about: a debt has the bank rows taken off it.
 */
export function previewOfMore(
  shown: SkattekontoPaymentPreview,
  now: { id: string; status: string; amount: number },
  answer: Pick<SkattekontoPaymentPreview, 'warnings' | 'looks_paid'>,
): SkattekontoPaymentPreview | null {
  const total = Number(now.amount)
  if (total <= (shown.merges_into?.total ?? shown.amount)) return null
  const other = roundOre(total - shown.amount)
  const said = shown.looks_paid ?? []
  const ofOther = (warning: SkattekontoPaymentWarning) => warning.code === 'possible_duplicate' && warning.payment_order_id === now.id
  return {
    ...shown,
    warnings: [...shown.warnings.filter((warning) => !ofOther(warning)), ...answer.warnings.filter(ofOther)],
    looks_paid: [...said, ...(answer.looks_paid ?? []).filter(({ amount }) => amount === other && !said.some((paid) => paid.amount === other))],
    merges_into: { payment_order_id: now.id, status: now.status, amount: other, total },
  }
}

/**
 * The bank has a BankID open for this person already, and starts no other
 * beside it. It ends by itself: SEB's after three minutes.
 */
const OPEN_BANKID_CODES: ReadonlySet<string> = new Set(['AUTHENTICATION_SESSION_ONGOING', 'SIGNING_SESSION_ONGOING'])
export const OPEN_BANKID_ENDS_MS = 3 * 60_000

export function isOpenBankId(code: string | null | undefined): boolean {
  return Boolean(code) && OPEN_BANKID_CODES.has(code!)
}

/** The day's limits, which Swedbank and the savings banks that share its online bank raise in one place. Sparbanken Syd has its own. */
const DAY_LIMIT_CODES: ReadonlySet<string> = new Set(['DAILY_PAYMENT_LIMIT_EXCEEDED', 'AMOUNT_LIMITATION_CONTROL_FAILED'])

export function raisesLimitInSwedbank(code: string | null | undefined, bankName: string | null | undefined): boolean {
  return DAY_LIMIT_CODES.has(code ?? '') && /swedbank|sparbank(?!en syd\b)/i.test(bankName ?? '')
}

/** Minutes and seconds left, as a clock shows them: 2:05. */
export function clockLeft(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
