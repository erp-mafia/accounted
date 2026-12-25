/**
 * Which of the owner's companies a document read out of a connected mailbox
 * belongs to, when the owner keeps more than one.
 *
 * A mailbox is connected in one company, and the reader files everything it
 * finds there. A person with a holding company and an operating company, or
 * with two businesses, often has one mailbox for both: connected in one, it
 * fills that company's Inkorg with the other's invoices, to be booked in the
 * wrong books or removed by hand, and the company they belong to never gets
 * them.
 *
 * So once an item from a mailbox is read, and the mailbox's owner may keep the
 * books of other companies too (owner, admin or member):
 *   1. the buyer's organisationsnummer or Swedish VAT number names one of
 *      those other companies: it is that company's, no model asked;
 *   2. it is addressed to the receiving company, or paid with a card the
 *      receiving company knows: it stays, no model asked;
 *   3. otherwise the model is shown the companies (name, legal form, number,
 *      the suppliers each books, whether each knows the card that paid) and
 *      the fields read off the document, and names the company whose
 *      underlag it is, or says it is not sure. Only another company, named
 *      plainly, moves it; the receiving company, "unsure" and any failure
 *      leave it where it is, asking as before.
 *
 * A simple question to the model rather than more rules: the evidence a
 * person weighs (whose card paid, which company buys this, what the line
 * says) does not fit a rule that does not break.
 *
 * Decides only: the inbox files the document in the other company and takes
 * it out of this one (invoice-inbox/lib/file-in-other-company.ts). Never an
 * item filed here from another company already (channel_context
 * filed_from_company_id), so nothing moves back and forth. The model sees the
 * reading's fields and company names, never the file.
 */
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getAiService } from '@/lib/ai'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { readCardOf, readKnownCards } from '@/lib/documents/bank-match/known-cards'
import { isOwnIssuedInvoice } from '@/lib/documents/inbox-kind'
import { INBOX_ITEM_DOCUMENT_HOLD, itemStage, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { placedByAPerson, type SortedItemFields } from '@/lib/intake/sorted-place'
import { addressedToCompany, companyNamedByNumber, type NumberedCompany } from '@/lib/inkorg/private-purchase'
import { createLogger, type Logger } from '@/lib/logger'
import { bookedSuppliers } from './inbox-private'

const defaultLog = createLogger('inbox.whose')

/** The feature the model call is metered under (ai_usage_events). */
const METER_FEATURE = 'mailbox_company_check'

/**
 * The most companies the model is shown. An owner with more keeps other
 * people's books (a byrå): only a number moves a document then, never a guess
 * among clients.
 */
export const MAX_COMPANIES_ASKED = 6

/** How many booked suppliers each company is shown with, most booked first. */
const SUPPLIERS_SHOWN = 15

const ITEM_COLUMNS = `id, user_id, status, document_id, email_subject, email_from, channel_context, extracted_data, routed_to_arkiv_at, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id, sort_reason, handled_at, ${INBOX_ITEM_DOCUMENT_HOLD}`

interface ItemRow extends SortedItemFields {
  id: string
  user_id: string | null
  status: string | null
  document_id: string | null
  email_subject: string | null
  email_from: string | null
  channel_context: { mail_mailbox?: unknown; filed_from_company_id?: unknown } | null
  extracted_data: Record<string, unknown> | null
  routed_to_arkiv_at: string | null
  matched_transaction_id: string | null
  created_supplier_invoice_id: string | null
  created_journal_entry_id: string | null
  document_journal_entry_id: string | null
}

interface CompanyRow extends NumberedCompany {
  entity_type: string | null
}

/** The other company a document belongs to, and on what the decision rests. */
export interface OtherCompany {
  companyId: string
  /** The person the mailbox is connected by, who keeps that company's books too: the new item is filed as theirs. */
  ownerUserId: string
  basis: 'number' | 'model'
  /** The model's reason, at most twelve words; null for a number. */
  reason: string | null
}

const AnswerSchema = z.object({
  company: z.string().min(1).max(20),
  reason: z.string().max(200).nullable().default(null),
})

const SYSTEM = `You decide which company a document found in a person's mailbox belongs to.

The person keeps the books of several companies. The mailbox was connected in one of them, "receiving". You get each company's name, legal form, organisation number, the suppliers it has booked, and whether it knows the card that paid, and the fields read off one document.

Answer with the key of the company whose underlag it is. What decides it, strongest first:
- the buyer the document names, by number or by name;
- the card that paid, when one company knows it and the others do not;
- a supplier only one of the companies books;
- what was bought, and which company's business it fits.

Answer "unsure" when nothing points to one company more than to the others, when it reads as the person's own private purchase, or when the document is not a purchase. When in doubt, "unsure": the person decides then.

The reason is at most twelve words.`

/** The answer's shape, its company key restricted to the companies shown and "unsure". */
function answerTool(keys: string[]) {
  return {
    type: 'object',
    properties: {
      company: { type: 'string', enum: [...keys, 'unsure'] },
      reason: { type: ['string', 'null'], description: 'At most twelve words: what decides it.' },
    },
    required: ['company', 'reason'],
    additionalProperties: false,
  }
}

/** What the reading says, as the model is shown it: fields, never the file. */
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
  }
}

/** The person the mailbox is connected by in the company, or null when no connection says. */
async function mailboxOwner(supabase: SupabaseClient, companyId: string, mailbox: string): Promise<string | null> {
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

/** The other open companies whose books the person may keep (owner, admin, member). */
async function otherCompaniesOf(supabase: SupabaseClient, companyId: string, userId: string): Promise<CompanyRow[]> {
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

async function companyRow(supabase: SupabaseClient, companyId: string): Promise<CompanyRow | null> {
  const { data, error } = await supabase.from('companies').select('id, name, org_number, entity_type').eq('id', companyId).maybeSingle()
  if (error) throw new Error(`company read failed: ${error.message}`)
  return (data as CompanyRow | null) ?? null
}

/** The model's company key for the document, or 'unsure' when it could not be asked or its answer could not be read. */
async function askWhose(
  companyId: string,
  input: { companies: Array<Record<string, unknown>>; document: Record<string, unknown> },
  keys: string[],
  log: Pick<Logger, 'warn'>,
): Promise<{ company: string; reason: string | null }> {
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
    return keys.includes(parsed.company) ? parsed : { company: 'unsure', reason: parsed.reason }
  } catch (err) {
    log.warn('company check: no answer', { companyId, reason: err instanceof Error ? err.message : String(err) })
    return { company: 'unsure', reason: null }
  }
}

/**
 * The other company `inboxItemId` belongs to, when it came out of a connected
 * mailbox whose owner keeps that company's books too and the number on it, or
 * the model, names that company. Null when it stays. Never throws.
 */
export async function whoseMailboxDocument(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  log: Pick<Logger, 'warn'> = defaultLog,
): Promise<OtherCompany | null> {
  try {
    const { data, error } = await supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('id', inboxItemId).eq('company_id', companyId).maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) return null
    const item = withDocumentHold(data as unknown as ItemRow & DocumentHoldRow) as ItemRow
    const mailbox = typeof item.channel_context?.mail_mailbox === 'string' ? item.channel_context.mail_mailbox : null
    if (!mailbox || item.channel_context?.filed_from_company_id || !item.document_id || !item.extracted_data) return null
    if (placedByAPerson(item) || item.routed_to_arkiv_at || itemStage(item) !== 'needs_action' || isOwnIssuedInvoice(item.extracted_data)) return null

    const owner = await mailboxOwner(supabase, companyId, mailbox)
    if (!owner) return null
    const others = await otherCompaniesOf(supabase, companyId, owner)
    if (others.length === 0) return null

    const buyer = item.extracted_data.buyer as { name?: string | null; orgNumber?: string | null; vatNumber?: string | null } | null | undefined
    const receiving = await companyRow(supabase, companyId)
    if (!receiving) return null
    // A number is the law's own answer: the buyer it names is the company.
    const byNumber = companyNamedByNumber(buyer, [receiving, ...others])
    if (byNumber) return byNumber.id === companyId ? null : { companyId: byNumber.id, ownerUserId: owner, basis: 'number', reason: null }
    if (addressedToCompany(buyer, { name: receiving.name, orgNumber: receiving.org_number })) return null
    if (others.length > MAX_COMPANIES_ASKED) return null

    const card = readCardOf(item.extracted_data)
    const all = [receiving, ...others]
    const [cardsKnown, suppliers] = await Promise.all([
      Promise.all(all.map((company) => (card ? readKnownCards(supabase, company.id, [card]).then((known) => known.has(card)) : Promise.resolve(null)))),
      Promise.all(all.map((company) => bookedSuppliers(supabase, company.id))),
    ])
    // Paid with the receiving company's own card: it is the receiving company's.
    if (cardsKnown[0] === true) return null

    const keys = all.map((_, i) => (i === 0 ? 'receiving' : `company_${i}`))
    const answer = await askWhose(
      companyId,
      {
        companies: all.map((company, i) => ({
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
    const chosen = keys.indexOf(answer.company)
    if (chosen <= 0) return null
    return { companyId: all[chosen].id, ownerUserId: owner, basis: 'model', reason: answer.reason }
  } catch (err) {
    log.warn('company check failed', { inboxItemId, reason: err instanceof Error ? err.message : String(err) })
    return null
  }
}
