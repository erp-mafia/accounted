'use client'

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { NorthmillSigningFlow } from './NorthmillSigningFlow'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { AttnLine } from '@/components/ui/attn-line'
import { DialogConsequence, DialogFailure, DialogFooter } from '@/components/ui/dialog'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { cn, formatCurrency } from '@/lib/utils'
import { normalizePersonalNumber } from '@/components/bank-feed/personal-number'
import { BankIdChallengeQr } from './BankIdChallengeQr'
import { BankIdMark } from '@/components/bankid/BankIdMark'
import { detectBankIdDevice } from '@/components/bankid/autostart'
import { BankMark } from '@/components/banks/BankMark'
import { PsuAuthoriserField } from '@/components/bankid/PsuAuthoriserField'
import { normalizePsuAuthoriserId, takesPsuAuthoriserId } from '@/lib/bank-feed/psu-authoriser'
import type { PaymentSigningReturn } from '@/lib/payments/orders/return-url'
import { BANKID_ENDED_BY_PERSON, isRefusalCode, isUnexplainedStop, refusesPayingAccount, refusesSigningForGood } from '@/lib/payments/orders/failed-payment-reason'
import { asksForPersonalNumber, followsStop, followUpDelayMs, keepsAccountHolderSigns, PAYMENT_ORDER_STATUS_BADGE, refusalAsksForNumber, saysAccountHolderSigns, signsAnew, STOP_WAIT_MAX_MS } from './payment-order-status'
import { VerificationStateText } from './VerificationStateText'
import { verificationStep } from '@/lib/payments/orders/readiness'
import { BankPaymentsAllowanceLine } from './BankPaymentsAllowance'
import { asksForVerification, clockLeft, isOpenBankId, nextStepsAfter, nothingAtBank, OPEN_BANKID_ENDS_MS, payableByHand, raisesLimitInSwedbank, stepsOffered, waitingText, type NextStep } from './next-step'
import { RequestSigningLinkButton, RequestSigningLinkPanel } from './RequestSigningLinkDialog'
import { autoStartSigningMethod, leadingSigningMethod, otherSigningMethod, signingMethodOf, type BankIdSigningWay } from './signing-method'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import {
  allowanceRefusalOf,
  bankIdAutostartHref,
  fetchBankPaymentsUsage,
  PaymentsClientError,
  pollSigning,
  providerCodeText,
  restartSigning,
  signingOfRefusedStart,
  fetchCompanyVerification,
  startCompanyVerification,
  startSecondSignature,
  startSigning,
  withIncludedPayments,
  withIncludedRefusal,
  type BankPaymentsAllowanceRefusal,
  type BankPaymentsUsage,
  type CompanyVerification,
  type PaymentOrderStatus,
  type SigningMethod,
  type SigningStep,
  type SigningView,
} from './payments-client'
import { forgetTypedPersonalNumber, keepTypedPersonalNumber, recallTypedPersonalNumber } from './typed-personal-number'

/** How often the signer's screen asks where the signing stands: the animated QR changes every second. */
const POLL_MS = 1000

/**
 * How long one of the bank's QR codes lives. Swedbank closed a step 33 s
 * after it started it (SIGNING_SESSION_EXPIRED); the countdown is a nudge,
 * the bank's answer decides.
 */
const QR_LIFETIME_S = 30

/** The steps a bank may chain, in the order they come; a bank skips the ones it does not need. */
const STEP_ORDER: SigningStep[] = ['identify', 'approve_payee', 'sign']

/** The user agent has no change events: read once, nothing to subscribe to. */
const noSubscription = () => () => {}

/** What the flow needs to show per order: the rest stays on the server. */
export interface SigningOrderSummary {
  execution_date?: string
  transfer_snapshot?: import('@/lib/payments/northmill/transfer-plan').NorthmillTransferPlan | null
  status?: string
  provider?: string | null
  id: string
  payee_name: string
  amount: number
  currency: string
}

/** stopped: nobody signed, and this signing cannot be gone on with. The screen says why, and offers the ways on that are left (next-step). */
export type SigningFlowStage = 'method' | 'signing' | 'done' | 'stopped'

/**
 * The three calls the flow makes. The session routes by default; the payment
 * signing link's page (/betala/<token>) passes its token routes, which answer
 * the same shapes. `verification` false: the page has no session, so a
 * verification refusal names the problem and offers no form.
 */
export interface SigningClient {
  /** `psuAuthoriserId`: the Nordea Corporate Netbank logon id, when typed (Nordea only; never stored). */
  start(input: { orderIds: string[]; method: SigningMethod; personalNumber: string | null; psuAuthoriserId?: string | null }): Promise<SigningView>
  restart(input: { batchId: string; method: SigningMethod; personalNumber: string | null; psuAuthoriserId?: string | null }): Promise<SigningView>
  /** The other signatory's BankID for a signing the bank holds for them; the poll follows it. */
  secondSignature(input: { batchId: string; method: SigningMethod; personalNumber: string | null; psuAuthoriserId?: string | null }): Promise<SigningView>
  poll(input: { batchId: string; personalNumber: string | null; psuAuthoriserId?: string | null }, signal?: AbortSignal): Promise<SigningView>
  /**
   * Whether a failed poll ends the polling: asking again would get the same
   * answer, and the signing can no longer be followed from here. Absent, every
   * failure is asked again. The session poll leaves it out: its 404 may come
   * from the active company switched in another tab, which switching back
   * undoes while the BankID still runs, and its 401 from a failed session read.
   */
  pollEnds?: (failure: unknown) => boolean
  verification?: boolean
  /**
   * A signing link to the other signatory can be sent from here, when the
   * bank waits for them (Skicka en länk). Absent on the link's own page: the
   * firmatecknare there has no login to send one with.
   */
  signingLinks?: boolean
  /**
   * This month's bank payments against the cap, for a session that can read
   * them and ask for more (Begär fler betalningar). Absent on the payment
   * signing link: the firmatecknare has no login, and a refusal at the cap
   * names who can ask instead.
   */
  usage?: () => Promise<BankPaymentsUsage>
  /**
   * The payment signing link: a start signs every payment of the link,
   * whatever it is asked for. One that holds a payment the bank refused is
   * not signed anew from here: it would be refused again.
   */
  ordersFixed?: boolean
}

const SESSION_SIGNING_CLIENT: SigningClient = {
  start: startSigning,
  restart: restartSigning,
  secondSignature: startSecondSignature,
  poll: pollSigning,
  verification: true,
  signingLinks: true,
  usage: () => fetchBankPaymentsUsage(),
}

interface BankIdSigningFlowProps {
  /** Approved orders to sign, all from one account and one currency (the server refuses otherwise). */
  orders: SigningOrderSummary[]
  /** The person has a number on file (availability.signer_known); otherwise a personnummer is typed. */
  signerKnown: boolean
  /** The number on file was typed in this company before and may be somebody else's (availability.signer_remembered): the flow never starts by itself on it. */
  signerRemembered?: boolean
  /** Payments from the paying account are signed by the company's owner alone (ownerMustSignFor): asked for a number, the flow says whose. */
  ownerMustSign?: boolean
  /** Rendered in the footer next to the flow's own buttons (the dialog's close button). */
  closeButton: React.ReactNode
  /** Called the first time payments were sent to the bank, whatever the bank then answers. */
  onSentToBank?: () => void
  /** Called with every stage change, so a parent can keep its title in step. */
  onStageChange?: (stage: SigningFlowStage) => void
  /**
   * Start the QR signing at once when the person has a BankID login on file:
   * no method step to click through. Not on a remembered number
   * (signerRemembered), where the method step asks who signs. A computer
   * only: a phone opens on the method step with BankID on this device first
   * (signing-method).
   */
  autoStart?: boolean
  /** The bank the payments leave from, named with its mark on the signing step. */
  bankName?: string | null
  /**
   * Back from the bank's own page (the redirect method), or the signing link
   * reopened: the signing to pick up at its poll. ok waits for the bank's
   * answer, and shows its QR when it has one; error shows the bank's code
   * while the poll settles, then offers to try again.
   */
  resume?: PaymentSigningReturn | null
  /** Where the calls go; the session routes when absent. */
  client?: SigningClient
  /**
   * A signing of these orders the bank already holds, unsigned, in a signing
   * nobody is in (Signera igen, isSignableAgain): the method step signs it
   * again instead of starting a new one.
   */
  pendingBatchId?: string | null
  /** A personnummer typed before the page reloaded (the bank's own page in between). */
  initialPersonalNumber?: string | null
  /**
   * A signing the bank holds for another signatory, at a bank that takes that
   * signature here: the method step signs it as that signatory, whose
   * personnummer is typed.
   */
  secondSignatureBatchId?: string | null
  /** The result offers Kontrasignera when the bank waits for another signatory here; false where the link that signed is spent. */
  offerSecondSignature?: boolean
  /** Called when a signing link was sent from the flow (Skicka en länk, Be någon annan signera): the parent reloads its list on close. */
  onLinkIssued?: () => void
  /**
   * The payments made anew from another account (Välj ett annat konto), where
   * the parent has one to pick. Given those the bank let go, approved and
   * unsigned, which are taken out of the way first.
   */
  onOtherAccount?: (letGo: string[]) => Promise<void>
  /** The payment made by hand in the bank instead, where the parent shows what to type there. Given the same. */
  onPayInBank?: (letGo: string[]) => Promise<void>
}

/**
 * The signing is over, one way or the other: show where each payment stands.
 * Not a BankID that ended unsigned whose orders the server let go to be
 * signed anew (signsAnew): the flow stays on its signing step and offers that.
 */
export function signingFinished(view: SigningView): boolean {
  return (
    view.status === 'signed' ||
    view.status === 'awaiting_second_signer' ||
    view.status === 'rejected' ||
    view.status === 'cancelled' ||
    (view.status === 'failed' && !signsAnew(view))
  )
}

/**
 * Where the flow goes after an answer. The bank refused the whole signing for
 * a payment it names and nothing can be signed from here: stopped, which says
 * which payment and why. On the signing link (ordersFixed) that holds also
 * when the other payments were let go: the link signs all of its payments,
 * the refused one with them. A signing that ended unsigned, with nothing in
 * this answer to sign anew, is stopped too, never done: the dialogs title done
 * "the payments were sent". While the server still follows it at the bank
 * (followsStop), the signing step waits for what comes of that.
 */
export function stageAfter(view: SigningView, ordersFixed = false): SigningFlowStage {
  const refused = view.status === 'failed' && (view.refused_payments?.length ?? 0) > 0
  if (refused && ordersFixed) return 'stopped'
  if (followsStop(view)) return 'signing'
  if ((view.status === 'failed' || view.status === 'cancelled') && !signsAnew(view)) return 'stopped'
  return signingFinished(view) ? 'done' : 'signing'
}

/**
 * Why a BankID that ended left the screen stopped: a refusal, of the signing
 * or of a payment in it, in its own words. Any other failure's words say to
 * sign again, or to look at each payment: said instead is when the payments
 * the bank still keeps (`kept` of the `of` in the signing) can be signed, or
 * that the page loaded again says where they stand.
 */
export function stoppedText(
  t: Parameters<typeof providerCodeText>[0] & ((key: string, values: Record<string, number>) => string),
  code: string | null | undefined,
  kept = 0,
  of = kept,
): string {
  const why = isRefusalCode(code ?? null) ? providerCodeText(t, code) : null
  return why ?? (kept > 0 ? t('signing_still_kept', { count: kept, of }) : t('signing_poll_ended'))
}

/** Failures whose words say to try again and nothing else that helps. */
const SAYS_TRY_AGAIN: ReadonlySet<string> = new Set(['SIGNING_UNSUCCESSFUL', ...BANKID_ENDED_BY_PERSON])

/**
 * Why nothing was signed, on the signing step: the bank's reason in its own
 * words, but for those that say to try again (SAYS_TRY_AGAIN) while the bank
 * still holds the payments (`waits`): nobody can until it lets go of them.
 */
export function unsignedText(t: { has: (key: string) => boolean; (key: string, values?: Record<string, string>): string }, code: string | null, waits: boolean): string {
  if (code && refusesSigningForGood(code)) return providerCodeText(t, code) ?? t('signing_failed_permanent', { code })
  if (waits && code && SAYS_TRY_AGAIN.has(code)) return t('signing_ended')
  return providerCodeText(t, code) ?? t(isUnexplainedStop(code) ? 'provider_SCA_FAILED' : waits ? 'signing_ended' : 'signing_failed')
}

/** Refusals that say what to do instead of signing: for a session, on the payment signing link, and at a bank that signs on its own page only. */
const SIGNING_OVER_CODES: ReadonlySet<string> = new Set([
  'PAYMENT_SIGNING_NOT_REPEATABLE',
  'PAYMENT_SIGNING_LINK_NOT_REPEATABLE',
  'PAYMENT_SIGNING_REDIRECT_UNSUPPORTED',
])

/** The bank's code on a refused start, or null. */
function refusedStartCode(error: unknown): string | null {
  const body = error instanceof PaymentsClientError ? error.body : null
  return (body as { error?: { details?: { provider_code?: string } } } | null | undefined)?.error?.details?.provider_code ?? null
}

/**
 * A refused start in words: the bank's own reason where its code has a
 * sentence, else the server's. Where signing is over for good, what to do
 * instead (the server's) goes before why.
 */
export function refusedStartText(t: Parameters<typeof providerCodeText>[0], error: unknown, locale: ErrorLocale): string {
  const refused = error instanceof PaymentsClientError ? error : null
  const reason = refused?.code && SIGNING_OVER_CODES.has(refused.code) ? null : providerCodeText(t, refusedStartCode(error))
  return reason ?? getErrorMessage(refused?.body ?? null, { locale })
}

/**
 * The bank refused a start for good: the server has let the payments go from
 * that signing, to be signed anew, so starting the same one again would only
 * be answered that nothing is left in it.
 */
export function refusedForGood(error: unknown): boolean {
  return refusesSigningForGood(refusedStartCode(error))
}

/** A signing refused for good, at its start or in its BankID, with no payment left in it: it let go of all of them. */
function letGoOfAll(signing: Pick<SigningView, 'orders'> | null, code: string | null | undefined): boolean {
  return (signing?.orders.length ?? 0) === 0 && refusesSigningForGood(code)
}

/**
 * Such a signing whose payments wait under Att signera as before it, to be
 * signed there: the stopped screen says so, or a person would make them a
 * second time. Not at a bank that signs on its own page only, nor from an
 * account the bank refuses: there, signing them again changes nothing.
 */
export function waitsToBeSignedAgain(signing: Pick<SigningView, 'orders'> | null, code: string | null | undefined): boolean {
  return letGoOfAll(signing, code) && code !== 'SCA_REDIRECT_UNSUPPORTED' && !refusesPayingAccount(code)
}

/**
 * The payments for which the bank refused the whole signing, one sentence
 * each: whose, and why. Null when the bank named none, or when the payee of
 * one is not on this screen: the signing's own failure is shown then.
 */
export function refusedPaymentTexts(
  t: Parameters<typeof providerCodeText>[0] & ((key: string, values: Record<string, string>) => string),
  signing: Pick<SigningView, 'refused_payments'> | null,
  orders: ReadonlyArray<Pick<SigningOrderSummary, 'id' | 'payee_name'>>,
): Array<{ id: string; text: string }> | null {
  const named = (signing?.refused_payments ?? []).flatMap(({ id, code }) => {
    const payee = orders.find((o) => o.id === id)?.payee_name
    return payee ? [{ id, text: t('signing_refused_payment', { payee, reason: providerCodeText(t, code) ?? t('signing_refused_reason', { code }) }) }] : []
  })
  return named.length > 0 ? named : null
}

/**
 * The other payments of a signing the bank refused for one of them. Those
 * let go left the signing, and nobody signed them. One still in it the bank
 * took all the same (it may refuse a part of a basket,
 * BASKET_PAYMENTS_PARTIALLY_REJECTED) or has not confirmed the cancel of: it
 * may be paid, so it is listed with where it stands.
 */
export function restOfRefusedSigning<T extends { id: string }>(
  signing: Pick<SigningView, 'orders' | 'refused_payments'> | null,
  orders: readonly T[],
): { listed: boolean; unsigned: T[] } {
  const refused = new Set((signing?.refused_payments ?? []).map((r) => r.id))
  const inSigning = new Set((signing?.orders ?? []).map((o) => o.id))
  const rest = orders.filter((o) => !refused.has(o.id))
  const unsigned = rest.filter((o) => !inSigning.has(o.id))
  return { listed: unsigned.length < rest.length, unsigned }
}

/**
 * The payments a signing let go, as far as its answer tells: approved again,
 * and signed by nobody. None when it only says that the signing is over: they
 * may be in another by now.
 */
export function ordersLetGo<T extends { id: string }>(
  signing: Pick<SigningView, 'status' | 'orders' | 'sign_anew' | 'refused_payments'> | null,
  orders: readonly T[],
  code: string | null | undefined,
): T[] {
  if (signing && signsAnew(signing)) return orders.filter((o) => signing.sign_anew!.includes(o.id))
  if (signing && signing.orders.length === 0 && !signing.refused_payments?.length && !letGoOfAll(signing, code)) return []
  const approved = new Set((signing?.orders ?? []).filter((o) => o.status === 'approved').map((o) => o.id))
  return [...restOfRefusedSigning(signing, orders).unsigned, ...orders.filter((o) => approved.has(o.id))]
}

/** The view a return from the bank's page starts from: the signing waits, and the first poll tells the truth. */
function resumedView(batchId: string): SigningView {
  return { batch_id: batchId, status: 'awaiting_signature', challenge: null, failure_code: null, step: null, orders: [] }
}

/**
 * Signera: one BankID for the selected payments. Four stages:
 *   method:  choose QR or this device (and type a personnummer when none is on file;
 *            at Nordea, optionally the Corporate Netbank logon id beneath it)
 *   signing: the challenge, polled every second; an abandoned signing offers to start again.
 *            A bank that signs on its own page gets one line and one button,
 *            Fortsätt till {bank}; coming back from it (resume), the stage
 *            waits for the bank's answer without a QR, unless the bank's
 *            answer brings one: a signing in our screen, reopened.
 *   stopped: nobody signed: why, and the way on that fits the bank's reason
 *            (nextStepsAfter)
 *   done:    where each payment stands at the bank; one the bank is still
 *            confirming after the BankID reads as such (not as waiting for a
 *            signature) and is read again for a few minutes
 * The flow never approves anything: it only signs orders that are already
 * approved (Godkänn and Signera are never one button).
 */
export function BankIdSigningFlow(props: BankIdSigningFlowProps) {
  if (props.orders.length > 0 && props.orders.every(o => o.provider === 'northmill')) return <NorthmillSigningFlow {...props} />
  return <OpenPaymentsSigningFlow {...props} />
}

function OpenPaymentsSigningFlow({
  orders,
  signerKnown,
  signerRemembered = false,
  ownerMustSign = false,
  closeButton,
  onSentToBank,
  onStageChange,
  autoStart = false,
  bankName = null,
  resume = null,
  client = SESSION_SIGNING_CLIENT,
  pendingBatchId = null,
  initialPersonalNumber = null,
  secondSignatureBatchId = null,
  offerSecondSignature = true,
  onLinkIssued,
  onOtherAccount,
  onPayInBank,
}: BankIdSigningFlowProps) {
  const t = useTranslations('bank_payments')
  const locale = useLocale() as ErrorLocale

  const [stage, setStageState] = useState<SigningFlowStage>(resume ? 'signing' : 'method')
  const [method, setMethod] = useState<SigningMethod>(resume ? 'redirect' : 'qr')
  const [personalNumber, setPersonalNumber] = useState(() => initialPersonalNumber ?? (resume && recallTypedPersonalNumber(resume.batchId)) ?? '')
  const [psuAuthoriserId, setPsuAuthoriserId] = useState('')
  const [psuAuthoriserIdInvalid, setPsuAuthoriserIdInvalid] = useState(false)
  const [busy, setBusy] = useState(false)
  // A start, retry or verification that was refused says so in the step's
  // footer, where it was pressed, never in a toast. Cleared by the next press.
  const [actionFailure, setActionFailure] = useState<string | null>(null)
  const [signing, setSigning] = useState<SigningView | null>(resume ? resumedView(resume.batchId) : null)
  const [refusal, setRefusal] = useState<'verification' | 'redirect' | null>(null)
  /** A signing refused at the month's cap on bank payments: the numbers it carried. */
  const [allowance, setAllowance] = useState<BankPaymentsAllowanceRefusal | null>(null)
  /** This month's bank payments against the cap; null until read, or where it cannot be (the signing link). */
  const [usage, setUsage] = useState<BankPaymentsUsage | null>(null)
  /** Where the verification stands when a signing was refused for it: the line names the state and the way out. */
  const [verification, setVerification] = useState<CompanyVerification | null>(null)
  /** The form opened from this refusal, so it can be opened again. */
  const [verificationUrl, setVerificationUrl] = useState<string | null>(null)
  /** Set while the flow was reopened by a return from the bank's own page; cleared by the next start. */
  const [returned, setReturned] = useState<PaymentSigningReturn | null>(resume)
  /** The stopped stage: a refused start, or start again, left its payments where that signing reaches them no more (crm#1357). The sentence that says so, and the bank's code, which decides the way on. */
  const [stopped, setStopped] = useState<{ sentence: string; code: string | null } | null>(null)
  /** The signing whose poll ended at an answer that asking again cannot change (client.pollEnds). */
  const [pollEndedFor, setPollEndedFor] = useState<string | null>(null)
  /** The signing this flow gives the second signature to, as the other signatory; null for a first signature. */
  const [second, setSecond] = useState<string | null>(secondSignatureBatchId)
  /** Skicka en länk: the payments that wait for the other signatory, while the link form is open in place of the flow. */
  const [linkOrders, setLinkOrders] = useState<SigningOrderSummary[] | null>(null)
  /** A link is out for these payments: a second one would be refused while it is open. */
  const [linkSent, setLinkSent] = useState(false)
  /** The payments of the latest start, when they are fewer than the flow was given: the others were refused or are kept. */
  const [askedIds, setAskedIds] = useState<readonly string[] | null>(null)
  /** When the BankID the bank said is open already has ended by itself; until then it starts no other. */
  const [bankBusyUntil, setBankBusyUntil] = useState<number | null>(null)
  /** Välj ett annat konto, or Betala i banken i stället, while the payments here are taken out of the way. */
  const [leaving, setLeaving] = useState<'account' | 'bank' | null>(null)
  const sentToBank = useRef(false)
  // The bank's step, when it signs in several: which one, since when, and
  // which ones this signing has been through (a new one means a new QR).
  const [stepSince, setStepSince] = useState<number | null>(null)
  const [stepsSeen, setStepsSeen] = useState<SigningStep[]>([])
  const [now, setNow] = useState(() => Date.now())
  // A phone carries the BankID app and cannot scan its own screen: BankID on
  // this device is the filled button there, the QR the other (signing-method).
  const mobile = useSyncExternalStore(noSubscription, () => detectBankIdDevice().mobile, () => false)
  const leading = leadingSigningMethod({ mobile })
  const other = otherSigningMethod({ mobile })
  // On a phone the QR is for a BankID on another device, and its button says so.
  const methodLabel = (way: BankIdSigningWay) =>
    way === 'same_device' ? t('method_same_device') : mobile ? t('method_qr_other_device') : t('method_qr')

  const setStage = useCallback(
    (next: SigningFlowStage) => {
      setStageState(next)
      onStageChange?.(next)
    },
    [onStageChange],
  )

  // A resumed flow opens on the signing stage: the parent's title follows.
  const announcedResume = useRef(false)
  useEffect(() => {
    if (!resume || announcedResume.current) return
    announcedResume.current = true
    onStageChange?.('signing')
  }, [resume, onStageChange])

  // What the month still takes, read once: informational, the server decides.
  useEffect(() => {
    if (!client.usage) return
    let cancelled = false
    client.usage().then(
      (u) => {
        if (!cancelled) setUsage(u)
      },
      () => {
        // Without the counter the flow stands; a refusal at the cap still names the numbers.
      },
    )
    return () => {
      cancelled = true
    }
  }, [client])

  // Packs bought from the allowance line raise the cap now: the counter and a
  // refusal on screen show the new numbers, and the next start is not refused.
  const raiseIncluded = useCallback((included: number) => {
    setUsage((current) => withIncludedPayments(current, included))
    setAllowance((current) => withIncludedRefusal(current, included))
  }, [])
  // The charge opened from the allowance line: the refusal no longer holds, and the server's usage replaces the read one.
  const chargeOpened = useCallback((next: BankPaymentsUsage | null) => {
    if (next) setUsage(next)
    setAllowance(null)
  }, [])
  const asked = useMemo(() => (askedIds ? orders.filter((o) => askedIds.includes(o.id)) : orders), [orders, askedIds])
  const total = useMemo(() => asked.reduce((sum, o) => sum + Number(o.amount), 0), [asked])
  const currency = orders[0]?.currency ?? 'SEK'
  /** The server answered a start that it needs a number: the field is shown whatever the flow was told. */
  const [numberRequired, setNumberRequired] = useState(false)
  /** Signerar någon annan: the number on file is not the signer's, so theirs is typed for this signing. */
  const [otherSigner, setOtherSigner] = useState(false)
  /** The server asks the bank nothing more until the number of who signs is typed, which this screen has not got: back from the bank's page in another browser. */
  const [unnamed, setUnnamed] = useState(false)
  // The other signatory is named by their own number, whoever holds the screen.
  const needsPersonalNumber = asksForPersonalNumber({ signerKnown: signerKnown && !otherSigner, secondSignature: second !== null, numberRequired })
  // A signing the bank already holds keeps the number it was created with: only a new one can be somebody else's.
  const otherSignerOffered = !needsPersonalNumber && !ownerMustSign && pendingBatchId === null && signing === null
  const typedNumber = personalNumber.trim() || null
  // The paying account's bank is known by name here: Nordea gets the optional
  // Corporate Netbank logon id, sent with each call of this signing, never kept.
  const asksPsuAuthoriserId = takesPsuAuthoriserId({ name: bankName })
  const authoriser = asksPsuAuthoriserId ? normalizePsuAuthoriserId(psuAuthoriserId) : null
  const typedAuthoriser = authoriser?.ok ? authoriser.value : null
  /** A typed logon id the bank could not take: flagged before anything is sent. */
  function authoriserRefused(): boolean {
    const refused = authoriser !== null && !authoriser.ok
    setPsuAuthoriserIdInvalid(refused)
    return refused
  }
  const psuAuthoriserField = asksPsuAuthoriserId && (
    <PsuAuthoriserField value={psuAuthoriserId} onChange={setPsuAuthoriserId} invalid={psuAuthoriserIdInvalid} disabled={busy} />
  )
  // The personnummer field: on the method step when the flow asks (needsPersonalNumber), and on the retry
  // of a signing the server refused for a number (numberRequired), which keeps its signing as the target.
  const personalNumberField = (
    <label className="block space-y-2 text-[13px]">
      <span className="text-muted-foreground">{t(second ? 'second_signer_personal_number_label' : 'personal_number_label')}</span>
      <Input
        inputMode="numeric"
        autoComplete="off"
        value={personalNumber}
        onChange={(e) => setPersonalNumber(e.target.value)}
        placeholder={t('personal_number_placeholder')}
        className="w-[200px] tabular-nums"
      />
    </label>
  )

  const fail = useCallback(
    (title: string, error: unknown) => {
      const body = error instanceof PaymentsClientError ? error.body : null
      setActionFailure(`${title}: ${getErrorMessage(body, { locale })}`)
    },
    [locale],
  )

  /**
   * A poll answers where the signing stands; some banks repeat the challenge
   * on every poll (the animated QR), others send it once at the start. A
   * waiting view without a challenge keeps the one on screen.
   */
  function merge(prev: SigningView | null, view: SigningView): SigningView {
    const kept = keepsAccountHolderSigns(prev, view)
    return kept.status === 'awaiting_signature' && !kept.challenge && prev?.challenge ? { ...kept, challenge: prev.challenge } : kept
  }

  function applyView(view: SigningView) {
    setSigning((prev) => merge(prev, view))
    const next = stageAfter(view, client.ordersFixed)
    if (next !== 'signing') setStage(next)
  }

  function resetSteps() {
    setStepSince(null)
    setStepsSeen([])
  }

  /** `only`: some of the payments, those a stopped signing let go. */
  async function begin(chosen: SigningMethod, only: string[] | null = null) {
    if (authoriserRefused()) return
    setMethod(chosen)
    setRefusal(null)
    setAllowance(null)
    setReturned(null)
    setActionFailure(null)
    resetSteps()
    setBusy(true)
    // A BankID that ended unsigned: the orders it let go are signed in a new signing, never the spent one.
    const anew = only ?? (signing && signsAnew(signing) ? (signing.sign_anew ?? []) : null)
    if (anew) setAskedIds(anew)
    try {
      const signer = { method: chosen, personalNumber: typedNumber, psuAuthoriserId: typedAuthoriser }
      const view = second
        ? await client.secondSignature({ batchId: second, ...signer })
        : anew
          ? await client.start({ orderIds: anew, ...signer })
          : pendingBatchId && !askedIds
            ? await client.restart({ batchId: pendingBatchId, ...signer })
            : await client.start({ orderIds: asked.map((o) => o.id), ...signer })
      markSentToBank()
      setStopped(null)
      setSigning(view)
      setMethod(signingMethodOf(view.challenge, chosen))
      setStage(stageAfter(view, client.ordersFixed))
    } catch (error) {
      const code = error instanceof PaymentsClientError ? error.code : null
      waitOutOpenBankId(refusedStartCode(error))
      // The start moved the payments before it was refused (crm#1357): the
      // same start would only be refused again, as changed in the meantime.
      // A signing still waiting at the bank is signed again from here; one
      // that stopped (an unknown outcome, a refused payment) keeps its
      // sentence on screen instead of the start buttons. The list behind
      // reloads on close either way.
      const left = signingOfRefusedStart(error)
      // Refused for good, the payments left their signing: the list behind still shows them in it.
      if (left || refusedForGood(error)) markSentToBank()
      if (left) {
        if (left.status === 'created') {
          setSigning(left)
          setStage('signing')
          // The step says the bank's own reason itself, where its code has a sentence.
          if (!providerCodeText(t, left.failure_code)) setActionFailure(`${t('signing_start_failed_title')}: ${refusalSentence(error)}`)
        } else {
          followRefused(left, error)
        }
        return
      }
      // Asked for a number it did not ask for: back to the step with the field,
      // the signing kept, so a retry of a BankID that ended unsigned stays one.
      if (refusalAsksForNumber(code)) {
        setNumberRequired(true)
        setStage('method')
      }
      const overCap = allowanceRefusalOf(error)
      if (overCap) setAllowance(overCap)
      // The method step has a line of its own for these two; anywhere else the server's sentence says it.
      else if (code === 'PAYMENT_COMPANY_VERIFICATION_REQUIRED' && stage === 'method') {
        setRefusal('verification')
        readVerification()
      }
      else if (!second && refusedForGood(error)) stopOn(null, error)
      else if (code === 'PAYMENT_SIGNING_REDIRECT_UNSUPPORTED' && stage === 'method') setRefusal('redirect')
      else setActionFailure(`${t('signing_start_failed_title')}: ${refusalSentence(error)}`)
    } finally {
      setBusy(false)
    }
  }

  /** The bank waits for another signatory who signs here: the method step again, as that signatory. */
  function signSecond(batchId: string) {
    setSecond(batchId)
    setPersonalNumber('')
    setStage('method')
  }

  /** The first time payments reached the bank, or may have, whatever it answered: the parent reloads its list on close. */
  function markSentToBank() {
    if (sentToBank.current) return
    sentToBank.current = true
    onSentToBank?.()
  }

  function refusalSentence(error: unknown): string {
    return refusedStartText(t, error, locale)
  }

  /** The bank has a BankID open for the person: signing again is offered once that one has ended by itself. */
  const waitOutOpenBankId = useCallback((code: string | null | undefined) => {
    if (isOpenBankId(code)) setBankBusyUntil(Date.now() + OPEN_BANKID_ENDS_MS)
  }, [])

  /** Refused for one of its payments, the others are signed anew from here; else no start reaches them any more. */
  function followRefused(left: SigningView, error: unknown) {
    if (!signsAnew(left)) return stopOn(left, error)
    setStopped(null)
    setSigning(left)
    setStage(stageAfter(left, client.ordersFixed))
  }

  /** The verification as it stands, for the way on from a refusal for it. Best-effort: without it the first one is offered. */
  function readVerification() {
    if (client.verification !== false) fetchCompanyVerification({ refresh: true }).then(setVerification, () => setVerification(null))
  }

  /** This signing reaches its payments no more: what the refusal says, and the way on from it. */
  function stopOn(left: SigningView | null, error: unknown) {
    const code = refusedStartCode(error)
    if (asksForVerification(code)) readVerification()
    setSigning(left)
    setStopped({ sentence: refusalSentence(error), code })
    setStage('stopped')
  }

  async function restart(chosen: SigningMethod) {
    if (!signing) return
    if (authoriserRefused()) return
    setMethod(chosen)
    setReturned(null)
    setActionFailure(null)
    resetSteps()
    setBusy(true)
    try {
      const view = await client.restart({ batchId: signing.batch_id, method: chosen, personalNumber: typedNumber, psuAuthoriserId: typedAuthoriser })
      setAllowance(null)
      setMethod(signingMethodOf(view.challenge, chosen))
      applyView(view)
    } catch (error) {
      waitOutOpenBankId(refusedStartCode(error))
      // Asked for a number it did not ask for: the field shows on this retry, which keeps its signing.
      if (refusalAsksForNumber(error instanceof PaymentsClientError ? error.code : null)) setNumberRequired(true)
      const overCap = allowanceRefusalOf(error)
      // The bank takes no more BankID on the payments: the same start would only be refused again.
      const left = signingOfRefusedStart(error)
      if (overCap) setAllowance(overCap)
      else if (left && left.status !== 'created') followRefused(left, error)
      else if (refusedForGood(error)) stopOn(left, error)
      else setActionFailure(`${t('signing_start_failed_title')}: ${refusalSentence(error)}`)
    } finally {
      setBusy(false)
    }
  }

  // One automatic start per mount, a QR on a computer; a failed start lands on
  // the method stage where the person chooses again. A phone never starts by
  // itself: it stays on the method stage, where the person's tap starts BankID
  // on this device. The device is read here, not from the render: an effect
  // runs only in the browser.
  const autoStarted = useRef(false)
  useEffect(() => {
    if (!autoStart || needsPersonalNumber || (signerRemembered && !ownerMustSign) || autoStarted.current || orders.length === 0) return
    const chosen = autoStartSigningMethod(detectBankIdDevice())
    if (!chosen) return
    autoStarted.current = true
    void begin(chosen)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart, signerKnown])

  // The bank's own page replaces this one: the top window goes there (a popup
  // would lose the person on a phone and be blocked on a desktop), and the
  // bank sends it back to Betalningar with the signing named. A number typed
  // for it waits in this tab: on the way back the poll names who signed, and a
  // signing given again is theirs too, not whoever is logged in's.
  function continueToBank(url: string) {
    if (signing) keepTypedPersonalNumber(signing.batch_id, typedNumber)
    window.location.assign(url)
  }

  // The provider refused the signing, so a stored valid is stale: the
  // refusal reads it as not started, as it does without a state.
  const refusedState = verification && verification.state !== 'valid' ? verification.state : 'not_started'
  const verificationNext = verificationStep(refusedState, { formAtHand: verificationUrl !== null })

  async function openVerification() {
    if (verificationUrl && verificationNext === 'open_form') {
      window.open(verificationUrl, '_blank', 'noopener,noreferrer')
      return
    }
    setActionFailure(null)
    setBusy(true)
    try {
      const started = await startCompanyVerification()
      window.open(started.url, '_blank', 'noopener,noreferrer')
      setVerificationUrl(started.url)
      setVerification((current) => ({
        status: current?.status ?? 'unknown',
        valid_until: current?.valid_until ?? null,
        checked_at: current?.checked_at ?? null,
        state: started.state,
        link_expires_at: started.expires_at,
      }))
    } catch (error) {
      fail(t('verification_failed_title'), error)
    } finally {
      setBusy(false)
    }
  }

  // The refusal's way out follows the state (lib/payments/orders/readiness
  // verificationStep): a form already out is opened again (or replaced when
  // its link is not at hand), a lapsed one is renewed, a dead link is replaced.
  // Without a state the first verification is offered.
  const verificationAction = (() => {
    switch (verificationNext) {
      case 'open_form':
        return { label: t('open_verification_form'), onClick: openVerification }
      case 'new_link':
        return { label: t('new_verification_link'), onClick: openVerification }
      case 'renew':
        return { label: t('renew_company'), onClick: openVerification }
      case 'verify':
        return { label: t('verify_company'), onClick: openVerification }
      default:
        return undefined
    }
  })()

  // Poll while the person signs. One request at a time (the next is scheduled
  // when the previous answered), aborted and stopped on unmount or when the
  // signing leaves awaiting_signature.
  const batchId = signing?.batch_id ?? null
  const polling = stage === 'signing' && signing?.status === 'awaiting_signature' && !unnamed
  useEffect(() => {
    if (!polling || !batchId) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    const tick = async () => {
      try {
        const view = await client.poll({ batchId, personalNumber: typedNumber, psuAuthoriserId: typedAuthoriser }, controller.signal)
        if (stopped) return
        setSigning((prev) => merge(prev, view))
        setMethod((current) => signingMethodOf(view.challenge, current))
        const next = stageAfter(view, client.ordersFixed)
        if (next !== 'signing') {
          setStage(next)
          return
        }
        if (view.status !== 'awaiting_signature') return
      } catch (error) {
        // A missed poll (network, a 5xx) is retried on the next tick; an abort ends here.
        if (stopped) return
        if (refusalAsksForNumber(error instanceof PaymentsClientError ? error.code : null)) {
          setUnnamed(true)
          return
        }
        if (client.pollEnds?.(error)) {
          setPollEndedFor(batchId)
          return
        }
      }
      timer = setTimeout(tick, POLL_MS)
    }
    timer = setTimeout(tick, POLL_MS)
    return () => {
      stopped = true
      controller.abort()
      if (timer) clearTimeout(timer)
    }
  }, [polling, batchId, typedNumber, typedAuthoriser, setStage, client])

  // The number kept for the way back (continueToBank) goes when the signing is
  // over or its screen is left.
  const signingId = stage === 'signing' ? batchId : null
  useEffect(() => {
    if (!signingId) return
    return () => forgetTypedPersonalNumber(signingId)
  }, [signingId])

  // After the BankID the bank may have more to say, and the signing is read
  // again, with a growing pause, while the server follows it (follow_up): a
  // payment the bank is still confirming (crm desk #1267), or those it keeps
  // after it stopped the signing (followsStop). The server stops a few minutes
  // after the signing, then the status sync takes over; the pauses run out on
  // their own as well, and so does the wait on a stop (STOP_WAIT_MAX_MS).
  const followingStop = stage === 'signing' && followsStop(signing)
  const followingUp = followingStop || (stage === 'done' && signing?.follow_up === true)
  useEffect(() => {
    if (!followingUp || !batchId) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    let attempt = 0
    const tick = async () => {
      let over = false
      try {
        const view = await client.poll({ batchId, personalNumber: typedNumber, psuAuthoriserId: typedAuthoriser }, controller.signal)
        if (stopped) return
        setSigning(view)
        if (followingStop) setStage(stageAfter(view, client.ordersFixed))
        if (!view.follow_up) return
      } catch (error) {
        // A missed read is tried again after the next pause, unless asking again cannot change it; an abort ends here.
        if (stopped) return
        over = client.pollEnds?.(error) ?? false
      }
      attempt += 1
      const delay = over ? null : followUpDelayMs(attempt)
      if (delay !== null) timer = setTimeout(tick, delay)
      else if (followingStop) setStage('stopped')
    }
    const first = followUpDelayMs(0)
    if (first !== null) timer = setTimeout(tick, first)
    const longest = followingStop ? setTimeout(() => setStage('stopped'), STOP_WAIT_MAX_MS) : null
    return () => {
      stopped = true
      controller.abort()
      if (timer) clearTimeout(timer)
      if (longest) clearTimeout(longest)
    }
  }, [followingUp, followingStop, batchId, typedNumber, typedAuthoriser, setStage, client])

  // A new step from the bank: note when it began and that it happened.
  const step = signing?.status === 'awaiting_signature' ? (signing.step ?? null) : null
  const stepBatch = signing?.batch_id ?? null
  useEffect(() => {
    if (!step) return
    setStepSince(Date.now())
    setStepsSeen((seen) => (seen.includes(step) ? seen : [...seen, step]))
  }, [step, stepBatch])

  // A BankID that ended because another was open: the poll tells it, not a refused start.
  const endedWith = signing?.status === 'awaiting_signature' ? null : (signing?.failure_code ?? null)
  useEffect(() => waitOutOpenBankId(endedWith), [endedWith, stepBatch, waitOutOpenBankId])

  // The countdown ticks while a QR is on screen, and until signing again is offered.
  const bankBusyMs = bankBusyUntil === null ? 0 : Math.min(OPEN_BANKID_ENDS_MS, Math.max(0, bankBusyUntil - now))
  const counting = bankBusyMs > 0 || (stage === 'signing' && signing?.status === 'awaiting_signature' && stepSince !== null)
  useEffect(() => {
    if (!counting) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [counting])
  const secondsLeft = stepSince === null ? null : Math.max(0, QR_LIFETIME_S - Math.floor((now - stepSince) / 1000))
  const payeeLabel = orders.length === 1 ? orders[0]!.payee_name : t('several_payees', { count: orders.length })
  const bankLabel = bankName ?? t('bank_fallback_name')

  const statusLabel = (status: string) => {
    const key = `status_${status}`
    return t.has(key) ? t(key) : status
  }
  const bankLine = bankName ? (
    <p className="flex items-center justify-center gap-2 text-[13px] text-muted-foreground">
      <BankMark bankName={bankName} />
      <span>{t('sign_at_bank', { bank: bankName })}</span>
    </p>
  ) : null

  // A link to the other signatory names exactly the payments of the signing
  // that wait for them (the server's rule): those the bank answered for, or,
  // opened from the list with Kontrasignera, the orders given.
  const waitingIds = signing ? new Set(signing.orders.filter((o) => o.status === 'awaiting_second_signer').map((o) => o.id)) : null
  const waitingOrders = waitingIds ? orders.filter((o) => waitingIds.has(o.id)) : orders
  const canSendLink = client.signingLinks === true && !linkSent && waitingOrders.length > 0 && (waitingIds === null || waitingOrders.length === waitingIds.size)

  if (linkOrders) {
    // Closed or sent, the flow is back where it was: the dialog's own close ends it.
    return (
      <RequestSigningLinkPanel
        orders={linkOrders}
        onClose={() => setLinkOrders(null)}
        onIssued={() => {
          setLinkSent(true)
          onLinkIssued?.()
        }}
      />
    )
  }

  // Why the bank refused the whole signing, when it was for one of its payments, and how the others are paid.
  const refusedTexts = refusedPaymentTexts(t, signing, orders)
  const rest = restOfRefusedSigning(signing, asked)

  // The way on from a signing nobody signed, by the bank's reason: the best first, as the filled button.
  const reason = stopped ? stopped.code : (signing?.refused_payments?.[0]?.code ?? signing?.failure_code ?? null)
  const over = !second && (stage === 'stopped' || (stage === 'signing' && signing !== null && signsAnew(signing) && !followingStop))
  const letGo = ordersLetGo(signing, asked, reason)
  const letGoIds = letGo.map((o) => o.id)
  const bankKeepsNone = nothingAtBank(signing, letGo.length)
  // Sent to somebody else, the payments wait for that signature.
  const steps =
    over && !client.ordersFixed && !linkSent
      ? stepsOffered(reason, {
          letGo: letGo.length,
          nothingAtBank: bankKeepsNone,
          otherAccount: onOtherAccount !== undefined,
          signingLink: client.signingLinks === true && !ownerMustSign,
        })
      : []
  // A signing this screen did not start may have been in the name of somebody else. Payments made anew go out in the
  // name of the person logged in, or of who signed last (signerRemembered): said beside the button that makes them.
  const nameMayChange = (resume !== null || pendingBatchId !== null) && !typedNumber && !needsPersonalNumber && !ownerMustSign
  // Without the payments the bank refused or keeps, it is the others that are signed.
  const againLabel = letGo.length < asked.length ? t('sign_others', { count: letGo.length }) : t('try_again')

  /** Somewhere else than here: what was let go is taken out of the way, and the parent goes on. */
  async function leaveFor(step: 'account' | 'bank', go: (letGo: string[]) => Promise<void>) {
    setActionFailure(null)
    setLeaving(step)
    try {
      await go(letGoIds)
    } catch (error) {
      fail(t('next_failed_title'), error)
    } finally {
      setLeaving(null)
    }
  }

  /** Somebody else at the same screen, whose number is typed. */
  function signHereAsAnother() {
    setAskedIds(letGoIds)
    setPersonalNumber('')
    setSigning(null)
    setStopped(null)
    setActionFailure(null)
    setOtherSigner(true)
    setStage('method')
  }

  const asAnotherLine = (
    <p className="text-xs text-muted-foreground">
      {t.rich(signerRemembered ? 'remembered_signer' : 'other_signer', {
        link: (chunks) => (
          <button type="button" className={QUIET_LINK_CLASS} onClick={signHereAsAnother} disabled={busy || leaving !== null}>
            {chunks}
          </button>
        ),
      })}
    </p>
  )

  const stepButtons = (shown: readonly NextStep[], filled = true) =>
    shown.map((step, i) => {
      const variant = filled && i === 0 ? 'default' : 'outline'
      const disabled = busy || leaving !== null
      if (step === 'signer') return <RequestSigningLinkButton key={step} variant={variant} onClick={() => setLinkOrders(letGo)} disabled={disabled} />
      if (step === 'account') {
        return (
          <Button key={step} variant={variant} onClick={() => onOtherAccount && leaveFor('account', onOtherAccount)} loading={leaving === 'account'} disabled={disabled}>
            {t('next_other_account')}
          </Button>
        )
      }
      return (
        <Button key={step} variant={variant} onClick={() => begin(leading, letGoIds)} loading={busy} disabled={disabled || bankBusyMs > 0}>
          {againLabel}
        </Button>
      )
    }).reverse()
  const payInBankLine = onPayInBank && payableByHand(reason, bankKeepsNone) && !linkSent && (over || (stage === 'method' && !second && actionFailure !== null)) && (
    <p className="text-xs text-muted-foreground">
      {t.rich('pay_in_bank_instead', {
        link: (chunks) => (
          <button type="button" className={QUIET_LINK_CLASS} onClick={() => leaveFor('bank', onPayInBank)} disabled={busy || leaving !== null}>
            {chunks}
          </button>
        ),
      })}
    </p>
  )
  const bankBusyLine = bankBusyMs > 0 && <p className="text-[13px] tabular-nums text-muted-foreground">{t('signing_again_in', { time: clockLeft(bankBusyMs) })}</p>
  const refusedLines = refusedTexts && (
    <div className="space-y-2 text-left">
      {refusedTexts.map(({ id, text }) => (
        <AttnLine key={id}>{text}</AttnLine>
      ))}
      {rest.unsigned.length > 0 && !refusesPayingAccount(reason) && (
        <p className="text-[13px] text-muted-foreground">
          {rest.listed
            ? t(client.ordersFixed ? 'signing_refused_unsigned_link' : 'signing_refused_unsigned', {
                count: rest.unsigned.length,
                payments: rest.unsigned.map((o) => `${o.payee_name} ${formatCurrency(Number(o.amount), o.currency)}`).join(', '),
              })
            : t(client.ordersFixed ? 'signing_refused_rest_link' : 'signing_refused_rest')}
        </p>
      )}
    </div>
  )

  // The menu it names is a company's: the holder of a private account has another.
  const limitLine = !linkSent && !ownerMustSign && raisesLimitInSwedbank(reason, bankName) && <p className="text-[13px] text-muted-foreground">{t('limit_in_swedbank')}</p>
  // Those the bank has not let go of.
  const kept = (signing?.orders ?? []).filter((o) => o.signing_stopped).length
  // What to do where no button does it.
  const waits = over
    ? waitingText(reason, { letGo: letGo.length, waits: waitsToBeSignedAgain(signing, reason) ? asked.length : 0, kept, steps, linkSent, onLink: client.ordersFixed === true })
    : null
  const waitsLine = waits && <p className="text-[13px] text-muted-foreground">{t(waits.key, { count: waits.count })}</p>
  // Said of those kept, unless the line above is about them already (stoppedText). A signing link's page has no Betalningar to name.
  const reasonAbove = refusedLines !== null || stopped !== null || isRefusalCode(signing?.failure_code ?? null)
  const keptLine = over && kept > 0 && reasonAbove && !client.ordersFixed && <p className="text-[13px] text-muted-foreground">{t('signing_still_kept', { count: kept, of: asked.length })}</p>

  // Nothing was signed, but the bank kept a payment: those it kept are listed, as the payments are when they are signed.
  const listsKept = refusedLines ? rest.listed : !stopped && !client.ordersFixed && (signing?.orders.length ?? 0) > 0
  if (stage === 'stopped' && !listsKept) {
    return (
      <div className="space-y-4">
        {bankLine}
        {allowance ? (
          <BankPaymentsAllowanceLine usage={usage} count={letGo.length} refusal={allowance} canRequest={Boolean(client.usage)} onIncluded={raiseIncluded} onOpened={chargeOpened} />
        ) : (
          !linkSent &&
          (refusedLines ?? (
            <AttnLine action={asksForVerification(reason) && client.verification !== false ? verificationAction : undefined}>
              {stopped?.sentence ?? stoppedText(t, signing?.failure_code)}
            </AttnLine>
          ))
        )}
        {limitLine}
        {keptLine}
        {waitsLine}
        {steps.includes('again') && bankBusyLine}
        {(steps.includes('signer') || (steps.includes('again') && nameMayChange)) && asAnotherLine}
        {payInBankLine}
        <DialogFooter>
          {actionFailure && <DialogFailure>{actionFailure}</DialogFailure>}
          {closeButton}
          {stepButtons(steps)}
        </DialogFooter>
      </div>
    )
  }

  if (stage === 'method') {
    const disabled = busy || leaving !== null || bankBusyMs > 0 || orders.length === 0 || (needsPersonalNumber && !typedNumber)
    return (
      <div className="space-y-4">
        {bankLine}
        {second && <p className="text-[13px] leading-relaxed">{t('second_signature_intro', { bank: bankLabel })}</p>}
        <p className="text-[13px] text-muted-foreground">
          {t('sign_summary', { count: asked.length, total: formatCurrency(total, currency) })}
          {!isKronorCurrency(currency) && <> {t('sign_abroad_note')}</>}
        </p>
        {needsPersonalNumber && ownerMustSign && !second && <p className="text-[13px] leading-relaxed">{t('signing_account_holder_signs')}</p>}
        {needsPersonalNumber && personalNumberField}
        {otherSignerOffered && (
          <p className="text-xs text-muted-foreground">
            {t.rich(signerRemembered ? 'remembered_signer' : 'other_signer', {
              link: (chunks) => (
                <button type="button" className={QUIET_LINK_CLASS} onClick={() => setOtherSigner(true)}>
                  {chunks}
                </button>
              ),
            })}
          </p>
        )}
        {psuAuthoriserField}
        {second && canSendLink && (
          <p className="text-xs text-muted-foreground">
            {t('second_signer_elsewhere')}{' '}
            <button type="button" className={QUIET_LINK_CLASS} onClick={() => setLinkOrders(waitingOrders)}>
              {t('second_signer_send_link')}
            </button>
          </p>
        )}
        {refusal === 'verification' && (
          <AttnLine action={client.verification === false ? undefined : verificationAction}>
            {verification && verification.state !== 'not_started' && verification.state !== 'valid' ? (
              <VerificationStateText verification={verification} />
            ) : (
              t('verify_required')
            )}
          </AttnLine>
        )}
        {refusal === 'redirect' && <AttnLine>{t('signing_redirect_unsupported')}</AttnLine>}
        <BankPaymentsAllowanceLine usage={usage} count={asked.length} refusal={allowance} canRequest={Boolean(client.usage)} onIncluded={raiseIncluded} onOpened={chargeOpened} />
        {bankBusyLine}
        {payInBankLine}
        <DialogFooter>
          {actionFailure ? <DialogFailure>{actionFailure}</DialogFailure> : <DialogConsequence>{t('sign_consequence')}</DialogConsequence>}
          {closeButton}
          <Button variant="outline" onClick={() => begin(other)} loading={busy && method === other} disabled={disabled}>
            {methodLabel(other)}
          </Button>
          <Button onClick={() => begin(leading)} loading={busy && method === leading} disabled={disabled}>
            {methodLabel(leading)}
          </Button>
        </DialogFooter>
      </div>
    )
  }

  if (stage === 'signing' && signing?.status === 'awaiting_signature' && pollEndedFor === signing.batch_id) {
    // The QR on screen no longer renews, so it is taken away.
    return (
      <div className="space-y-4 text-center">
        <AttnLine className="text-center">{t('signing_poll_ended')}</AttnLine>
        <DialogFooter>{closeButton}</DialogFooter>
      </div>
    )
  }

  if (stage === 'signing' && unnamed) {
    return (
      <div className="space-y-4">
        {bankLine}
        <p className="text-[13px] leading-relaxed">{t('signing_unnamed', { bank: bankLabel })}</p>
        {personalNumberField}
        <DialogFooter>
          {closeButton}
          <Button onClick={() => setUnnamed(false)} disabled={!normalizePersonalNumber(personalNumber)}>
            {t('signing_unnamed_continue')}
          </Button>
        </DialogFooter>
      </div>
    )
  }

  if (stage === 'signing' && signing) {
    const failure = signing.failure_code
    const permanent = refusesSigningForGood(failure)
    const waiting = signing.status === 'awaiting_signature'
    // Signed again: the same signing while its payments wait at the bank
    // (created), or a new one over the orders the server let go (signsAnew).
    const anew = signsAnew(signing)
    const signableAgain = !permanent && (signing.status === 'created' || (anew && nextStepsAfter(reason).includes('again')))
    const signAgain = (way: SigningMethod) => (anew ? begin(way) : restart(way))
    const signAgainWaits = busy || leaving !== null || bankBusyMs > 0
    // Stopped, and the server still asks the bank: for the reason when the bank gave none, and until its payments can be signed anew.
    const asksWhy = followingStop && !refusedLines && isUnexplainedStop(failure)
    const anotherStep = step !== null && stepsSeen.length > 1
    // The bank's own page: the method asked for, or the approach the bank imposed.
    const redirect = method === 'redirect' || signing.challenge?.approach === 'redirect'
    const redirectUrl = signing.challenge?.approach === 'redirect' ? signing.challenge.redirectUrl : null
    // Back from the bank's page, or still waiting for its link: nothing to click, the poll decides.
    const redirectWaiting = redirect && (returned !== null || !redirectUrl)
    const qrFooter = (
      <>
        <p className="text-[13px] text-muted-foreground">{t('signing_qr_hint')}</p>
        {secondsLeft !== null && (
          <p className={cn('text-xs tabular-nums', secondsLeft > 0 ? 'text-muted-foreground' : 'text-foreground')}>
            {secondsLeft > 0 ? t('qr_seconds_left', { seconds: secondsLeft }) : t('qr_maybe_expired')}
          </p>
        )}
      </>
    )
    return (
      <div className="space-y-4 text-center">
        {waiting && bankLine}
        {saysAccountHolderSigns(signing, second !== null) && <p className="text-[13px] leading-relaxed">{t('signing_account_holder_signs')}</p>}
        {waiting && redirect && (
          <div className="space-y-3">
            {/* More than the bank takes with a BankID: on its page the person signs with its security device. Back from it, only the first poll says which. */}
            {!returned && !signing.bankid_limit && <BankIdMark className="mx-auto" size={24} />}
            <p className={redirectWaiting ? 'text-[13px] text-muted-foreground' : 'text-[13px] leading-relaxed'}>
              {redirectWaiting
                ? t('redirect_waiting', { bank: bankLabel })
                : signing.bankid_limit
                  ? t('redirect_intro_limit', { bank: bankLabel, limit: signing.bankid_limit })
                  : t('redirect_intro', { bank: bankLabel })}
            </p>
            {returned?.result === 'error' && <AttnLine className="text-center">{providerCodeText(t, returned.code) ?? t('signing_returned_error')}</AttnLine>}
          </div>
        )}
        {waiting && !redirect && step && (
          <div className="space-y-1">
            <p className="text-[13px] text-muted-foreground">{t('steps_intro')}</p>
            <p className="text-[13px] font-medium">
              {t('step_heading', { n: STEP_ORDER.indexOf(step) + 1 })}: {t(`step_${step}`, { payee: payeeLabel })}
            </p>
            {anotherStep && <AttnLine>{t('step_new_qr')}</AttnLine>}
          </div>
        )}
        {waiting && !redirect && signing.challenge?.qrData && (
          <>
            <BankIdChallengeQr data={signing.challenge.qrData} label={t('qr_label')} />
            {qrFooter}
          </>
        )}
        {waiting && !redirect && !signing.challenge?.qrData && signing.challenge?.qrImage && (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={signing.challenge.qrImage}
              alt={t('qr_label')}
              className={cn('mx-auto h-[200px] w-[200px] rounded-lg bg-white p-1 shadow-raised', anotherStep ? 'ring-[1.5px] ring-strong' : '')}
            />
            {qrFooter}
          </>
        )}
        {waiting && !redirect && !signing.challenge?.qrData && !signing.challenge?.qrImage && signing.challenge?.autostartToken && (
          <>
            <p className="text-[13px] text-muted-foreground">{t('signing_same_device_hint')}</p>
            <Button asChild>
              <a href={bankIdAutostartHref(signing.challenge.autostartToken)}>{t('open_bankid')}</a>
            </Button>
          </>
        )}
        {waiting && !redirect && !signing.challenge?.qrData && !signing.challenge?.qrImage && !signing.challenge?.autostartToken && (
          <p className="text-[13px] text-muted-foreground">{t('signing_waiting')}</p>
        )}
        {!waiting && (failure || signing.status === 'created') && (
          <div className="space-y-3">
            {allowance ? (
              <BankPaymentsAllowanceLine usage={usage} count={signing.orders.length} refusal={allowance} canRequest={Boolean(client.usage)} onIncluded={raiseIncluded} onOpened={chargeOpened} />
            ) : refusedLines ? (
              refusedLines
            ) : asksWhy ? null : (
              <AttnLine>{unsignedText(t, failure, followingStop)}</AttnLine>
            )}
            {followingStop && (
              <p className="text-[13px] text-muted-foreground">
                {asksWhy ? t('signing_reason_waiting') : t('signing_release_waiting', { count: signing.orders.filter((o) => o.signing_stopped).length })}
              </p>
            )}
            {waitsLine}
            {signableAgain && numberRequired && (
              <div className="space-y-2 text-left">
                {ownerMustSign && !second && <p className="text-[13px] leading-relaxed">{t('signing_account_holder_signs')}</p>}
                {personalNumberField}
              </div>
            )}
            {signableAgain && psuAuthoriserField && <div className="text-left">{psuAuthoriserField}</div>}
            {signableAgain && bankBusyLine}
            {signableAgain && redirect && (
              <div className="flex justify-center">
                <Button onClick={() => signAgain('redirect')} loading={busy} disabled={signAgainWaits}>
                  {anew ? againLabel : t('try_again')}
                </Button>
              </div>
            )}
            {signableAgain && anew && nameMayChange && asAnotherLine}
            {signableAgain && !redirect && (
              <div className="flex flex-wrap justify-center gap-2">
                <Button variant="outline" onClick={() => signAgain(other)} loading={busy && method === other} disabled={signAgainWaits}>
                  {methodLabel(other)}
                </Button>
                <Button onClick={() => signAgain(leading)} loading={busy && method === leading} disabled={signAgainWaits}>
                  {anew ? againLabel : t('try_again')}
                </Button>
              </div>
            )}
            {payInBankLine}
          </div>
        )}
        {!waiting && !failure && signing.status !== 'created' && <p className="text-[13px] text-muted-foreground">{redirect ? t('redirect_waiting', { bank: bankLabel }) : t('signing_waiting')}</p>}
        <DialogFooter>
          {actionFailure && <DialogFailure>{actionFailure}</DialogFailure>}
          {closeButton}
          {stepButtons(steps.filter((step) => step !== 'again'), !signableAgain)}
          {waiting && redirect && !redirectWaiting && redirectUrl && <Button onClick={() => continueToBank(redirectUrl)}>{t('redirect_continue', { bank: bankLabel })}</Button>}
        </DialogFooter>
      </div>
    )
  }

  const doneFailure = signing?.failure_code ?? null
  // A second signature that failed (a cancelled or expired BankID) ends here too: it can be given again.
  const retryableSecond = signing?.status === 'awaiting_second_signer' && doneFailure !== null && !refusesSigningForGood(doneFailure)
  const doneFailureText =
    stage === 'stopped'
      ? stoppedText(t, doneFailure, kept, asked.length)
      : doneFailure
        ? (providerCodeText(t, doneFailure) ?? (retryableSecond ? t('signing_failed') : t('signing_failed_permanent', { code: doneFailure })))
        : null
  // The bank wants one more signature: another signatory's BankID here, or a signature in its online bank.
  const awaitingSecond = signing?.status === 'awaiting_second_signer'
  const secondHere = awaitingSecond && signing?.second_signature_here === true
  const offerSecond = secondHere && offerSecondSignature && signing !== null
  const anyWithBank = (signing?.orders ?? []).some((o) =>
    ['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted', 'executed'].includes(o.status),
  )
  // Signed, and the bank has not confirmed them yet: nothing waits for a signature.
  const confirming = (signing?.orders ?? []).filter((o) => o.bank_confirming).length
  return (
    <div className="space-y-4">
      {refusedLines ?? (doneFailureText && <AttnLine>{doneFailureText}</AttnLine>)}
      {stage === 'stopped' && limitLine}
      {keptLine}
      {waitsLine}
      {steps.includes('again') && bankBusyLine}
      <ul className="space-y-2 text-[13px]">
        {(signing?.orders ?? []).map((o) => {
          const order = orders.find((p) => p.id === o.id)
          const variant = PAYMENT_ORDER_STATUS_BADGE[o.status as PaymentOrderStatus]
          return (
            <li key={o.id} className="flex items-center justify-between gap-3 border-b-hairline py-2">
              <span className="truncate">{order?.payee_name ?? o.id}</span>
              <span className="flex shrink-0 items-center gap-3">
                {order && <span className="tabular-nums">{formatCurrency(Number(order.amount), order.currency)}</span>}
                {o.outcome_unknown ? (
                  <Badge variant="warning">{t('status_outcome_unknown')}</Badge>
                ) : o.bank_confirming ? (
                  <Badge variant="outline">{t('status_bank_confirming')}</Badge>
                ) : o.signing_stopped ? (
                  <Badge variant="warning">{t('status_signing_stopped')}</Badge>
                ) : variant ? (
                  <Badge variant={variant}>{secondHere && o.status === 'awaiting_second_signer' ? t('status_awaiting_second_signer_here') : statusLabel(o.status)}</Badge>
                ) : (
                  <span className="text-muted-foreground">{statusLabel(o.status)}</span>
                )}
              </span>
            </li>
          )
        })}
      </ul>
      {confirming > 0 && (
        <p className="text-xs text-muted-foreground">
          {signing?.follow_up ? t('result_bank_confirming', { count: confirming }) : t('result_bank_confirming_later', { count: confirming })}
        </p>
      )}
      {stage === 'done' && anyWithBank && !awaitingSecond && <p className="text-xs text-muted-foreground">{t('result_hint')}</p>}
      {anyWithBank && awaitingSecond && (
        // The next step, not a footnote: whose signature the bank waits for,
        // where it is given, and how a company that wants one signature gets there.
        <div className="space-y-2">
          <p className="text-[13px] leading-relaxed">{t(secondHere ? 'result_second_signer_here' : 'result_second_signer', { bank: bankLabel })}</p>
          <p className="text-xs text-muted-foreground">{t('result_sign_alone', { bank: bankLabel })}</p>
        </div>
      )}
      {steps.includes('again') && nameMayChange && asAnotherLine}
      {payInBankLine}
      <DialogFooter>
        {actionFailure && <DialogFailure>{actionFailure}</DialogFailure>}
        {closeButton}
        {stepButtons(steps)}
        {offerSecond && canSendLink && (
          <Button variant="outline" onClick={() => setLinkOrders(waitingOrders)}>
            {t('second_signer_send_link')}
          </Button>
        )}
        {offerSecond && signing && <Button onClick={() => signSecond(signing.batch_id)}>{t('sign_second')}</Button>}
      </DialogFooter>
    </div>
  )
}
