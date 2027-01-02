/**
 * The Att göra rows that are a count and a place to go: which exist for a
 * given set of worklist counts, in which group, where they lead and how many
 * things each stands for. Pure, so the mapping from counts to rows is tested
 * without rendering; AttGoraSection adds the words and the icons, and builds
 * the rows that carry data of their own (an invoice, a person, a document).
 */

import type { WorklistCategory, WorklistCounts } from '@/lib/worklist/types'
import { TO_BOOK_PATH } from '@/lib/bookkeeping/to-book'
import { attestRemainder, type NeedGroup } from './need-model'
import type { StepItemsKind } from './StepItems'

export interface CountRowSpec {
  key: string
  group: NeedGroup
  href: string
  /** The number the row shows. */
  count: number
  /** What it adds to the headline: 0 for a row whose things another row already counts. */
  things: number
  /** How many of them a waiting proposal already covers; absent when none. */
  prepared?: number
  /** dashboard.<labelKey> and, when present, dashboard.<hintKey>. */
  labelKey: string
  hintKey?: string
  /** The worklist category behind it (the AI action reads it). */
  category?: WorklistCategory
  /**
   * What its Börja step lists (StepItems): the items behind the count. Absent
   * for the two rows whose items have no single bounded read (the accounts to
   * reconcile, what Arkiv noticed): their step shows the count and the way in.
   */
  items?: StepItemsKind
  /** What the earliest date of those items is: when the oldest came in, or when the first falls due. */
  earliest?: 'oldest' | 'due'
}

export interface CountRowInput {
  counts: Record<WorklistCategory, number>
  /** Where the company's inbox lives. */
  inboxHref: string
  /** Several-invoice matches that have rows of their own. */
  invoiceSetRows: number
  /** Attest rows of the signed-in person, shown one per invoice. */
  personAttestRows: number
  /** The company's open questions (lib/questions); 0 where the question list is not switched on. */
  openQuestions?: number
  /**
   * The booking screen is switched on: the bank rows, the inbox documents and
   * the skattekonto events waiting to be booked are one row, Att bokföra,
   * which leads to the list that holds them all.
   */
  bookingScreen?: boolean
  /**
   * Att bokföra's own figures (WorklistCounts.toBook): with them the row
   * counts what the list holds, every open bank row and a receipt shown on
   * its bank row once, and, where the decision inbox gathers a feed's rows
   * into one row per cash account (feedRowsFolded), those rows as one each.
   * Without them it sums the triage counts.
   */
  toBook?: { bankRows: number; foundPairs: number; feedRowsFolded?: number } | null
  /**
   * The bank rows the previous system already booked
   * (WorklistCounts.previousSystem): a row of their own, never among the rows
   * to book.
   */
  previousSystem?: WorklistCounts['previousSystem'] | null
  /**
   * Bank rows a waiting proposal would already book
   * (lib/worklist/agent-preparation.ts): the row keeps its number, the one its
   * list shows, but they are not counted as things to do by hand as well.
   */
  preparedBankRows?: number
}

/** The ones to book here of `rows` open bank rows: all but those the previous system already booked. */
export function bankRowsToBook(rows: number, previousSystem: WorklistCounts['previousSystem'] | null): number {
  return Math.max(0, rows - Math.max(0, previousSystem?.rows ?? 0))
}

export function countRowSpecs({ counts, inboxHref, invoiceSetRows, personAttestRows, openQuestions = 0, bookingScreen = false, toBook = null, previousSystem = null, preparedBankRows = 0 }: CountRowInput): CountRowSpec[] {
  const specs: CountRowSpec[] = []
  const add = (count: number, spec: Omit<CountRowSpec, 'count' | 'things'> & { things?: number }) => {
    if (count > 0) specs.push({ ...spec, count, things: spec.things ?? count })
  }
  const n = (category: WorklistCategory) => Math.max(0, counts[category] ?? 0)
  // Never more than the bank rows the row itself counts.
  const covered = (total: number, bankRows: number): { things: number; prepared?: number } => {
    const prepared = Math.min(bankRows, Math.max(0, Math.floor(preparedBankRows)))
    return prepared > 0 ? { things: total - prepared, prepared } : { things: total }
  }

  add(attestRemainder(n('supplier_invoice_approval'), personAttestRows), {
    key: 'supplier-approval', items: 'attest', earliest: 'due', group: 'attest', href: '/supplier-invoices?tab=registered', labelKey: 'row_supplier_approval', category: 'supplier_invoice_approval',
  })

  if (bookingScreen) {
    const bankRows = bankRowsToBook(toBook ? toBook.bankRows - Math.max(0, toBook.feedRowsFolded ?? 0) : n('book_transaction'), previousSystem)
    const documents = Math.max(0, n('inbox_document') - (toBook ? Math.max(0, toBook.foundPairs) : 0))
    const total = bankRows + n('book_skattekonto') + documents
    add(total, {
      ...covered(total, bankRows),
      key: 'to-book', items: 'to_book', earliest: 'oldest', group: 'book', href: TO_BOOK_PATH, labelKey: 'row_to_book', category: 'book_transaction',
    })
  } else {
    const bankRows = bankRowsToBook(n('book_transaction'), previousSystem)
    add(bankRows, {
      ...covered(bankRows, bankRows),
      key: 'book-transactions', items: 'bank_rows', earliest: 'oldest', group: 'book', href: '/transactions?view=inbox', labelKey: 'row_book_transactions', category: 'book_transaction',
    })
  }
  // One press on the list marks them all as booked there: one thing, whatever their number, as the decision inbox lists them.
  add(Math.max(0, previousSystem?.rows ?? 0), {
    key: 'previous-system', group: 'book', href: bookingScreen ? TO_BOOK_PATH : '/transactions?view=inbox', labelKey: 'row_previous_system', hintKey: 'row_previous_system_hint', things: 1,
  })
  add(bookingScreen ? 0 : n('book_skattekonto'), {
    key: 'book-skattekonto', items: 'skattekonto', earliest: 'oldest', group: 'book', href: '/transactions?source=skatteverket&view=inbox', labelKey: 'row_book_skattekonto', category: 'book_skattekonto',
  })
  // The single-invoice matches: among the transactions to book already.
  add(Math.max(0, n('suggested_match') - Math.max(0, invoiceSetRows)), {
    key: 'suggested-matches', items: 'matches', earliest: 'oldest', group: 'book', href: '/transactions', labelKey: 'row_suggested_matches', things: 0,
  })
  add(bookingScreen ? 0 : n('inbox_document'), {
    key: 'inbox-documents', items: 'inbox', earliest: 'oldest', group: 'book', href: inboxHref, labelKey: 'row_inbox_documents', hintKey: 'row_inbox_documents_detail', category: 'inbox_document',
  })
  add(n('collection_settlements_to_book'), {
    key: 'collection-settlements', items: 'settlements', earliest: 'oldest', group: 'book', href: '/invoices/settlements', labelKey: 'row_collection_settlements_to_book', hintKey: 'row_collection_settlements_to_book_detail',
  })
  add(n('collected_payments_to_book'), {
    key: 'collected-payments', items: 'collected_payments', earliest: 'oldest', group: 'book', href: '/invoices/settlements', labelKey: 'row_collected_payments_to_book', hintKey: 'row_collected_payments_to_book_detail',
  })

  add(n('collection_decision'), {
    key: 'collection-decision', items: 'collection_decision', group: 'decide', href: '/invoices?status=collections', labelKey: 'row_collection_decision', hintKey: 'row_collection_decision_detail',
  })

  // The question list is one place to go, whatever the number of questions.
  add(Math.max(0, Math.floor(openQuestions)), {
    key: 'company-questions', group: 'decide', href: '/questions', labelKey: 'row_company_questions', things: 1,
  })

  add(n('document_relevance'), {
    key: 'document-relevance', items: 'held_documents', earliest: 'oldest', group: 'review', href: '/arkiv', labelKey: 'row_document_relevance', hintKey: 'row_document_relevance_detail',
  })
  add(n('document_unclassified'), {
    key: 'document-unclassified', items: 'unclassified', earliest: 'oldest', group: 'review', href: '/arkiv/granska#typ', labelKey: 'row_document_unclassified',
  })
  add(n('document_field_review'), {
    key: 'document-field-review', items: 'field_review', earliest: 'oldest', group: 'review', href: '/arkiv/granska#falt', labelKey: 'row_document_field_review', hintKey: 'row_document_field_review_detail',
  })
  add(n('arkiv_finding'), {
    key: 'arkiv-finding', group: 'review', href: '/arkiv/granska#fynd', labelKey: 'row_arkiv_finding', hintKey: 'row_arkiv_finding_detail',
  })
  add(n('peppol_delivery_failed'), {
    key: 'peppol-failed', items: 'peppol_failed', earliest: 'oldest', group: 'review', href: '/invoices', labelKey: 'row_peppol_delivery_failed', hintKey: 'row_peppol_delivery_failed_detail',
  })
  add(n('collection_attention'), {
    key: 'collection-attention', items: 'collection_attention', group: 'review', href: '/invoices?status=collections', labelKey: 'row_collection_attention', hintKey: 'row_collection_attention_detail',
  })

  add(n('verifikat_missing_document'), {
    key: 'missing-underlag', items: 'missing_underlag', earliest: 'oldest', group: 'upload', href: '/bookkeeping?missingUnderlag=true', labelKey: 'row_missing_underlag', category: 'verifikat_missing_document',
    // A backlog is one job, not one decision per voucher: counted as one thing
    // so hundreds of old vouchers do not drown the headline. The row shows the number.
    things: 1,
  })

  add(n('deadline_action'), {
    key: 'deadlines', items: 'deadlines', earliest: 'due', group: 'watch', href: '/deadlines', labelKey: 'row_deadlines', category: 'deadline_action',
  })
  add(n('agreement_payment_missed'), {
    key: 'agreement-missed', items: 'agreement_missed', earliest: 'due', group: 'watch', href: '/arkiv/avtal', labelKey: 'row_agreement_payment_missed', hintKey: 'row_agreement_payment_missed_detail',
  })
  add(n('reconciliation_due'), {
    key: 'reconciliation-due', group: 'watch', href: '/reconciliation', labelKey: 'row_reconciliation_due', hintKey: 'row_reconciliation_due_detail', category: 'reconciliation_due',
  })

  return specs
}

/** What the worklist counts are read with, and `other`: the things on Hem that come from its own reads. */
export type NeedCountBasis = Omit<CountRowInput, 'counts' | 'toBook' | 'previousSystem'> & { other: number }

/** The things on Hem that the worklist counts alone give, as AttGoraSection draws them. */
function thingsFromCounts(
  worklist: Pick<WorklistCounts, 'counts' | 'toBook' | 'previousSystem' | 'overdueInvoices'>,
  input: Omit<CountRowInput, 'counts' | 'toBook' | 'previousSystem'>,
): number {
  const { counts, toBook, previousSystem } = worklist
  const rows = countRowSpecs({ ...input, counts, toBook, previousSystem }).reduce((sum, spec) => sum + spec.things, 0)
  // One row each, whatever the batch holds.
  const batches = (counts.collection_batch_ready > 0 ? 1 : 0) + (counts.reminder_batch_ready > 0 ? 1 : 0)
  return rows + batches + Math.max(0, counts.attested_to_pay ?? 0) + (worklist.overdueInvoices?.count ?? 0)
}

/**
 * What Hem's count (`total`) was made of besides the worklist counts, for the
 * menu to read the count again without drawing Hem (NeedCountRefresh). The
 * rows of Hem's own reads (a document to sign, a bank to switch) stand as Hem
 * last saw them; what is booked, approved and paid is what moves by the hour.
 */
export function needCountBasis(total: number, worklist: Parameters<typeof thingsFromCounts>[0], input: Parameters<typeof thingsFromCounts>[1]): NeedCountBasis {
  return { ...input, other: total - thingsFromCounts(worklist, input) }
}

/** Hem's count with the worklist counts read now. */
export function needCountNow({ other, ...input }: NeedCountBasis, worklist: Parameters<typeof thingsFromCounts>[0]): number {
  return Math.max(0, thingsFromCounts(worklist, input) + other)
}
