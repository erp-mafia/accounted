/**
 * What "Jag betalar i banken" does once the invoice is registered, without
 * React, so its order is tested (__tests__/pay-in-bank-flow.test.ts):
 *
 *   1. read the invoice, its payee view and what already pays it (the
 *      lifecycle's open bank payment order or payment file);
 *   2. show what to type in the bank at once;
 *   3. then set the "Jag betalar i banken" tick, the invoice page's own
 *      (POST bank-entered), unless the account waits for a person, nothing
 *      is left to pay, or the invoice is paid some way already (a bank
 *      payment, a payment provider, a payment file, a payment in the books,
 *      or a person who has set the tick before): then nobody is told to pay
 *      it by hand.
 *
 * Nothing is written once the dialog has closed.
 */
import { payInBankDetails, type PayInBankDetails, type PayInBankInvoice } from '@/lib/inkorg/pay-in-bank'
import { resolveOrderPayee } from '@/lib/payments/orders/payee'
import { formatPayeeLabel } from '@/lib/payments/supplier-payee'

/**
 * The invoice just registered from an inbox item; its id when the registration
 * answered one. Without an item, an invoice whose payment via the bank was
 * cancelled to be made by hand (PayViaBankDialog).
 */
export interface PayInBankTarget {
  inboxItemId: string | null
  supplierInvoiceId: string | null
}

/**
 * What already pays the invoice: a bank payment order (signed or not), a
 * connected payment provider that holds it, a payment file, a payment booked
 * without being linked to it, a person who has said that they pay it in the
 * bank, or nothing; in openPaymentMarker's order.
 * The person's word counts also past the due date: the invoice is on the
 * screen to be paid now, and two people may have it there.
 */
export type PayInBankCovered = 'bank_order' | 'payment_provider' | 'payment_file' | 'booked' | 'by_hand' | null

/** Where the tick stands: being written, written, refused, or not asked for. */
export type PayInBankTick = 'writing' | 'set' | 'not_set' | 'skipped'

export type PayInBankStep =
  | { status: 'failed'; supplierInvoiceId: string | null }
  | {
      status: 'ready'
      supplierInvoiceId: string
      details: PayInBankDetails
      covered: PayInBankCovered
      /** The payment provider's name as the connection gives it, when one holds the invoice. */
      providerName: string | null
      tick: PayInBankTick
    }

export interface PayInBankDeps {
  readJson: <T>(url: string) => Promise<T>
  /** Sets the tick; true when the server took it. */
  setTick: (supplierInvoiceId: string) => Promise<boolean>
  /** The dialog has closed, or moved on to another invoice. */
  closed: () => boolean
}

interface LifecycleAnswer {
  stages: Record<
    string,
    { batch: unknown | null; payment_order: unknown | null; provider_handoff?: { provider_name: string } | null } | undefined
  >
}

/** The clearing and account number the invoice states, else the supplier card's, where a payment through Accounted could go there too: digits that cannot be told apart are nobody's account. */
function bankAccountOf(invoice: PayInBankInvoice): string | null {
  const { bank_account = null, clearing_number, account_number } = invoice.supplier ?? {}
  const found = resolveOrderPayee(
    { payee_clearing: invoice.payee_clearing, payee_account: invoice.payee_account },
    { bankgiro: null, plusgiro: null, bank_account, clearing_number, account_number },
    { useStatedPayee: true },
  )
  return found.ok ? formatPayeeLabel(found.payee) : null
}

export async function runPayInBank(target: PayInBankTarget, deps: PayInBankDeps, onStep: (step: PayInBankStep) => void): Promise<void> {
  let invoiceId = target.supplierInvoiceId
  try {
    // An enskild firma's registration answers no id: the item says what it became.
    invoiceId ??= (
      await deps.readJson<{ created_supplier_invoice_id: string | null }>(`/api/extensions/ext/invoice-inbox/items/${target.inboxItemId}`)
    ).created_supplier_invoice_id
    if (!invoiceId) throw new Error('not registered')
    const id = invoiceId
    const [invoice, payee, lifecycle] = await Promise.all([
      deps.readJson<PayInBankInvoice>(`/api/supplier-invoices/${id}`),
      deps.readJson<{ hold: string | null }>(`/api/supplier-invoices/${id}/payee`),
      deps.readJson<LifecycleAnswer>(`/api/supplier-invoices/lifecycle?ids=${id}`),
    ])
    // What pays it could not be told: nothing is shown as safe to pay by hand.
    const stage = lifecycle.stages[id]
    if (!stage || invoice.payment_already_booked == null) throw new Error('what pays the invoice not read')
    if (deps.closed()) return
    const details = payInBankDetails(invoice, payee, bankAccountOf(invoice))
    const covered: PayInBankCovered = stage.payment_order
      ? 'bank_order'
      : stage.provider_handoff
        ? 'payment_provider'
        : stage.batch
          ? 'payment_file'
          : invoice.payment_already_booked
            ? 'booked'
            : invoice.bank_entered_at
              ? 'by_hand'
              : null
    const ticks = !details.held && !details.settled && covered === null
    const providerName = stage.provider_handoff?.provider_name ?? null
    const ready = { status: 'ready' as const, supplierInvoiceId: id, details, covered, providerName }
    onStep({ ...ready, tick: ticks ? 'writing' : 'skipped' })
    if (!ticks || deps.closed()) return
    const set = await deps.setTick(id)
    if (!deps.closed()) onStep({ ...ready, tick: set ? 'set' : 'not_set' })
  } catch {
    if (!deps.closed()) onStep({ status: 'failed', supplierInvoiceId: invoiceId })
  }
}
