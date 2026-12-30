/**
 * "Det här vet vi" in an opened Inkorg item: what the affär's context bundle
 * (lib/operations/affar-context.ts, the one the customer's own AI reads)
 * adds to what the item already shows, and what is missing.
 *
 * The rows, in the order a person reads them:
 *   - the bank row (date, amount, the bank's own text), unless the item
 *     shows it already (the bank row card, "Kopplad till köpet", the
 *     purchase's own header under Saknar underlag);
 *   - each other document and where it came from (the door, the mail's
 *     sender, the day); the item's own document is the header's;
 *   - "Som förra gången": the account the counterparty was booked on, and how
 *     many times;
 *   - the saved facts about the counterparty, as someone wrote them;
 *   - where it stands, only what the item does not say: an open invoice the
 *     bank row pays or looks to pay, another match the app proposes for it, a
 *     transfer between own accounts, a period locked for its date.
 * Then the missing pieces (missingPieces, the bundle's own) that the page
 * does not already ask about, so a gap shows once: never the approval (the
 * item's own answers are that question), never the document where the view
 * or the question is about it (Saknar underlag, "Ingen läsbar fil kom fram",
 * "Underlaget saknas på verifikatet"), never the bank row under "Vem
 * betalade?" or the payment under "Hur betalas fakturan?". The bundle an AI
 * reads keeps every piece.
 *
 * Nothing (null) when the bundle adds nothing: no row and no missing piece
 * left. The next step stays the Inkorg's own decision: nothing here is an
 * action.
 */
import type { ToBookSuggestion } from '@/lib/bookkeeping/to-book'
import type { InboxDocumentKind } from '@/lib/documents/inbox-kind'
import type { IntakeSourceId } from '@/lib/intake/sources'
import type { AffarContext, AffarDocumentRole, AffarMissing, AffarSection } from '@/lib/operations/affar-context'
import type { DecisionQuestion } from './decision'

/** Saved facts shown; the bundle carries a few more for an AI. */
export const KNOWN_FACTS_SHOWN = 3

export type KnownRow =
  | { kind: 'bank_row'; date: string | null; amount: number | null; currency: string | null; text: string | null }
  | {
      kind: 'document'
      role: Exclude<AffarDocumentRole, 'anchor'>
      doc_kind: InboxDocumentKind | null
      seller: string | null
      door: IntakeSourceId | null
      sender: string | null
      /** When it came (the mail's day, else the day it was filed); the document's own date when nothing says where it came from. */
      date: string | null
    }
  | { kind: 'as_last_time'; account: string; seen_count: number }
  | { kind: 'facts'; texts: string[] }
  | { kind: 'invoice'; side: 'supplier' | 'customer'; via: 'matched' | 'proposed'; number: string | null; remaining: number | null; currency: string | null }
  | { kind: 'proposal'; suggestion: Exclude<ToBookSuggestion['kind'], 'invoice' | 'supplier_invoice'> }
  | { kind: 'own_transfer'; way: 'to' | 'from'; account: string; account_name: string | null; date: string }
  | { kind: 'period'; status: 'locked' | 'closed'; lock_date: string | null }

export interface WhatWeKnow {
  rows: KnownRow[]
  /** The missing pieces the page does not already ask about. */
  missing: AffarMissing[]
}

/** What the opened item already shows, so the section never says it twice. */
export interface ItemShows {
  /** document: an inbox item in focus; purchase: a bank row under Saknar underlag. */
  view: 'document' | 'purchase'
  /** The Inkorg's question for a document (focusDecision). */
  question?: DecisionQuestion | null
  /** The item shows the bank row already. */
  bankRowShown: boolean
}

function ok<T>(section: AffarSection<T> | undefined): (T & { status: 'ok' }) | null {
  return section && section.status === 'ok' ? (section as T & { status: 'ok' }) : null
}

/** The questions about a document that is missing: no file came, or it is not on the verifikat. */
const DOCUMENT_QUESTIONS: ReadonlySet<DecisionQuestion> = new Set(['no_file', 'underlag_off_entry'])

/** A missing piece the page already asks about, so the line leaves it out. */
function pageAsks(piece: AffarMissing, shows: ItemShows): boolean {
  switch (piece) {
    case 'approval':
      // Whatever waits for a yes, the item's own answers ask it.
      return true
    case 'document':
      return shows.view === 'purchase' || (!!shows.question && DOCUMENT_QUESTIONS.has(shows.question))
    case 'bank_row':
      return shows.question === 'who_paid'
    case 'payment':
      return shows.question === 'invoice_paid'
    case 'purpose':
      return false
  }
}

const text = (value: string | null | undefined): string | null => (value && value.trim() ? value.trim() : null)

export function whatWeKnow(ctx: AffarContext, shows: ItemShows): WhatWeKnow | null {
  const rows: KnownRow[] = []
  const evidence = ok(ctx.evidence)

  const bank = evidence?.bank_row ?? null
  if (bank && !shows.bankRowShown) {
    rows.push({ kind: 'bank_row', date: bank.date, amount: bank.amount, currency: bank.currency, text: text(bank.bank_text) ?? text(bank.description) })
  }

  for (const doc of evidence?.documents ?? []) {
    if (doc.role === 'anchor') continue
    const source = doc.source
    rows.push({
      kind: 'document',
      role: doc.role,
      doc_kind: doc.kind,
      seller: text(doc.seller?.name),
      door: source?.door ?? null,
      sender: text(source?.mail?.sender),
      date: source ? (source.mail?.received_at ?? source.arrived_at) : doc.document_date,
    })
  }

  const how = ok(ctx.how_you_book)
  if (how?.as_last_time) rows.push({ kind: 'as_last_time', account: how.as_last_time.account, seen_count: how.as_last_time.seen_count })

  const facts = (ok(ctx.saved_facts)?.facts ?? []).flatMap((fact) => (text(fact.content) ? [text(fact.content) as string] : []))
  if (facts.length > 0) rows.push({ kind: 'facts', texts: facts.slice(0, KNOWN_FACTS_SHOWN) })

  const state = ok(ctx.state)
  if (state && !state.set_aside) {
    const si = state.supplier_invoice
    if (si && si.via !== 'document' && si.open) {
      rows.push({ kind: 'invoice', side: 'supplier', via: si.via, number: si.number, remaining: si.remaining, currency: si.currency })
    }
    const ci = state.customer_invoice
    if (ci && ci.open) rows.push({ kind: 'invoice', side: 'customer', via: ci.via, number: ci.number, remaining: ci.remaining, currency: ci.currency })
    const suggestion = state.to_book?.suggestion?.kind ?? null
    if (suggestion && suggestion !== 'invoice' && suggestion !== 'supplier_invoice') rows.push({ kind: 'proposal', suggestion })
    const transfer = state.own_transfer
    if (transfer) rows.push({ kind: 'own_transfer', way: transfer.way, account: transfer.account, account_name: transfer.account_name, date: transfer.date })
    const verdict = ok(ctx.period)?.verdict ?? null
    if (!state.booked && verdict && !verdict.lookup_failed && verdict.status !== 'open') {
      rows.push({ kind: 'period', status: verdict.status, lock_date: verdict.layer === 'company_lock_date' ? verdict.lock_date : null })
    }
  }

  const missing = ctx.missing.filter((piece) => !pageAsks(piece, shows))
  if (rows.length === 0 && missing.length === 0) return null
  return { rows, missing }
}
