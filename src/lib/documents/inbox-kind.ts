/**
 * Which kind of document an inbox item is, for the list-row badge and the
 * type filter (issue #2129: "one Inkorg view that shows whether each row is
 * a leverantörsfaktura or bokföringsunderlag").
 *
 * Two sources, in priority order:
 *   1. kind_hint: what was declared, not read: the sender's +lev / +ver
 *      plus-address tag, the type Arkiv queued the document as, or a
 *      person's type in Dokument (route-from-arkiv.ts). A column, so it
 *      survives re-extraction.
 *   2. extracted_data.documentKind: the AI classification.
 *
 * A supplier document can be a credit note (issue #2980): the reading says
 * so ('credit_note'), or its amounts do. A supplier invoice whose read net
 * or VAT is below zero credits an earlier invoice, whatever the label: a
 * payable below zero does not exist. The +lev hint says "from a supplier",
 * which a credit note is, so the reading refines it; a +ver receipt stays a
 * receipt (a card refund is booked against the bank row, not credited).
 *
 * Anything outside the known vocabulary resolves to null and shows nothing,
 * rather than guessing.
 *
 * React-free on purpose: this repo has no jsdom or testing-library, so the
 * predicate is tested here rather than through the component.
 */

export const INBOX_DOCUMENT_KINDS = [
  'receipt',
  'supplier_invoice',
  'credit_note',
  'government_letter',
  'other',
] as const

export type InboxDocumentKind = (typeof INBOX_DOCUMENT_KINDS)[number]

export interface InboxKindSource {
  kind_hint?: string | null
  extracted_data?: {
    documentKind?: string | null
    sellerIsOwnCompany?: boolean | null
    ownCreditNote?: boolean
    supplier?: { name?: string | null } | null
    totals?: { subtotal?: unknown; vatAmount?: unknown; total?: unknown } | null
    invoice?: { creditedInvoiceNumber?: string | null } | null
  } | null
}

export function isInboxDocumentKind(value: unknown): value is InboxDocumentKind {
  return typeof value === 'string' && (INBOX_DOCUMENT_KINDS as readonly string[]).includes(value)
}

const isNegative = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value) && value < 0

/**
 * Whether the read totals are a credit's. A labelled supplier invoice counts
 * with any of total, net or VAT below zero (the reported case read a
 * positive total over a negative net and VAT). An unlabelled reading, from
 * before the classification fields existed, needs the net or the VAT: a lone
 * negative total is as often a bank statement's balance as a credit.
 */
export function readsAsCredit(
  extracted: InboxKindSource['extracted_data'],
  options: { labelled: boolean },
): boolean {
  const totals = extracted?.totals
  if (!totals) return false
  if (isNegative(totals.subtotal) || isNegative(totals.vatAmount)) return true
  return options.labelled && isNegative(totals.total)
}

/**
 * Whether the reading is of the company's own sales invoice: the reader found
 * the company itself as the seller of an invoice or a credit note
 * (stripOwnCompanyAsSupplier, crm#1830). Not a purchase: no supplier invoice,
 * no cost category, no one-click booking. It stops counting the moment a
 * person says otherwise, by naming a seller on it or by typing the document
 * (either write moves documentKind off 'other' or fills the name), so a
 * reading that took the buyer's block for the seller is put right by hand.
 */
export function isOwnIssuedInvoice(extracted: InboxKindSource['extracted_data'] | Record<string, unknown>): boolean {
  const data = (extracted ?? null) as InboxKindSource['extracted_data']
  if (!data || data.sellerIsOwnCompany !== true || data.documentKind !== 'other') return false
  const name = data.supplier?.name
  return !(typeof name === 'string' && name.trim() !== '')
}

/**
 * Whether the reading shows the document addressed to another company: its
 * buyer carries another company's number, or is named as plainly another
 * company (buyerIsOtherCompany, markBuyerElsewhere). Never the company's own
 * sales document, whose buyer is its customer. The Inkorg asks about it before
 * anything is booked (lib/inkorg/decision.ts), the sorter is no more than
 * likely of it as a purchase, and the inbox stages no booking proposal for it.
 */
export function isAddressedToAnotherCompany(extracted: InboxKindSource['extracted_data'] | Record<string, unknown> | null | undefined): boolean {
  const data = (extracted ?? null) as { buyerIsOtherCompany?: unknown } | null
  return !!data && data.buyerIsOtherCompany === true && !isOwnIssuedInvoice(extracted ?? null)
}

/**
 * Whether the company's own document is a credit note: it was read as one
 * before it became the company's own (ownSalesReading keeps that as
 * ownCreditNote), it names the invoice it credits, or its totals read as a
 * credit's (readsAsCredit). A credit note printed with positive amounts is
 * still a credit, never a sale.
 */
export function ownInvoiceIsCredit(extracted: InboxKindSource['extracted_data'] | Record<string, unknown>): boolean {
  const data = (extracted ?? null) as InboxKindSource['extracted_data']
  if (data?.ownCreditNote === true) return true
  const credited = data?.invoice?.creditedInvoiceNumber
  if (typeof credited === 'string' && credited.trim() !== '') return true
  return readsAsCredit(data, { labelled: true })
}

/**
 * Whether the company's own document is a sale to book: it was read or typed
 * as something other than a credit note when it became the company's own
 * (ownSalesReading writes ownCreditNote false), and nothing on it reads as a
 * credit (ownInvoiceIsCredit). A reading made the company's own before that
 * was written down says neither, and is no sale here until it is read again
 * or marked again from its kind.
 */
export function ownInvoiceIsSale(extracted: InboxKindSource['extracted_data'] | Record<string, unknown>): boolean {
  const data = (extracted ?? null) as InboxKindSource['extracted_data']
  return data?.ownCreditNote === false && !ownInvoiceIsCredit(data)
}

/** A seller block with nothing in it: no name, no number, no giro or account to pay. */
const NO_SELLER = {
  name: null,
  orgNumber: null,
  vatNumber: null,
  address: null,
  bankgiro: null,
  plusgiro: null,
  iban: null,
  bic: null,
} as const

/**
 * The reading as the company's own sales document, the shape
 * isOwnIssuedInvoice reads: not a purchase to any reader (documentKind
 * 'other'), the seller the company itself, and an empty seller block, so
 * nothing offers a supplier to create or a payee to pay. Written by the
 * reader when it finds the company as the seller (stripOwnCompanyAsSupplier)
 * and by a person who says so (mergeInboxItemFields, sellerIsOwnCompany).
 * Whether it was read as a credit note is kept as ownCreditNote, true or
 * false, since documentKind 'other' no longer says it (ownInvoiceIsCredit,
 * ownInvoiceIsSale).
 */
export function ownSalesReading<T extends object>(
  data: T,
): T & {
  documentKind: 'other'
  sellerIsOwnCompany: true
  ownCreditNote?: boolean
  supplier: { [K in keyof typeof NO_SELLER]: null }
} {
  const { ownCreditNote: was, ...rest } = data as T & { ownCreditNote?: unknown }
  const kind = (data as { documentKind?: unknown }).documentKind
  const own = (data as { sellerIsOwnCompany?: unknown }).sellerIsOwnCompany === true
  // A kind read or typed says what it is now. With no kind or 'other', what
  // was known is kept; a reading made the company's own before this was
  // written down knows nothing, and one made the company's own now (a person
  // marks it under a supplier invoice) was read as no credit note.
  const credit =
    kind === 'credit_note'
      ? true
      : typeof kind === 'string' && kind !== 'other'
        ? false
        : typeof was === 'boolean'
          ? was
          : own
            ? null
            : false
  return {
    ...(rest as T),
    ...(credit == null ? {} : { ownCreditNote: credit }),
    documentKind: 'other',
    sellerIsOwnCompany: true,
    supplier: { ...NO_SELLER },
  }
}

/** The label key of an item's kind: the company's own invoice says so, everything else is its kind. */
export function inboxKindLabelKey(
  kind: InboxDocumentKind | null,
  extracted: InboxKindSource['extracted_data'] | Record<string, unknown>,
): `doc_kind_${InboxDocumentKind | 'own_invoice'}` | null {
  if (isOwnIssuedInvoice(extracted)) return 'doc_kind_own_invoice'
  return kind ? `doc_kind_${kind}` : null
}

/** The kind to show for an item: the declared hint first, then the AI's. */
export function resolveInboxKind(item: InboxKindSource): InboxDocumentKind | null {
  // The company's own invoice is no supplier's document, whatever address it
  // was mailed to: a +lev or +ver tag says where it was sent, not who issued it.
  if (isOwnIssuedInvoice(item.extracted_data)) return 'other'
  const hint = isInboxDocumentKind(item.kind_hint) ? item.kind_hint : null
  if (hint === 'receipt') return hint
  const aiKind = item.extracted_data?.documentKind
  const read = isInboxDocumentKind(aiKind) ? aiKind : null
  if (read === 'credit_note' && (hint === null || hint === 'supplier_invoice')) return 'credit_note'
  const kind = hint ?? read
  if (kind === 'supplier_invoice' && readsAsCredit(item.extracted_data, { labelled: true })) return 'credit_note'
  if (kind === null && readsAsCredit(item.extracted_data, { labelled: false })) return 'credit_note'
  return kind
}
