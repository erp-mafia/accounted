import { paymentOrderWaitsFor } from '@/lib/payments/orders/status'
import { approvePaymentOrders, fetchPaymentsAvailability, listPaymentOrders, type PaymentOrder, type PaymentsAvailability } from './payments-client'

/** Payments a person has just approved, or that wait for them, to sign where they are (usePaymentSigning). */
export interface PaymentSigningRequest {
  /** What is signed, in the words the person approved it by. */
  title: string
  orderIds: readonly string[]
  /** List the payments before the BankID starts: they hold something the person has not seen. */
  reviewFirst?: boolean
  /** Godkänn utan att signera: the payments are approved and wait under Betalningar for whoever signs. */
  approveOnly?: boolean
}

export type PaymentSigningStep =
  /** Drafts to a new or changed account: a person confirms each one before they are approved. */
  | { kind: 'confirm'; orders: PaymentOrder[] }
  | { kind: 'sign'; orders: PaymentOrder[]; availability: PaymentsAvailability; autoStart: boolean }
  /** Approved, and nothing to sign here. */
  | { kind: 'approved' }
  /**
   * Signed on Betalningar instead. unavailable: bank payments are off.
   * apart: more than one account or currency, which one BankID cannot sign.
   * moved_on: a payment was cancelled, or signed, since.
   */
  | { kind: 'elsewhere'; reason: 'unavailable' | 'apart' | 'moved_on' }
  | { kind: 'failed'; error: unknown }

/** The calls the step makes; the session routes unless a test passes its own. */
export interface PaymentSigningCalls {
  availability: () => Promise<PaymentsAvailability>
  /** The company's orders that wait for a person: drafts and approved ones. */
  waiting: () => Promise<PaymentOrder[]>
  approve: (orderIds: string[]) => Promise<unknown>
}

const SESSION_CALLS: PaymentSigningCalls = {
  availability: fetchPaymentsAvailability,
  waiting: () => listPaymentOrders({ status: ['draft', 'approved'] }),
  approve: (orderIds) => approvePaymentOrders({ orderIds, confirmedPayeeInvoiceIds: [] }),
}

/** The asked orders in the order asked for, or null when one of them waits no more. */
function allOf(ids: readonly string[], waiting: readonly PaymentOrder[]): PaymentOrder[] | null {
  const byId = new Map(waiting.map((order) => [order.id, order]))
  const found = ids.flatMap((id) => byId.get(id) ?? [])
  return found.length === ids.length ? found : null
}

/**
 * What comes next for payments a person has said yes to: the account to
 * confirm, the BankID, or why it is done on Betalningar. The signature is the
 * approval, so drafts to an account paid before are approved here and signed
 * in the same go; one to a new or changed account is never approved without
 * the person's own confirmation (the server refuses it).
 *
 * The BankID starts by itself only over payments the person has seen as they
 * are. One that looks paid already, or whose day moved when it was approved,
 * is listed first.
 */
export async function nextSigningStep(request: PaymentSigningRequest, calls: PaymentSigningCalls = SESSION_CALLS): Promise<PaymentSigningStep> {
  try {
    const [availability, waiting] = await Promise.all([request.approveOnly ? null : calls.availability(), calls.waiting()])
    const asked = allOf(request.orderIds, waiting)
    if (!asked) return { kind: 'elsewhere', reason: 'moved_on' }

    const drafts = asked.filter((order) => paymentOrderWaitsFor(order) === 'approval')
    if (drafts.some((order) => order.payee_check === 'new' || order.payee_check === 'changed')) return { kind: 'confirm', orders: drafts }
    if (drafts.length > 0) await calls.approve(drafts.map((order) => order.id))
    if (!availability) return { kind: 'approved' }

    if (!availability.available) return { kind: 'elsewhere', reason: 'unavailable' }
    const [first] = asked
    if (asked.some((order) => order.cash_account_id !== first.cash_account_id || order.currency !== first.currency)) {
      return { kind: 'elsewhere', reason: 'apart' }
    }
    // Read again after an approval: it may move the day, and an approved
    // payment names the ones that may already pay the same thing.
    const orders = drafts.length > 0 ? allOf(request.orderIds, await calls.waiting()) : asked
    if (!orders || orders.some((order) => paymentOrderWaitsFor(order) !== 'signature')) {
      return { kind: 'elsewhere', reason: 'moved_on' }
    }
    const seen = orders.every(
      (order, index) =>
        !order.possible_duplicates?.length && !order.looks_paid?.length && order.requested_execution_date === asked[index].requested_execution_date,
    )
    return { kind: 'sign', orders, availability, autoStart: seen && !request.reviewFirst }
  } catch (error) {
    return { kind: 'failed', error }
  }
}

/** A request on screen: what it asks of the person now, and the ways on from there. */
export interface ShownSigning {
  request: PaymentSigningRequest
  step: PaymentSigningStep | { kind: 'reading' }
  /** The person closed it: whatever is unsigned waits under Betalningar. */
  close: () => void
  /** The accounts were confirmed and the drafts approved: on to the BankID. */
  confirmed: () => void
}

/**
 * One request from the press to its end: `show` is told each step to put on
 * screen, and null when it is over; the promise settles then. Godkänn utan
 * att signera shows nothing unless it needs the person.
 */
export function followSigning(request: PaymentSigningRequest, show: (shown: ShownSigning | null) => void, calls?: PaymentSigningCalls): Promise<void> {
  return new Promise((resolve) => {
    const end = () => {
      show(null)
      resolve()
    }
    const run = async (asked: PaymentSigningRequest) => {
      // Set once the person has gone on from this round: a late answer, or a dialog closing itself, then changes nothing.
      let left = false
      const once = (next: () => void) => () => {
        if (left) return
        left = true
        next()
      }
      const ways = {
        close: once(end),
        // Every payment was on screen when its account was confirmed: none is left to list before the BankID.
        confirmed: once(() => void run({ ...asked, reviewFirst: false })),
      }
      if (!asked.approveOnly) show({ request: asked, step: { kind: 'reading' }, ...ways })
      const step = await nextSigningStep(asked, calls)
      if (left) return
      if (step.kind === 'approved') ways.close()
      else show({ request: asked, step, ...ways })
    }
    void run(request)
  })
}
