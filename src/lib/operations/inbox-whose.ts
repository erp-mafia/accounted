/**
 * Whose a purchase read out of a connected mailbox is: the receiving
 * company's, another of the mailbox owner's companies', or nobody's here.
 *
 * A mailbox is connected in one company, and the reader files everything that
 * looks like a purchase. Not all of it is the company's:
 *   - another of the owner's companies: a person with a holding company and an
 *     operating company, or two businesses, often has one mailbox for both;
 *   - someone else: an invoice to a private person or to a company the owner
 *     does not keep (a customer's invoice forwarded for help, a supplier's
 *     invoice to its own customer);
 *   - nothing real: a test order from a webshop being set up, a sample, a
 *     picture of an invoice in a design or an ad.
 * Each of those otherwise asks how it was paid, to be booked in the wrong
 * books or removed by hand.
 *
 * Once a mailbox item is read as a purchase (an invoice, a receipt, a credit
 * note, or another document with an amount):
 *   1. the buyer's organisationsnummer or Swedish VAT number names one of the
 *      owner's companies: it is that company's, no model asked;
 *   2. it is addressed to the receiving company or to the mailbox's owner, is
 *      paid with a card the company knows, or comes from a supplier the
 *      company books: it stays, no model asked;
 *   3. otherwise the model is shown the companies (name, legal form, number,
 *      the suppliers each books, whether each knows the card that paid), the
 *      owner's name, the fields read off the document and the start of the
 *      mail, and answers: the receiving company, another of the owner's
 *      companies, someone else, not a real purchase, or not sure. Only a plain
 *      answer acts; the receiving company, "unsure" and any failure leave it,
 *      asking as before.
 *
 * A simple question to the model rather than more rules: the evidence a
 * person weighs (whose card paid, who the invoice is to, that "Test Testsson"
 * at example.com is a test) does not fit rules that do not break.
 *
 * Decides only: the inbox files another company's document there and takes
 * items out (invoice-inbox/lib/file-in-other-company.ts). Never an item filed
 * here from another company already (channel_context filed_from_company_id),
 * so nothing moves back and forth. The model sees the reading's fields and the
 * mail's first lines, never the file.
 */
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getAiService } from '@/lib/ai'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { readCardOf, readKnownCards } from '@/lib/documents/bank-match/known-cards'
import { isOwnIssuedInvoice } from '@/lib/documents/inbox-kind'
import { INBOX_ITEM_DOCUMENT_HOLD, itemStage, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { normaliseSupplierName } from '@/lib/documents/same-invoice-reading'
import { placedByAPerson, type SortedItemFields } from '@/lib/intake/sorted-place'
import { addressedToCompany, companyNamedByNumber, type NumberedCompany } from '@/lib/inkorg/private-purchase'
import { createLogger, type Logger } from '@/lib/logger'
import { bookedSuppliers } from './inbox-private'

const defaultLog = createLogger('inbox.whose')

/** The feature the model call is metered under (ai_usage_events). */
const METER_FEATURE = 'mailbox_company_check'

/**
 * The most other companies the model is shown. An owner with more keeps other
 * people's books (a byrå): only a number moves a document to one of them then,
 * never a guess among clients.
 */
export const MAX_COMPANIES_ASKED = 6

/** How many booked suppliers each company is shown with, most booked first. */
const SUPPLIERS_SHOWN = 15

/** How much of the mail's text the model is shown: the greeting and the first lines say who it is to. */
const MAIL_EXCERPT_CHARS = 800

/** The kinds read as a purchase; any other kind counts only with an amount. */
const PURCHASE_KINDS: ReadonlySet<string> = new Set(['supplier_invoice', 'receipt', 'credit_note'])

const ITEM_COLUMNS = `id, user_id, status, document_id, email_subject, email_from, email_body_text, channel_context, extracted_data, matched_supplier_id, routed_to_arkiv_at, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id, sort_reason, handled_at, ${INBOX_ITEM_DOCUMENT_HOLD}`

interface ItemRow extends SortedItemFields {
  id: string
  user_id: string | null
  status: string | null
  document_id: string | null
  email_subject: string | null
  email_from: string | null
  email_body_text: string | null
  channel_context: { mail_mailbox?: unknown; filed_from_company_id?: unknown } | null
  extracted_data: Record<string, unknown> | null
  matched_supplier_id: string | null
  routed_to_arkiv_at: string | null
  matched_transaction_id: string | null
  created_supplier_invoice_id: string | null
  created_journal_entry_id: string | null
  document_journal_entry_id: string | null
}

export interface CompanyRow extends NumberedCompany {
  entity_type: string | null
}

/** Where a mailbox document belongs when it is not the receiving company's. */
export type MailboxPlace =
  | {
      kind: 'other_company'
      companyId: string
      /** The person the mailbox is connected by, who keeps that company's books too: the new item is filed as theirs. */
      ownerUserId: string
      basis: 'number' | 'model'
      /** The model's reason, at most twelve words; null for a number. */
      reason: string | null
    }
  | {
      kind: 'not_the_companys'
      /** Addressed to someone the owner keeps no books for, or no real purchase at all (a test, a sample, a picture). */
      why: 'someone_else' | 'not_real'
      reason: string | null
    }

const AnswerSchema = z.object({
  answer: z.string().min(1).max(20),
  reason: z.string().max(200).nullable().default(null),
})

const SYSTEM = `You decide whose a document found in a person's mailbox is, for a bookkeeping system.

The mailbox was connected in one company, "receiving". The person may keep the books of other companies too. You get each company's name, legal form, organisation number, the suppliers it has booked, and whether it knows the card that paid; the mailbox owner's name; the fields read off the document; and the start of the mail it came in.

Answer one of:
- "receiving", or another company's key: the company whose underlag it is. What decides it, strongest first: the buyer the document names, by number or by name; the card that paid, when one company knows it and the others do not; a supplier only one of the companies books; what was bought, and which company's business it fits.
- "someone_else": it is plainly addressed to a person or a company that is none of these companies and not the mailbox owner, such as a private customer's invoice or another business's own invoice that was forwarded.
- "not_real": it is plainly not a real purchase: a test order or sample (test names, example.com addresses, a "testvara"), a picture of an invoice inside a design or an ad, a template.
- "unsure": anything else, and whenever it could be the receiving company's. An invoice or receipt to the mailbox owner by name is the company's as often as not: "unsure" or "receiving", never "someone_else". A private purchase of the owner's is "unsure".

When in doubt, "unsure": the person decides then. The reason is at most twelve words.`

/** The answer's shape, restricted to the companies shown and the other answers. */
function answerTool(keys: string[]) {
  return {
    type: 'object',
    properties: {
      answer: { type: 'string', enum: [...keys, 'someone_else', 'not_real', 'unsure'] },
      reason: { type: ['string', 'null'], description: 'At most twelve words: what decides it.' },
    },
    required: ['answer', 'reason'],
    additionalProperties: false,
  }
}

export type Buyer = { name?: string | null; orgNumber?: string | null; vatNumber?: string | null } | null | undefined

/** Whether the reading is a purchase this check judges: a purchase kind, or another kind with an amount. */
function readsAsPurchase(data: Record<string, unknown>): boolean {
  const kind = typeof data.documentKind === 'string' ? data.documentKind : null
  if (kind && PURCHASE_KINDS.has(kind)) return true
  const total = (data.totals as { total?: unknown } | null | undefined)?.total
  return typeof total === 'number' && Number.isFinite(total) && total !== 0
}

/** Whether the buyer named is the person by name: the first line, case and punctuation aside. */
export function namesThePerson(buyer: Buyer, fullName: string | null): boolean {
  const theirs = normaliseSupplierName((buyer?.name ?? '').split('\n')[0])
  const own = normaliseSupplierName(fullName)
  if (!theirs || !own) return false
  const ownWords = own.split(' ').filter((word) => word.length >= 2)
  // "Jakob Wennberg" is "Jakob Leonard Wennberg": every word of the shorter name is in the longer.
  const theirWords = new Set(theirs.split(' '))
  return ownWords.length >= 2 && [ownWords[0], ownWords[ownWords.length - 1]].every((word) => theirWords.has(word))
}

/** What the reading says, as the model is shown it: fields and the start of the mail, never the file. */
function documentFacts(item: ItemRow): Record<string, unknown> {
  const data = (item.extracted_data ?? {}) as {
    documentKind?: unknown
    supplier?: { name?: unknown } | null
    buyer?: { name?: unknown; orgNumber?: unknown; vatNumber?: unknown } | null
    totals?: { total?: unknown } | null
    invoice?: { currency?: unknown } | null
    payment?: { method?: unknown } | null
    lineItems?: Array<{ description?: unknown }> | null
  }
  return {
    kind: data.documentKind ?? null,
    supplier: data.supplier?.name ?? null,
    buyer: data.buyer ? { name: data.buyer.name ?? null, org_number: data.buyer.orgNumber ?? null, vat_number: data.buyer.vatNumber ?? null } : null,
    lines: (data.lineItems ?? []).map((line) => line.description).filter((d): d is string => typeof d === 'string').slice(0, 8),
    total: data.totals?.total ?? null,
    currency: data.invoice?.currency ?? null,
    paid_with: data.payment?.method ?? null,
    mail_subject: item.email_subject,
    mail_from: item.email_from,
    mail_excerpt: (item.email_body_text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAIL_EXCERPT_CHARS) || null,
  }
}

/** The person the mailbox is connected by in the company, or null when no connection says. */
export async function mailboxOwner(supabase: SupabaseClient, companyId: string, mailbox: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('mail_connections')
    .select('connected_by, email_address')
    .eq('company_id', companyId)
    .ilike('email_address', mailbox)
    .limit(1)
  if (error) throw new Error(`mailbox owner read failed: ${error.message}`)
  const row = ((data ?? []) as Array<{ connected_by: string | null }>)[0]
  return row?.connected_by ?? null
}

export async function ownerName(supabase: SupabaseClient, userId: string): Promise<string | null> {
  const { data, error } = await supabase.from('profiles').select('full_name').eq('id', userId).maybeSingle()
  if (error) throw new Error(`owner name read failed: ${error.message}`)
  return ((data as { full_name?: string | null } | null)?.full_name ?? null) || null
}

/** The other open companies whose books the person may keep (owner, admin, member). */
export async function otherCompaniesOf(supabase: SupabaseClient, companyId: string, userId: string): Promise<CompanyRow[]> {
  const { data, error } = await supabase.from('company_members').select('company_id, role').eq('user_id', userId)
  if (error) throw new Error(`memberships read failed: ${error.message}`)
  const ids = ((data ?? []) as Array<{ company_id: string; role: string | null }>)
    .filter((m) => m.company_id !== companyId && isBookkeepingWriterRole(m.role))
    .map((m) => m.company_id)
  if (ids.length === 0) return []
  const companies = await supabase.from('companies').select('id, name, org_number, entity_type, archived_at').in('id', ids)
  if (companies.error) throw new Error(`companies read failed: ${companies.error.message}`)
  return ((companies.data ?? []) as Array<CompanyRow & { archived_at: string | null }>).filter((c) => !c.archived_at)
}

export async function companyRow(supabase: SupabaseClient, companyId: string): Promise<CompanyRow | null> {
  const { data, error } = await supabase.from('companies').select('id, name, org_number, entity_type').eq('id', companyId).maybeSingle()
  if (error) throw new Error(`company read failed: ${error.message}`)
  return (data as CompanyRow | null) ?? null
}

/** The model's answer for the document, or 'unsure' when it could not be asked or its answer could not be read. */
async function askWhose(
  companyId: string,
  input: Record<string, unknown>,
  keys: string[],
  log: Pick<Logger, 'warn'>,
): Promise<{ answer: string; reason: string | null }> {
  try {
    const { value } = await getAiService().generateStructured({
      tier: 'extraction',
      meter: { feature: METER_FEATURE, companyId },
      system: SYSTEM,
      prompt: JSON.stringify(input, null, 1),
      maxTokens: 200,
      schema: { name: 'whose_document', description: 'Return the answer in this exact shape.', jsonSchema: answerTool(keys), strict: true },
    })
    const parsed = AnswerSchema.parse(value)
    const known = [...keys, 'someone_else', 'not_real']
    return known.includes(parsed.answer) ? parsed : { answer: 'unsure', reason: parsed.reason }
  } catch (err) {
    log.warn('company check: no answer', { companyId, reason: err instanceof Error ? err.message : String(err) })
    return { answer: 'unsure', reason: null }
  }
}

/**
 * Where `inboxItemId` belongs when it is not the receiving company's: another
 * of the mailbox owner's companies, or nobody's here. Null when it stays.
 * `numberOnly` answers only what the buyer's organisation number decides and
 * asks no model. Never throws.
 */
export async function placeMailboxDocument(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  log: Pick<Logger, 'warn'> = defaultLog,
  options: { numberOnly?: boolean } = {},
): Promise<MailboxPlace | null> {
  try {
    const { data, error } = await supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('id', inboxItemId).eq('company_id', companyId).maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) return null
    const item = withDocumentHold(data as unknown as ItemRow & DocumentHoldRow) as ItemRow
    const mailbox = typeof item.channel_context?.mail_mailbox === 'string' ? item.channel_context.mail_mailbox : null
    if (!mailbox || item.channel_context?.filed_from_company_id || !item.document_id || !item.extracted_data) return null
    if (placedByAPerson(item) || item.routed_to_arkiv_at || itemStage(item) !== 'needs_action') return null
    if (isOwnIssuedInvoice(item.extracted_data) || !readsAsPurchase(item.extracted_data)) return null

    const owner = await mailboxOwner(supabase, companyId, mailbox)
    if (!owner) return null
    const [receiving, others, name] = await Promise.all([
      companyRow(supabase, companyId),
      otherCompaniesOf(supabase, companyId, owner),
      ownerName(supabase, owner),
    ])
    if (!receiving) return null

    const buyer = item.extracted_data.buyer as Buyer
    // A number is the law's own answer: the buyer it names is the company.
    const byNumber = companyNamedByNumber(buyer, [receiving, ...others])
    if (byNumber) return byNumber.id === companyId ? null : { kind: 'other_company', companyId: byNumber.id, ownerUserId: owner, basis: 'number', reason: null }
    if (options.numberOnly) return null
    if (addressedToCompany(buyer, { name: receiving.name, orgNumber: receiving.org_number }) || namesThePerson(buyer, name)) return null
    if (item.matched_supplier_id) return null

    const card = readCardOf(item.extracted_data)
    // The owner's companies past the cap are never guessed among: only the receiving company is shown then.
    const shown = others.length > MAX_COMPANIES_ASKED ? [receiving] : [receiving, ...others]
    const [cardsKnown, suppliers] = await Promise.all([
      Promise.all(shown.map((company) => (card ? readKnownCards(supabase, company.id, [card]).then((known) => known.has(card)) : Promise.resolve(null)))),
      Promise.all(shown.map((company) => bookedSuppliers(supabase, company.id))),
    ])
    // Paid with the company's own card, or from a supplier it books: it is the company's.
    if (cardsKnown[0] === true) return null
    const supplierKey = normaliseSupplierName((item.extracted_data.supplier as { name?: string | null } | null | undefined)?.name)
    if (supplierKey && suppliers[0].some((booked) => normaliseSupplierName(booked) === supplierKey)) return null

    const keys = shown.map((_, i) => (i === 0 ? 'receiving' : `company_${i}`))
    const answer = await askWhose(
      companyId,
      {
        mailbox_owner: name,
        companies: shown.map((company, i) => ({
          key: keys[i],
          name: company.name,
          legal_form: company.entity_type,
          org_number: company.org_number,
          knows_the_card_that_paid: cardsKnown[i],
          books_suppliers: suppliers[i].slice(0, SUPPLIERS_SHOWN),
        })),
        document: documentFacts(item),
      },
      keys,
      log,
    )
    if (answer.answer === 'someone_else' || answer.answer === 'not_real') {
      return { kind: 'not_the_companys', why: answer.answer, reason: answer.reason }
    }
    const chosen = keys.indexOf(answer.answer)
    if (chosen <= 0) return null
    return { kind: 'other_company', companyId: shown[chosen].id, ownerUserId: owner, basis: 'model', reason: answer.reason }
  } catch (err) {
    log.warn('company check failed', { inboxItemId, reason: err instanceof Error ? err.message : String(err) })
    return null
  }
}
