/**
 * What a row of Inkorg shows before it is opened, in Inkommande's row
 * anatomy: who it is with (for the mark), its name, and under it the ask:
 * what the opened row's main button does, where the list already knows it,
 * else the plain question the row puts. Nothing here is worked out a second
 * time: the stage the row opens on (stageOf) decides the ask, a document
 * asks the Inkorg's own question for it (focusDecision, the question that
 * placed it in its group), a bank row's match is the one Att bokföra has,
 * and a proposal's amount is the one its review names (headlineAmount). A
 * proposal's title says what it does, so under it stands the account it lands
 * on. An account the list has not read is never named: the row then says the ask.
 *
 * Pure: no client, no I/O, no React. The list translates the ask.
 */
import type { PendingOperation } from '@/types'
import type { ToBookSuggestion } from '@/lib/bookkeeping/to-book'
import { namesSkatteverket } from '@/lib/bookkeeping/skatteverket-payment'
import { withoutCardToken } from '@/lib/documents/bank-match/card-token'
import { focusDecision, type DecisionQuestion } from '@/lib/inkorg/decision'
import type { InkorgItem } from '@/lib/inkorg/items'
import { readableName } from '@/lib/inkorg/names'
import type { AppQuestion } from '@/lib/questions/app-answer'
import type { EvidenceLine } from '@/lib/questions/evidence-lines'
import type { AccountReason } from '@/lib/supplier-invoices/account-reason'
import type { DecisionAccount, SupplierInvoiceDecisionFacts } from '@/lib/supplier-invoices/decision-facts'
import { costAccountsOf, type CostRow } from '@/lib/supplier-invoices/account-reason'
import { stageOf } from '@/lib/worklist/decision-inbox'
import { takenInRow, type NextStepFigure, type NextStepRow } from '@/lib/worklist/next-step-list'
import { headlineAmount } from '@/components/pending-operations/review-model'

/** What the opened row asks, or the main button it opens on does. */
export type RowAsk =
  /** Words the row already holds: an open question, or why it is asked. */
  | { kind: 'text'; text: string }
  /** The Inkorg's question for a document (inkorg.q_*), with the day a bank row looks to have paid it and the verifikat that booked the invoice it copies. */
  | { kind: 'document'; question: DecisionQuestion; paidOn: string | null; copyOf: string | null }
  /** A purchase addressed to another company (FocusDecision.addressedElsewhere): said before its own question. */
  | { kind: 'other_company' }
  /** Koppla to the match the product has for a bank row; null names no verifikat of its own. */
  | { kind: 'match'; suggestion: ToBookSuggestion | null }
  /** A supplier invoice whose payment a posted verifikat books: Koppla to it. */
  | { kind: 'link_paid'; voucher: string }
  | { kind: 'book_payment' }
  | { kind: 'book_salary'; period: string }
  | { kind: 'skattekonto' }
  | { kind: 'missing' }
  | { kind: 'pay'; dueDate: string; overdue: boolean }
  /** The account an invoice to attest lands on and why; null for one that names none. */
  | { kind: 'attest'; account: Pick<DecisionAccount, 'account' | 'name'> | null; reason: AccountReason | null }
  /** An invoice an attester rejected, and why. */
  | { kind: 'rejected'; comment: string | null }
  /** The account approving a proposal books the purchase or the sale on. */
  | { kind: 'account'; account: string }
  | { kind: 'task' }
  | { kind: 'reading' }
  | { kind: 'expected' }
  /** A feed's rows, booked together: how many, since the oldest of them. */
  | { kind: 'fold_feed'; count: number; since: string | null }
  /** Purchases whose invoices wait in one portal: how many. */
  | { kind: 'fold_portal'; count: number }
  /** Bank rows the previous system already booked: how many, up to the day its books end. */
  | { kind: 'fold_previous'; count: number; cutoff: string }

export interface RowFace {
  /** The row's name; null when it has none (the list names it as Att bokföra does). */
  title: string | null
  /**
   * Who the row is with, for its mark; null when it names nobody (a question
   * about nothing, a proposal with no party). Skatteverket wears its own mark.
   */
  counterpart: { name: string; logoUrl: string | null; skatteverket: boolean } | null
  ask: RowAsk | null
  /** The amount the opened row heads with, where the row carries none of its own (a question's bank row). */
  figure: NextStepFigure
}

/** What a row reads off its proposal. */
export type RowProposal = Pick<PendingOperation, 'operation_type' | 'preview_data'> & Partial<Pick<PendingOperation, 'params' | 'operation_number'>>

export interface RowFaceSources {
  /** The Inkorg's items as read, by id. */
  items: ReadonlyMap<string, InkorgItem>
  /** The open questions as read, by id. */
  questions: ReadonlyMap<string, AppQuestion>
  /** The proposals as read, by id. */
  proposals: ReadonlyMap<string, RowProposal>
  /** What a yes to each invoice to attest rests on, by id, once read. */
  attestFacts?: ReadonlyMap<string, Pick<SupplierInvoiceDecisionFacts, 'accounts' | 'reason'>>
  /** The Stockholm calendar day (yyyy-MM-dd) a due date is judged against. */
  today: string
}

/** The record a question is about, in the order its opened sheet prefers them. */
export function questionAbout(question: Pick<AppQuestion, 'evidence'>): { document: EvidenceLine | null; record: EvidenceLine | null } {
  const found = question.evidence.filter((line) => line.found)
  const document = found.find((line) => line.kind === 'document') ?? null
  const record = found.find((line) => line.kind === 'transaction') ?? found[0] ?? null
  return { document, record }
}

/** The party a proposal names in its preview, when it names one. */
function proposalParty(op: Pick<PendingOperation, 'preview_data'> | undefined): string | null {
  const data = (op?.preview_data ?? null) as Record<string, unknown> | null
  for (const key of ['supplier_name', 'customer_name'] as const) {
    const value = data?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

/**
 * The account a proposal books the purchase or the sale on, as it was staged:
 * the largest of an invoice's rows, or the one a bank row is booked against
 * (which side it stands on follows the row's direction). Null for any other
 * proposal, and where the staged fields do not say.
 */
function proposalAccount(op: RowProposal, bankAmount: number | null): string | null {
  if (op.operation_type === 'create_supplier_invoice_from_inbox') {
    const items = (op.params as Record<string, unknown> | null | undefined)?.items
    return Array.isArray(items) ? (costAccountsOf(items as CostRow[]).accounts[0]?.account ?? null) : null
  }
  if (op.operation_type !== 'categorize_transaction' || !bankAmount) return null
  const data = (op.preview_data ?? null) as Record<string, unknown> | null
  const account = bankAmount > 0 ? data?.credit_account : data?.debit_account
  return typeof account === 'string' && account ? account : null
}

/** A named party with its mark: Skatteverket's own, else the icon stored for the document's sender. */
function party(name: string | null | undefined, item: InkorgItem | null): RowFace['counterpart'] {
  const trimmed = name?.trim()
  if (!trimmed) return null
  return { name: trimmed, logoUrl: item?.logo_url ?? null, skatteverket: namesSkatteverket(trimmed) }
}

/**
 * A row's name as the list shows it: a bank's capitals set as a person reads
 * them, without the card token every purchase on the card repeats
 * ("KONTORSBUTIKEN K4821" -> "Kontorsbutiken"). The opened row quotes the bank's
 * text as written.
 */
export function shownTitle(name: string | null | undefined): string | null {
  const trimmed = name?.trim()
  return trimmed ? readableName(withoutCardToken(trimmed)) : null
}

export function rowFace(row: NextStepRow, sources: RowFaceSources): RowFace {
  const plain: RowFace = { title: shownTitle(row.name), counterpart: party(row.name, null), ask: null, figure: row.figure }
  const subject = row.subject

  // Nothing waits for the person: what it waits for instead.
  if (row.place === 'pa_vag') {
    const item = subject.kind === 'reading' ? (sources.items.get(subject.inboxItemId) ?? null) : null
    return { ...plain, counterpart: party(row.name, item), ask: subject.kind === 'reading' ? { kind: 'reading' } : { kind: 'expected' } }
  }

  if (subject.kind === 'question') {
    const question = sources.questions.get(subject.questionId)
    if (!question) return plain
    const { document, record } = questionAbout(question)
    const about = record?.label ?? document?.label ?? null
    const figure =
      row.figure.amount == null && record?.amount != null
        ? { kind: record.kind === 'transaction' ? ('bank' as const) : ('document' as const), amount: record.amount, currency: record.currency ?? 'SEK' }
        : row.figure
    // Named for what it is about, as its opened sheet is; the question under it. With nothing to name, the question leads.
    if (about) return { title: shownTitle(about), counterpart: party(about, null), ask: { kind: 'text', text: question.question }, figure }
    return { title: question.question, counterpart: null, ask: question.why ? { kind: 'text', text: question.why } : null, figure }
  }

  if (subject.kind === 'proposal') {
    const op = sources.proposals.get(subject.operationId)
    const name = takenInRow(row.takenIn)?.name ?? proposalParty(op)
    const amount = op ? headlineAmount(op) : null
    // The amount its review heads with, where the row took in no bank row or document of its own.
    const figure = row.figure.amount == null && amount ? { kind: 'document' as const, amount: amount.value, currency: amount.currency } : row.figure
    const account = op ? proposalAccount(op, row.figure.kind === 'bank' ? row.figure.amount : null) : null
    return { ...plain, counterpart: party(name, null), ask: account ? { kind: 'account', account } : null, figure }
  }

  if (subject.kind === 'task') {
    const item = sources.items.get(subject.inboxItemId) ?? null
    return { ...plain, counterpart: party(row.name, item), ask: { kind: 'task' } }
  }

  if (subject.kind === 'attest') {
    if (subject.rejected) return { ...plain, ask: { kind: 'rejected', comment: subject.rejected.comment } }
    const facts = sources.attestFacts?.get(subject.supplierInvoiceId)
    return { ...plain, ask: facts ? { kind: 'attest', account: facts.accounts[0] ?? null, reason: facts.reason } : null }
  }

  if (subject.kind === 'supplier_invoice') {
    const booked = subject.bookedVerifikat
    return {
      ...plain,
      ask: booked ? { kind: 'link_paid', voucher: booked.voucher } : row.date ? { kind: 'pay', dueDate: row.date, overdue: row.overdue } : null,
    }
  }

  if (subject.kind === 'fold') {
    const { fold } = subject
    if (fold.kind === 'portal') return { ...plain, ask: { kind: 'fold_portal', count: fold.members.length } }
    if (fold.kind === 'previous') return { ...plain, ask: { kind: 'fold_previous', count: fold.members.length, cutoff: fold.cutoff } }
    const since = fold.members.reduce<string | null>((oldest, m) => (m.date && (!oldest || m.date < oldest) ? m.date : oldest), null)
    return { ...plain, ask: { kind: 'fold_feed', count: fold.members.length, since } }
  }

  if (subject.kind === 'reading') {
    return { ...plain, counterpart: party(row.name, sources.items.get(subject.inboxItemId) ?? null), ask: { kind: 'reading' } }
  }

  const stage = stageOf(row)
  const found = subject.row.inboxItemId ? (sources.items.get(subject.row.inboxItemId) ?? null) : null
  // A skattekonto event is Skatteverket's own record, whatever its text says.
  const counterpart = subject.row.kind === 'skattekonto' ? { name: 'Skatteverket', logoUrl: null, skatteverket: true } : party(row.name, found)
  const face: RowFace = { ...plain, counterpart }
  switch (stage?.kind) {
    case 'document': {
      if (!found) return face
      // An unpaid invoice under Betala says when it falls due, as the supplier invoices beside it do.
      if (row.place === 'betala' && row.date) return { ...face, ask: { kind: 'pay', dueDate: row.date, overdue: row.overdue } }
      const decision = focusDecision(found, { bankMatch: found.bank_match ?? null, today: sources.today })
      if (decision.addressedElsewhere) return { ...face, ask: { kind: 'other_company' } }
      const paidOn = decision.evidence?.kind === 'bank_match' ? decision.evidence.date : null
      return { ...face, ask: { kind: 'document', question: decision.question, paidOn, copyOf: found.same_invoice?.handled_voucher ?? null } }
    }
    case 'missing':
      return { ...face, ask: { kind: 'missing' } }
    case 'skattekonto':
      return { ...face, ask: { kind: 'skattekonto' } }
    case 'bank': {
      if (stage.door === 'screen' && !row.exact) return { ...face, ask: { kind: 'book_payment' } }
      if (stage.door === 'salary_run' && stage.row.suggestion?.kind === 'salary_to_book') {
        return { ...face, ask: { kind: 'book_salary', period: stage.row.suggestion.period } }
      }
      return { ...face, ask: { kind: 'match', suggestion: stage.row.suggestion } }
    }
    default:
      return face
  }
}

/**
 * The ask a shown group's rows have in common, said once over them instead of
 * on every row: only when every row that asks something asks the same, and
 * two or more do. Lifted from half of the rows, it read as the whole group's
 * question over rows that ask something else ("Vilken faktura krediterar
 * den?" over a tax event). Null when no ask is shared by all.
 */
export function sharedAsk(asks: readonly (string | null)[]): string | null {
  const said = asks.filter((ask): ask is string => Boolean(ask))
  if (said.length < 2) return null
  return said.every((ask) => ask === said[0]) ? said[0] : null
}
