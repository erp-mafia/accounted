/**
 * The bank rows a staged operation would book, read off its params: the claim
 * ./transaction-claims.ts holds against a second proposal for the same row.
 * And the rows and documents it is about, which the Inkorg's one list
 * (lib/worklist/next-step-list.ts) reads to show each of them once, under
 * Godkänn, while the proposal waits.
 *
 * Pure and import-free, so a client list can read it too.
 */

/** The operation types that book bank rows, and where their params name the rows. */
const CLAIMED_ROWS: Record<string, (params: Record<string, unknown>) => unknown> = {
  categorize_transaction: (params) => [params.transaction_id],
  bulk_book_transactions: (params) => params.tx_ids,
  // The pairs the staging pinned (lib/invoices/ready-supplier-payments.ts).
  match_ready_supplier_payments: (params) =>
    Array.isArray(params.matches) ? params.matches.map((m) => (m as { transaction_id?: unknown } | null)?.transaction_id) : [],
}

/** The operation types that claim bank rows. */
export const CLAIMING_TYPES = Object.keys(CLAIMED_ROWS)

/**
 * The types that tie one bank row (params.transaction_id) to an invoice or a
 * verifikat. They hold no claim against a second proposal, but the row is
 * settled once one is approved.
 */
export const ROW_SETTLING_TYPES = ['match_transaction_invoice', 'match_batch_allocate', 'link_transaction_journal_entry'] as const

/** The bank rows approving this operation would take off the list to book: the claimed ones, and the one a settling type names. */
export function settledTransactionIds(operationType: string, params: Record<string, unknown> | null | undefined): string[] {
  if (!(ROW_SETTLING_TYPES as readonly string[]).includes(operationType)) return claimedTransactionIds(operationType, params)
  const id = params?.transaction_id
  return typeof id === 'string' && id.length > 0 ? [id] : []
}

/** The bank rows an operation of this type would book; empty for every other type. */
export function claimedTransactionIds(operationType: string, params: Record<string, unknown> | null | undefined): string[] {
  const read = CLAIMED_ROWS[operationType]
  if (!read || !params) return []
  const ids = read(params)
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && id.length > 0) : []
}

type Params = Record<string, unknown> | null | undefined

/** The ids in a param that holds one, or a list of them. */
const idsIn = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).filter((id): id is string => typeof id === 'string' && id.length > 0)

/** What each entry of a param that lists objects holds under a key. */
const eachIn = (list: unknown, key: string): string[] =>
  Array.isArray(list) ? list.flatMap((entry) => idsIn((entry as Record<string, unknown> | null)?.[key])) : []

/**
 * The bank rows and skattekonto events a proposal is about: every one its
 * params name, whatever its type would do with them (book, match, ignore, put
 * a document on). Read by the names the staging doors give them and not by
 * type: a type missing from a list here would leave its rows asked about
 * beside their own proposal.
 */
export function proposalRowIds(params: Params): string[] {
  if (!params) return []
  return [
    ...idsIn(params.transaction_id),
    ...idsIn(params.transaction_ids),
    ...idsIn(params.tx_ids),
    ...idsIn(params.skattekonto_transaction_id),
    ...idsIn(params.external_ids),
    ...idsIn(params.ids),
    ...eachIn(params.matches, 'transaction_id'),
    ...eachIn(params.pairs, 'external_ids'),
  ]
}

const oneDocument = (params: Record<string, unknown>): string[] => idsIn(params.document_id)

/**
 * The operation types whose approval deals with the document they name, and
 * where their params name it: it goes on a verifikat, a bank row, a supplier
 * invoice or an expense claim, or is deleted. A type that only says what a
 * document is (set_document_type) or makes something from it (an agreement,
 * a signature request) is not one: the document is still to be booked.
 */
const HANDLED_DOCUMENTS: Record<string, (params: Record<string, unknown>) => string[]> = {
  categorize_transaction: oneDocument,
  attach_document_to_transaction: oneDocument,
  create_voucher: oneDocument,
  create_expense_claim: oneDocument,
  create_supplier_invoice_from_inbox: oneDocument,
  update_supplier_invoice: oneDocument,
  create_self_billed_invoice: oneDocument,
  link_document_to_voucher: oneDocument,
  delete_document: oneDocument,
  link_documents_to_vouchers: (params) => eachIn(params.links, 'document_id'),
}

/** The documents approving this operation would deal with, by their ids. */
export function handledDocumentIds(operationType: string, params: Params): string[] {
  return (params && HANDLED_DOCUMENTS[operationType]?.(params)) || []
}

/** The types that name an inbox item and leave it to be booked: they say what it bought, or take its bank row off it. */
const ITEM_STAYS: ReadonlySet<string> = new Set(['set_inbox_purchase_category', 'unmatch_inbox_item_transaction'])

/** The inbox items approving this operation would deal with, for a type that names the item and not its document. */
export function handledInboxItemIds(operationType: string, params: Params): string[] {
  if (!params || ITEM_STAYS.has(operationType)) return []
  return [...idsIn(params.inbox_item_id), ...idsIn(params.item_ids)]
}
