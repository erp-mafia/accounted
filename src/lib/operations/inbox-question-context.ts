/**
 * What the company has said and decided already, for the one inbox question
 * (./inbox-question.ts): a person reading an old invoice out of a mailbox
 * knows that the card it bills is private, or that it was credited last
 * month. The document says neither.
 *
 *   - the saved facts every agent is given (lib/agent-context/remembered-facts.ts),
 *     newest first, all of them up to a size guard;
 *   - what people did with earlier documents: taken out of the inbox, or put
 *     back after the system had taken them out. Only a person's own decisions,
 *     never the system's: an answer must not become the evidence for the next
 *     one. A removal from a supplier the company books is left out: most of
 *     those are a second copy, and say nothing about the supplier;
 *   - the supplier invoices registered under the document's number, and
 *     whether one of them settles it (settledBy).
 *
 * Each read is best effort: one that fails is logged and left out, and the
 * question is asked without it.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadGivenFactTexts } from '@/lib/agent-context/remembered-facts'
import { normaliseSupplierName } from '@/lib/documents/same-invoice-reading'
import type { Logger } from '@/lib/logger'
import { equalOre } from '@/lib/money'

/** How much of the saved facts the model is shown: a company holds a handful, so this only guards an outlier. */
const FACTS_CHARS = 12_000
/** The newest decisions read, and shown, of each kind: more are read than shown, since most removals say nothing. */
const DECISIONS_READ = 200
const DECISIONS_SHOWN = 30
/** Registered invoices read under one number: a number is unique per supplier, so few suppliers share one. */
const REGISTERED_READ = 50

/** A supplier invoice registered under the document's number. */
export interface RegisteredInvoice {
  id: string
  supplier_id: string | null
  supplier: string | null
  number: string | null
  invoice_date: string | null
  total: number
  currency: string
  status: string
  /** Whether it has its own file: without one, the document may be the underlag it lacks. */
  has_file: boolean
  /** When the company paid it, or registered the credit note for it; null when neither, or not known. */
  settled_at: string | null
}

/** What a person did with an earlier document. */
export interface PersonDecision {
  decided: 'removed' | 'kept'
  on: string | null
  supplier: string | null
  from: string | null
  subject: string | null
}

export interface QuestionContext {
  facts: string[]
  decisions: PersonDecision[]
  registered: RegisteredInvoice[]
}

type Log = Pick<Logger, 'warn'>

async function orNone<T>(what: string, companyId: string, log: Log, read: () => Promise<T[]>): Promise<T[]> {
  try {
    return await read()
  } catch (err) {
    log.warn('inbox question: asked without context', { companyId, what, reason: err instanceof Error ? err.message : String(err) })
    return []
  }
}

/** The newest saved facts that fit the size guard. */
async function savedFacts(supabase: SupabaseClient, companyId: string): Promise<string[]> {
  const kept: string[] = []
  let used = 0
  for (const { content } of await loadGivenFactTexts(supabase, companyId)) {
    used += content.length
    if (used > FACTS_CHARS) break
    kept.push(content)
  }
  return kept
}

interface DecisionRow {
  created_at: string | null
  supplier: string | null
  email_from: string | null
  email_subject: string | null
}

const decisionOf = (decided: PersonDecision['decided'], row: DecisionRow): PersonDecision => ({
  decided,
  on: row.created_at?.slice(0, 10) ?? null,
  supplier: row.supplier,
  from: row.email_from,
  subject: row.email_subject,
})

/** Taken out of the inbox by a person, who may have pressed yes to an agent's proposal. */
async function removedByPeople(supabase: SupabaseClient, companyId: string): Promise<PersonDecision[]> {
  const { data, error } = await supabase
    .from('suggestion_log')
    .select('created_at, supplier:removed_item->extracted_data->supplier->>name, email_from:removed_item->>email_from, email_subject:removed_item->>email_subject')
    .eq('company_id', companyId)
    .eq('actor_type', 'user')
    .not('removed_item', 'is', null)
    .order('created_at', { ascending: false })
    .limit(DECISIONS_READ)
  if (error) throw new Error(error.message)
  return ((data ?? []) as unknown as DecisionRow[]).map((row) => decisionOf('removed', row))
}

/** Put back in the inbox by a person after the system had placed it. */
async function keptByPeople(supabase: SupabaseClient, companyId: string): Promise<PersonDecision[]> {
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select('created_at:sorted_at, supplier:extracted_data->supplier->>name, email_from, email_subject')
    .eq('company_id', companyId)
    .eq('sort_reason', 'person_returned')
    .order('sorted_at', { ascending: false, nullsFirst: false })
    .limit(DECISIONS_SHOWN)
  if (error) throw new Error(error.message)
  return ((data ?? []) as unknown as DecisionRow[]).map((row) => decisionOf('kept', row))
}

interface InvoiceRow {
  id: string
  supplier_id: string | null
  supplier_invoice_number: string | null
  invoice_date: string | null
  total: number | string
  currency: string | null
  status: string
  paid_at: string | null
  document_id: string | null
  supplier: { name: string | null } | null
}

/** The supplier invoices registered under `number`, whoever the supplier: the reading may spell the name its own way. */
async function registeredUnder(supabase: SupabaseClient, companyId: string, number: string): Promise<RegisteredInvoice[]> {
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select('id, supplier_id, supplier_invoice_number, invoice_date, total, currency, status, paid_at, document_id, supplier:suppliers(name)')
    .eq('company_id', companyId)
    .eq('supplier_invoice_number', number)
    .eq('is_credit_note', false)
    .order('invoice_date', { ascending: false })
    .limit(REGISTERED_READ)
  if (error) throw new Error(error.message)
  const rows = (data ?? []) as unknown as InvoiceRow[]
  const credited = rows.filter((row) => row.status === 'credited').map((row) => row.id)
  const creditedAt = new Map<string, string>()
  if (credited.length > 0) {
    const credits = await supabase.from('supplier_invoices').select('credited_invoice_id, created_at').eq('company_id', companyId).in('credited_invoice_id', credited).order('created_at', { ascending: true })
    if (credits.error) throw new Error(credits.error.message)
    for (const credit of (credits.data ?? []) as Array<{ credited_invoice_id: string; created_at: string }>) creditedAt.set(credit.credited_invoice_id, credit.created_at)
  }
  return rows.map((row) => ({
    id: row.id,
    supplier_id: row.supplier_id,
    supplier: row.supplier?.name ?? null,
    number: row.supplier_invoice_number,
    invoice_date: row.invoice_date,
    total: Number(row.total),
    currency: (row.currency || 'SEK').toUpperCase(),
    status: row.status,
    has_file: !!row.document_id,
    settled_at: row.status === 'paid' ? row.paid_at : (creditedAt.get(row.id) ?? null),
  }))
}

/** Everything the company has said and decided that bears on a document with this number. `booked`: every supplier it books. */
export async function readQuestionContext(
  supabase: SupabaseClient,
  companyId: string,
  document: { number: string | null; booked: readonly string[] },
  log: Log,
): Promise<QuestionContext> {
  const { number } = document
  const [facts, removed, kept, registered] = await Promise.all([
    orNone('saved facts', companyId, log, () => savedFacts(supabase, companyId)),
    orNone('removed by people', companyId, log, () => removedByPeople(supabase, companyId)),
    orNone('kept by people', companyId, log, () => keptByPeople(supabase, companyId)),
    number ? orNone('registered invoices', companyId, log, () => registeredUnder(supabase, companyId, number)) : Promise.resolve([]),
  ])
  const booked = new Set(document.booked.map((name) => normaliseSupplierName(name)))
  const telling = removed.filter((d) => (d.supplier || d.from || d.subject) && !(d.supplier && booked.has(normaliseSupplierName(d.supplier))))
  return { facts, decisions: [...kept, ...telling.slice(0, DECISIONS_SHOWN)], registered }
}

/** What the document says of itself, as settledBy compares it. */
export interface SettledDocument {
  /** What it is (resolveInboxKind): only a supplier invoice asks to be paid. */
  kind: string | null
  /** The supplier card it was matched to. */
  supplierId: string | null
  supplierName: string | null
  total: number | null
  currency: string | null
  /** When its mail came. */
  received: string | null
}

/**
 * The registered invoice that settles the document: the same number (the
 * read above), the same supplier, the same amount to the öre in the same
 * read currency, paid or credited, and that after the mail came. A mail that
 * asks for more (a reminder with a fee) or that came once the invoice was
 * settled (the money may not have arrived, or the supplier disagrees with
 * the credit) is something new, and nothing here settles it. Nor is anything
 * settled that the books may need: a receipt is the underlag of the payment,
 * and an invoice registered without its file may be waiting for this one.
 * The supplier is the card it was matched to; the name counts only where
 * one of the two has no card. Pure.
 */
export function settledBy(document: SettledDocument, registered: readonly RegisteredInvoice[]): RegisteredInvoice | null {
  const { total, supplierId } = document
  const received = document.received ? Date.parse(document.received) : Number.NaN
  const currency = document.currency?.toUpperCase()
  if (document.kind !== 'supplier_invoice' || total === null || !currency || Number.isNaN(received)) return null
  const name = normaliseSupplierName(document.supplierName)
  return (
    registered.find((invoice) => {
      if ((invoice.status !== 'paid' && invoice.status !== 'credited') || !invoice.has_file) return false
      const sameSupplier = supplierId && invoice.supplier_id ? invoice.supplier_id === supplierId : !!name && normaliseSupplierName(invoice.supplier) === name
      const settled = invoice.settled_at ? Date.parse(invoice.settled_at) : Number.NaN
      return sameSupplier && invoice.currency === currency && equalOre(invoice.total, total) && settled > received
    }) ?? null
  )
}
