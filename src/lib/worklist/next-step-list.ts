/**
 * Att bokföra as one list of what needs the person (behind
 * ATT_GORA_LIST_COMPANY_IDS, lib/env/att-gora-list-switch.ts): one row per
 * affär, grouped by its next step, with what only waits folded at the foot
 * as På väg. The groups, in the order the list runs them:
 *   - Godkänn: a proposal in Att godkänna. First: it is work already
 *     prepared (by the person's AI, a rule, the app), and one yes each moves
 *     it on, so the list opens on it whenever any waits;
 *   - Attestera: a supplier invoice that waits for this person's own attest
 *     (listSupplierInvoiceAttestsDue, Hem's rows), soonest due first: nobody
 *     else can give it, and nothing is paid before it;
 *   - Svara: a question only the person can answer. An open question of the
 *     question list (Frågor), and a document the Inkorg asks who paid
 *     (focusDecision's who_paid);
 *   - Hantera: a letter the inflow sorter made a task (lib/intake/sorter.ts),
 *     until the person marks it Klar: read, handled outside the books, never
 *     booked from here;
 *   - Betala: a supplier invoice that waits to be paid (waitsToBePaid, the
 *     Att betala tab's own read) and an unpaid invoice in the Inkorg
 *     (invoice_paid); overdue by isOverduePayable and the Inkorg's own
 *     reading of the due date (rowStatus);
 *   - Koppla: two halves of one affär that found each other: a bank row with
 *     the match the product already has for it (pickToBookSuggestion), or a
 *     document found for it, a document the Inkorg found a bank row for
 *     (already_paid), and a supplier invoice whose payment one posted
 *     verifikat already books ("Betald enligt A123?", the payment state's
 *     looks_booked), linked to it with no new booking;
 *   - Bokför: what has what it needs and is booked next: a bank row with its
 *     underlag, one Saknar underlag does not ask a document for, a
 *     skattekonto event, and the documents the Inkorg asks to book;
 *   - Hitta: a bank purchase Saknar underlag lists, whose document is not on
 *     its way, and that is a purchase at all: a payment no receipt exists for
 *     (lib/bookkeeping/receiptless-payments.ts) is booked under Bokför.
 * På väg: a document still being read, and a purchase whose document the
 * Inkorg expects to arrive by itself (its expectations).
 *
 * Nothing here decides anything of its own. Each row is placed by the
 * decision the app already makes for it: Att bokföra's for a bank row
 * (lib/bookkeeping/to-book.ts: its suggestion and its underlag), the
 * Inkorg's for a document (lib/inkorg/decision.ts focusDecision and
 * rowStatus), Saknar underlag's list and expectations for a purchase, the
 * Att betala read for a supplier invoice, the queue for a proposal and the
 * question list for a question. This file only names the group each of
 * those answers belongs to.
 *
 * One affär is one row. A bank row and the document found for it are one
 * row already (buildToBookRows). A question that names an open bank row takes
 * that row in, and a proposal takes in every bank row and skattekonto event it
 * names (proposalRowIds) and every Inkorg document it deals with (named as the
 * item, handledInboxItemIds, or as its file, handledDocumentIds): the affär is
 * listed once, under Svara or Godkänn, where its next step is. A supplier
 * invoice an open bank row pays (the row's match) is that bank row's Koppla
 * row, not a row of its own under Betala.
 *
 * The exact matches (the ready-made matches, lib/transactions/ready-matches.ts:
 * an invoice paid to the öre, a verifikat at the bar the single-row matcher
 * picks by itself) are marked on their Koppla rows: the list ticks them for
 * the one press that confirms them through the single-row doors. Nothing is
 * confirmed without that press.
 *
 * Pure: no client, no I/O, no React.
 */
import type { ToBookBankRow, ToBookRow } from '@/lib/bookkeeping/to-book'
import type { TxSort } from '@/lib/lists/list-sort'
import { isOverduePayable } from '@/lib/bookkeeping/supplier-invoice-rest-status'
import { isInboxItemUnbooked, itemStage } from '@/lib/documents/inbox-item-state'
import { openTask } from '@/lib/intake/sorted-place'
import { focusDecision, rowStatus, type DecisionQuestion } from '@/lib/inkorg/decision'
import { itemHeadline, stillInInbox, type InkorgItem } from '@/lib/inkorg/items'
import { handledDocumentIds, handledInboxItemIds, proposalRowIds } from '@/lib/pending-operations/claimed-rows'
import { oldestStagedFirst } from '@/lib/pending-operations/commit-order'
import { feedFoldKey, feedProviderName, isFeedConnectorRow } from '@/lib/bookkeeping/feed-rows'
import { receiptlessPayment } from '@/lib/bookkeeping/receiptless-payments'
import { isPastDue } from '@/lib/dates/iso'
import { attestRowKey, portalFoldId, proposalRowKey, questionRowKey } from './decision-inbox-address'
import type { SupplierInvoiceAttestDue } from './types'

/** The groups, in the order the list runs them. */
export const NEXT_STEP_GROUPS = ['godkann', 'attestera', 'ratta', 'svara', 'hantera', 'betala', 'koppla', 'bokfor', 'hitta'] as const
export type NextStepGroup = (typeof NEXT_STEP_GROUPS)[number]

/** Where a row goes: a group, or På väg at the foot, where nothing waits for the person. */
export type NextStepPlace = NextStepGroup | 'pa_vag'

/** What a row is, which decides where it opens and what clears it. */
export type NextStepSubject =
  /** A row of Att bokföra's list: a bank row, a document or a skattekonto event. */
  | { kind: 'to_book'; row: ToBookRow }
  /** A document the Inkorg is still reading. */
  | { kind: 'reading'; inboxItemId: string }
  /** A letter the inflow sorter made a task: its file is opened to read it, Klar clears it. */
  | { kind: 'task'; inboxItemId: string; documentId: string | null }
  | {
      kind: 'supplier_invoice'
      supplierInvoiceId: string
      /** The posted verifikat that already books its payment: the row links the invoice to it. */
      bookedVerifikat?: { journalEntryId: string; voucher: string } | null
    }
  /** An invoice that waits for the person's attest, or for them to correct it: `rejected` holds what the attester said. */
  | { kind: 'attest'; supplierInvoiceId: string; rejected: SupplierInvoiceAttestDue['rejected'] }
  | { kind: 'question'; questionId: string }
  | { kind: 'proposal'; operationId: string }
  /** Several rows with one way through them, listed as one that unfolds (foldRows). */
  | { kind: 'fold'; fold: RowFold }

/**
 * Rows that are dealt with together, never one at a time:
 *   - feed: a payment provider's balance events on one cash account (a
 *     Stripe fee, a sale, a payout; lib/bookkeeping/feed-rows.ts). They are
 *     booked together, a samlingsverifikat per day, and none of them asks
 *     for a receipt of its own, so they are one row under Bokför;
 *   - portal: purchases whose invoices wait behind one supplier's login
 *     (Saknar underlag's portal): fetched in one visit, so they are one row
 *     under Hitta.
 * Each member is still the row it was, and opens as it did.
 */
export type RowFold =
  | { kind: 'feed'; cashAccountId: string | null; source: string; members: NextStepRow[] }
  | { kind: 'portal'; vendor: string; url: string; members: NextStepRow[] }
  /**
   * Bank rows from before the company's imported books end, which the
   * previous system already booked (lib/transactions/previous-system-rows.ts):
   * one row under Bokför, whose answer marks them as booked there.
   */
  | { kind: 'previous'; cutoff: string; members: NextStepRow[] }

/** How the amount is written: as Att bokföra writes a row of this kind (toBookAmountLabel). */
export type NextStepFigure = Pick<ToBookRow, 'kind' | 'amount' | 'currency'>

export interface NextStepRow {
  key: string
  place: NextStepPlace
  subject: NextStepSubject
  /** The row's own date; for something to pay, the day it falls due. */
  date: string | null
  name: string
  figure: NextStepFigure
  /** Past its due date with money left: shown red. */
  overdue: boolean
  /** A ready-made match: ticked for the Koppla press. */
  exact: boolean
  /** Att bokföra's rows a question or a proposal took in (one affär, one row). */
  takenIn: ToBookRow[]
}

/** A supplier invoice the Att betala read answers (GET /api/supplier-invoices?status=to_pay). */
export interface NextStepSupplierInvoice {
  id: string
  supplierName: string | null
  /** The supplier's own invoice number. */
  number: string | null
  dueDate: string
  /** What is left to pay, in the invoice's currency. */
  remaining: number
  currency: string
  isCreditNote: boolean
  /**
   * The posted verifikat that already books its payment (the payment facts'
   * booked_payment), with its bank row's day: the invoice is linked to it,
   * never paid again. Absent while unread.
   */
  bookedPayment?: { journalEntryId: string; voucher: string; date: string } | null
}

/** An open question of the question list (GET /api/questions). */
export interface NextStepQuestion {
  id: string
  text: string
  askedAt: string
  /** The bank rows its evidence names. */
  transactionIds: readonly string[]
}

/** A proposal waiting in Att godkänna (GET /api/pending-operations), its title in the viewer's language. */
export interface NextStepProposal {
  id: string
  title: string
  createdAt: string
  operationType: string
  params: Record<string, unknown> | null
}

export interface NextStepSources {
  /** Att bokföra's rows (buildToBookRows). */
  toBook: readonly ToBookRow[]
  /** The open bank rows behind them, as read: which supplier invoice a row's match names. */
  bankRows: readonly ToBookBankRow[]
  /** The Inkorg's items as read (scope=inbox): the documents' decisions, and the ones still being read. */
  inboxItems: readonly InkorgItem[]
  /** The bank rows Saknar underlag lists (their transaction ids); null when that list could not be read. */
  missingUnderlag: ReadonlySet<string> | null
  /** Of those, the ones whose document the Inkorg expects to arrive by itself. */
  onTheWay: ReadonlySet<string>
  /** The bank rows with a ready-made match (their transaction ids). */
  exact: ReadonlySet<string>
  supplierInvoices: readonly NextStepSupplierInvoice[]
  /** The invoices that wait for this person's attest. */
  attests?: readonly SupplierInvoiceAttestDue[]
  questions: readonly NextStepQuestion[]
  proposals: readonly NextStepProposal[]
  /** The Stockholm calendar day (yyyy-MM-dd) a due date is judged against. */
  today: string
  /** Where a purchase's invoice waits behind a login (Saknar underlag's portal), by its bank row's id. */
  portalOf?: ReadonlyMap<string, { vendor: string; url: string }>
}

export interface NextStepList {
  /** The groups that have rows, in NEXT_STEP_GROUPS order. */
  groups: Array<{ group: NextStepGroup; rows: NextStepRow[] }>
  /** På väg, folded at the foot. */
  onTheWay: NextStepRow[]
}

/**
 * The group of each of the Inkorg's questions about a document (focusDecision).
 * Null: nothing waits (booked, registered). A question the list never meets
 * (a document with no file or being read is not one of Att bokföra's rows; a
 * matched one has its bank row) still has its place, so a new question has to
 * be given one here.
 */
const DOCUMENT_PLACE: Readonly<Record<DecisionQuestion, NextStepPlace | null>> = {
  already_paid: 'koppla',
  already_booked_with: 'koppla',
  same_file_booked: 'koppla',
  purchase_on_entry: 'koppla',
  same_invoice_handled: 'koppla',
  same_purchase_booked: 'koppla',
  same_purchase_open: 'koppla',
  nothing_to_book: 'svara',
  payment_booked: 'koppla',
  underlag_off_entry: 'koppla',
  which_payment: 'koppla',
  invoice_paid: 'betala',
  who_paid: 'svara',
  company_card: 'svara',
  book_purchase: 'bokfor',
  unreadable: 'bokfor',
  not_read: 'bokfor',
  credit_note: 'bokfor',
  own_invoice: 'bokfor',
  final_tax: 'bokfor',
  skatteverket_letter: 'bokfor',
  no_file: 'hitta',
  reading: 'pa_vag',
  booked: null,
  supplier_invoice_done: null,
}

/** Where a document of Att bokföra's list goes: the Inkorg's question for it. */
export function documentPlace(item: InkorgItem, today: string): NextStepPlace | null {
  return DOCUMENT_PLACE[focusDecision(item, { bankMatch: item.bank_match ?? null, today }).question]
}

/**
 * Where a row of Att bokföra's list goes. A bank row with the match the
 * product has for it, or a document found for it, is Koppla; a salary run
 * the bank paid and nobody booked is booked first, on its run (Bokför). One
 * without underlag that Saknar underlag lists is Hitta, or På väg when its
 * document is expected; every other bank row and every skattekonto event is
 * Bokför. A document follows the Inkorg (documentPlace).
 */
export function toBookPlace(
  row: ToBookRow,
  context: Pick<NextStepSources, 'missingUnderlag' | 'onTheWay' | 'today'> & {
    item: InkorgItem | null
    /** The bank row as read, for what its text says it is. */
    bank?: Pick<ToBookBankRow, 'amount' | 'description' | 'merchant_name'> | null
  },
): NextStepPlace | null {
  if (row.kind === 'skattekonto') return 'bokfor'
  if (row.kind === 'document') return context.item ? documentPlace(context.item, context.today) : 'bokfor'
  if (row.suggestion) return row.suggestion.kind === 'salary_to_book' ? 'bokfor' : 'koppla'
  if (row.underlag === 'found') return 'koppla'
  const id = row.transactionId as string
  if (row.underlag === 'missing' && context.missingUnderlag?.has(id)) {
    // A payment no receipt exists for (Skatteverket, the bank's fees, a salary, a supplier payment
    // file, an utlägg) is booked, never hunted for: lib/bookkeeping/receiptless-payments.ts.
    if (context.bank && receiptlessPayment(context.bank)) return 'bokfor'
    return context.onTheWay.has(id) ? 'pa_vag' : 'hitta'
  }
  return 'bokfor'
}

/**
 * The inbox items a proposal deals with: the ones it names, and those whose
 * file it names. An agent that uploads a receipt and prepares the booking of
 * its purchase names the file.
 */
function proposalInboxItemIds(proposal: NextStepProposal, itemsOfFile: ReadonlyMap<string, readonly string[]>): string[] {
  return [
    ...handledInboxItemIds(proposal.operationType, proposal.params),
    ...handledDocumentIds(proposal.operationType, proposal.params).flatMap((id) => itemsOfFile.get(id) ?? []),
  ]
}

/** Newest first; rows without a date last, in the order they came. */
function newestFirst(a: NextStepRow, b: NextStepRow): number {
  if (a.date === b.date) return 0
  if (!a.date) return 1
  if (!b.date) return -1
  return a.date < b.date ? 1 : -1
}

/** Soonest first: what falls due first is paid first. Rows without a date last. */
function soonestFirst(a: NextStepRow, b: NextStepRow): number {
  if (a.date === b.date) return 0
  if (!a.date) return 1
  if (!b.date) return -1
  return a.date < b.date ? -1 : 1
}

/** The groups of supplier invoices to pay: what falls due first stands first. */
const DUE_FIRST: ReadonlySet<NextStepPlace> = new Set(['attestera', 'ratta', 'betala'])

function orderOf(group: NextStepPlace): (a: NextStepRow, b: NextStepRow) => number {
  // The order they are approved in, and so the order of their numbers: oldest staged first, as they were added (commit-order.ts).
  if (group === 'godkann') return () => 0
  if (DUE_FIRST.has(group)) return soonestFirst
  // The exact matches lead, so the rows the press confirms are the first ones under it.
  if (group === 'koppla') return (a, b) => Number(b.exact) - Number(a.exact) || newestFirst(a, b)
  return newestFirst
}

/** That order as a sort on one column, or null where it is none: Koppla's exact matches lead whatever their date, and a proposal's date can be its bank row's. */
export function ownSort(group: NextStepPlace): TxSort | null {
  if (group === 'koppla' || group === 'godkann') return null
  return { column: 'date', direction: DUE_FIRST.has(group) ? 'asc' : 'desc' }
}

const NO_FIGURE: NextStepFigure = { kind: 'document', amount: null, currency: null }

/**
 * The one row that says what a question or a proposal took in: the payment,
 * where it took in one bank row (with or without its documents), else the
 * only row there is. Null when several stand beside each other.
 */
export function takenInRow(takenIn: readonly ToBookRow[]): ToBookRow | null {
  const payments = takenIn.filter((row) => row.kind === 'bank')
  if (payments.length === 1) return payments[0]
  return takenIn.length === 1 ? takenIn[0] : null
}

function takenInFigure(takenIn: readonly ToBookRow[]): { date: string | null; figure: NextStepFigure } | null {
  const row = takenInRow(takenIn)
  return row && { date: row.date, figure: { kind: row.kind, amount: row.amount, currency: row.currency } }
}

export function buildNextStepList(sources: NextStepSources): NextStepList {
  const items = new Map(sources.inboxItems.map((item) => [item.id, item]))
  // The rows from outside, a bank row or a skattekonto event, by their id.
  const byRowId = new Map<string, ToBookRow>()
  const byDocument = new Map<string, ToBookRow>()
  for (const row of sources.toBook) {
    const rowId = row.transactionId ?? row.skattekontoId
    if (rowId) byRowId.set(rowId, row)
    if (row.kind === 'document' && row.inboxItemId) byDocument.set(row.inboxItemId, row)
  }

  const itemsOfFile = new Map<string, string[]>()
  for (const item of sources.inboxItems) {
    if (item.document_id) itemsOfFile.set(item.document_id, [...(itemsOfFile.get(item.document_id) ?? []), item.id])
  }

  const bankById = new Map(sources.bankRows.map((bank) => [bank.id, bank]))
  const rows: NextStepRow[] = []
  const takenKeys = new Set<string>()
  const take = (found: Array<ToBookRow | undefined>): ToBookRow[] => {
    const out: ToBookRow[] = []
    for (const row of found) {
      if (!row || takenKeys.has(row.key)) continue
      takenKeys.add(row.key)
      out.push(row)
    }
    return out
  }

  // A question first: the answer may change everything after it.
  for (const question of sources.questions) {
    const takenIn = take(question.transactionIds.map((id) => byRowId.get(id)))
    const one = takenInFigure(takenIn)
    rows.push({
      key: questionRowKey(question.id),
      place: 'svara',
      subject: { kind: 'question', questionId: question.id },
      date: one?.date ?? question.askedAt.slice(0, 10),
      name: question.text,
      figure: one?.figure ?? NO_FIGURE,
      overdue: false,
      exact: false,
      takenIn,
    })
  }

  // The inbox items a waiting proposal deals with: one still being read is not listed as on its way either.
  const proposedItems = new Set<string>()
  const proposalById = new Map(sources.proposals.map((proposal) => [proposal.id, { ...proposal, created_at: proposal.createdAt }]))
  for (const operationId of oldestStagedFirst([...proposalById.keys()], proposalById)) {
    const proposal = proposalById.get(operationId)!
    const itemIds = proposalInboxItemIds(proposal, itemsOfFile)
    for (const id of itemIds) proposedItems.add(id)
    const takenIn = take([
      ...proposalRowIds(proposal.params).map((id) => byRowId.get(id)),
      ...itemIds.map((id) => byDocument.get(id)),
    ])
    const one = takenInFigure(takenIn)
    rows.push({
      key: proposalRowKey(proposal.id),
      place: 'godkann',
      subject: { kind: 'proposal', operationId: proposal.id },
      date: one?.date ?? proposal.createdAt.slice(0, 10),
      name: proposal.title,
      figure: one?.figure ?? NO_FIGURE,
      overdue: false,
      exact: false,
      takenIn,
    })
  }

  for (const invoice of sources.attests ?? []) {
    rows.push({
      key: attestRowKey(invoice.supplier_invoice_id),
      place: invoice.rejected ? 'ratta' : 'attestera',
      subject: { kind: 'attest', supplierInvoiceId: invoice.supplier_invoice_id, rejected: invoice.rejected ?? null },
      date: invoice.due_date,
      name: invoice.supplier_name ?? invoice.supplier_invoice_number ?? '',
      figure: { kind: 'document', amount: invoice.total, currency: invoice.currency },
      overdue: isPastDue(invoice.due_date, sources.today),
      exact: false,
      takenIn: [],
    })
  }

  for (const row of sources.toBook) {
    if (takenKeys.has(row.key)) continue
    const item = row.kind === 'document' && row.inboxItemId ? (items.get(row.inboxItemId) ?? null) : null
    const bank = row.kind === 'bank' && row.transactionId ? (bankById.get(row.transactionId) ?? null) : null
    const place = toBookPlace(row, { ...sources, item, bank })
    if (place === null) continue
    // An unpaid invoice in the Inkorg is listed by when it falls due, as the Inkorg's row says it.
    const status = place === 'betala' && item ? rowStatus(item, item.bank_match, sources.today) : null
    const due = status?.kind === 'to_pay' ? status : null
    rows.push({
      key: row.key,
      place,
      subject: { kind: 'to_book', row },
      date: due ? due.dueDate : row.date,
      name: row.name,
      figure: { kind: row.kind, amount: row.amount, currency: row.currency },
      overdue: due?.overdue ?? false,
      exact: place === 'koppla' && row.kind === 'bank' && sources.exact.has(row.transactionId as string),
      takenIn: [],
    })
  }

  // A supplier invoice an open bank row pays is that row's Koppla row.
  const paidByOpenRow = new Set<string>()
  for (const bank of sources.bankRows) {
    const shown = byRowId.get(bank.id)?.suggestion?.kind === 'supplier_invoice'
    if (shown && !bank.supplier_invoice_id && bank.potential_supplier_invoice_id) paidByOpenRow.add(bank.potential_supplier_invoice_id)
  }
  for (const invoice of sources.supplierInvoices) {
    if (paidByOpenRow.has(invoice.id)) continue
    // Its payment is in the books already: linked to that verifikat (Koppla), never paid again.
    const booked = invoice.bookedPayment
    if (booked) {
      rows.push({
        key: `si:${invoice.id}`,
        place: 'koppla',
        subject: {
          kind: 'supplier_invoice',
          supplierInvoiceId: invoice.id,
          bookedVerifikat: { journalEntryId: booked.journalEntryId, voucher: booked.voucher },
        },
        date: booked.date,
        name: invoice.supplierName ?? invoice.number ?? '',
        figure: { kind: 'document', amount: invoice.remaining, currency: invoice.currency },
        overdue: false,
        exact: false,
        takenIn: [],
      })
      continue
    }
    rows.push({
      key: `si:${invoice.id}`,
      place: 'betala',
      subject: { kind: 'supplier_invoice', supplierInvoiceId: invoice.id },
      date: invoice.dueDate,
      name: invoice.supplierName ?? invoice.number ?? '',
      figure: { kind: 'document', amount: invoice.remaining, currency: invoice.currency },
      overdue: isOverduePayable(
        { due_date: invoice.dueDate, remaining_amount: invoice.remaining, is_credit_note: invoice.isCreditNote },
        sources.today,
      ),
      exact: false,
      takenIn: [],
    })
  }

  // A letter to handle, until Klar: the sorter's task (never one of Att bokföra's rows, never in the Inkorg's queues).
  for (const item of sources.inboxItems) {
    if (!openTask(item) || !isInboxItemUnbooked(item)) continue
    const head = itemHeadline(item)
    rows.push({
      key: `task:${item.id}`,
      place: 'hantera',
      subject: { kind: 'task', inboxItemId: item.id, documentId: item.document_id },
      date: head.documentDate ?? item.created_at.slice(0, 10),
      name: head.name ?? item.email_from?.trim() ?? '',
      figure: NO_FIGURE,
      overdue: false,
      exact: false,
      takenIn: [],
    })
  }

  // A document still being read waits for nobody; it comes back as a row of its own once read.
  for (const item of sources.inboxItems) {
    if (!stillInInbox(item) || itemStage(item) !== 'processing' || !item.document_id || proposedItems.has(item.id)) continue
    const head = itemHeadline(item)
    rows.push({
      key: `reading:${item.id}`,
      place: 'pa_vag',
      subject: { kind: 'reading', inboxItemId: item.id },
      date: head.documentDate ?? item.created_at.slice(0, 10),
      name: head.name ?? item.email_from?.trim() ?? '',
      figure: { kind: 'document', amount: head.amount, currency: head.amount == null ? null : head.currency },
      overdue: false,
      exact: false,
      takenIn: [],
    })
  }

  const { kept, folds } = foldRows(rows, sources)
  // Each group's own rows in its order, then what it gathered into folds: the rows a person decides come first.
  const groups = NEXT_STEP_GROUPS.map((group) => ({
    group,
    rows: [...kept.filter((row) => row.place === group).sort(orderOf(group)), ...folds.filter((row) => row.place === group).sort(newestFirst)],
  })).filter((entry) => entry.rows.length > 0)
  return { groups, onTheWay: kept.filter((row) => row.place === 'pa_vag').sort(orderOf('pa_vag')) }
}

/** The fewest purchases from one portal listed as one row: a single one is listed as it is. */
export const PORTAL_FOLD_MIN = 2

/** The bank row a list row is, when it is a bank row and nothing was found for it. */
function plainBankRow(row: NextStepRow): ToBookRow | null {
  const subject = row.subject
  return subject.kind === 'to_book' && subject.row.kind === 'bank' && subject.row.transactionId && !subject.row.inboxItemId ? subject.row : null
}

/**
 * The rows that are dealt with together, gathered (RowFold): a feed's rows
 * under Bokför or Hitta into one row per cash account under Bokför, and under
 * Hitta the purchases of one portal, when there are at least PORTAL_FOLD_MIN
 * of them. A bank row something was found for, and every other row, stays
 * as it is.
 */
function foldRows(
  rows: readonly NextStepRow[],
  sources: Pick<NextStepSources, 'bankRows' | 'portalOf'>,
): { kept: NextStepRow[]; folds: NextStepRow[] } {
  const feedOf = new Map<string, string>()
  for (const bank of sources.bankRows) {
    if (bank.import_source && isFeedConnectorRow(bank)) feedOf.set(bank.id, bank.import_source)
  }
  const feeds = new Map<string, { cashAccountId: string | null; source: string; members: NextStepRow[] }>()
  const portals = new Map<string, { vendor: string; url: string; members: NextStepRow[] }>()
  const kept: NextStepRow[] = []
  for (const row of rows) {
    const bank = plainBankRow(row)
    const id = bank?.transactionId ?? null
    const source = id ? feedOf.get(id) : undefined
    if (bank && source && (row.place === 'bokfor' || row.place === 'hitta')) {
      const key = feedFoldKey(bank.cashAccountId, source)
      const entry = feeds.get(key) ?? { cashAccountId: bank.cashAccountId, source, members: [] }
      // A feed's rows are booked, not hunted for one receipt each: every one of them opens as the bank row it is.
      entry.members.push({ ...row, place: 'bokfor' })
      feeds.set(key, entry)
      continue
    }
    const portal = id && row.place === 'hitta' ? sources.portalOf?.get(id) : undefined
    if (portal) {
      const key = portalFoldId(portal.vendor)
      const entry = portals.get(key) ?? { vendor: portal.vendor, url: portal.url, members: [] }
      entry.members.push(row)
      portals.set(key, entry)
      continue
    }
    kept.push(row)
  }

  const folds: NextStepRow[] = []
  const foldRow = (key: string, place: NextStepPlace, name: string, fold: RowFold): NextStepRow => {
    const members = [...fold.members].sort(newestFirst)
    return {
      key,
      place,
      subject: { kind: 'fold', fold: { ...fold, members } },
      date: members[0]?.date ?? null,
      name,
      figure: NO_FIGURE,
      overdue: false,
      exact: false,
      takenIn: [],
    }
  }
  for (const [key, feed] of feeds) {
    const name = feedProviderName(feed.source) ?? feed.members[0]?.name ?? feed.source
    folds.push(foldRow(`feed:${key}`, 'bokfor', name, { kind: 'feed', ...feed }))
  }
  for (const [key, portal] of portals) {
    if (portal.members.length < PORTAL_FOLD_MIN) {
      kept.push(...portal.members)
      continue
    }
    folds.push(foldRow(`portal:${key}`, 'hitta', portal.vendor, { kind: 'portal', ...portal }))
  }
  return { kept, folds }
}

/**
 * The list with the bank rows the previous system already booked gathered
 * into one row under Bokför (RowFold 'previous'), from wherever they were
 * listed. A row already in another fold, or one a question or a proposal
 * took in, stays where it is. Unchanged when there are none.
 */
export function foldPreviousSystem(
  list: NextStepList,
  rows: { cutoff: string; transactionIds: readonly string[] } | null,
): NextStepList {
  if (!rows || rows.transactionIds.length === 0) return list
  const wanted = new Set(rows.transactionIds)
  const members: NextStepRow[] = []
  const keep = (row: NextStepRow) => {
    const bank = plainBankRow(row)
    if (bank && wanted.has(bank.transactionId as string)) {
      members.push({ ...row, place: 'bokfor' })
      return false
    }
    return true
  }
  const groups = list.groups.map((entry) => ({ group: entry.group, rows: entry.rows.filter(keep) }))
  const onTheWay = list.onTheWay.filter(keep)
  if (members.length === 0) return list
  members.sort(newestFirst)
  const fold: NextStepRow = {
    key: `prev:${rows.cutoff}`,
    place: 'bokfor',
    subject: { kind: 'fold', fold: { kind: 'previous', cutoff: rows.cutoff, members } },
    date: members[0]?.date ?? null,
    name: '',
    figure: NO_FIGURE,
    overdue: false,
    exact: false,
    takenIn: [],
  }
  const bokfor = groups.find((entry) => entry.group === 'bokfor')
  if (bokfor) bokfor.rows = [...bokfor.rows, fold]
  else groups.push({ group: 'bokfor', rows: [fold] })
  const order = (group: NextStepGroup) => NEXT_STEP_GROUPS.indexOf(group)
  return {
    groups: groups.filter((entry) => entry.rows.length > 0).sort((a, b) => order(a.group) - order(b.group)),
    onTheWay,
  }
}

/** The rows a fold gathered, or none for any other row. */
export function foldMembers(row: NextStepRow): readonly NextStepRow[] {
  return row.subject.kind === 'fold' ? row.subject.fold.members : []
}

/** The bank rows the Koppla press confirms: the exact matches among the rows listed. */
export function exactTransactionIds(list: NextStepList): string[] {
  const koppla = list.groups.find((entry) => entry.group === 'koppla')?.rows ?? []
  return koppla.flatMap((row) => (row.exact && row.subject.kind === 'to_book' && row.subject.row.transactionId ? [row.subject.row.transactionId] : []))
}
