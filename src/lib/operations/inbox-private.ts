/**
 * A private purchase read out of a person's own mailbox leaves the Inkorg
 * instead of asking the company who paid for it.
 *
 * A company may connect the owner's personal mailbox (lib/inkorg/
 * private-purchase.ts isPersonalMailbox): its receipts come in beside the
 * owner's commute and gym. Once an item from such a mailbox is read:
 *   1. evidence that it is the company's keeps it (addressed to the company,
 *      paid with the company's card, a supplier the company books);
 *   2. without any, the model is asked whether what was bought is plainly
 *      private, plainly the business, or either. Only "private" takes it out,
 *      as the Inkorg's own "Ta bort från Inkorgen" done by the system: the
 *      document stays in the archive and the item comes back from Senast
 *      borttagna. "Business", "either" and any failure leave it, asking as
 *      before.
 *
 * Runs where the inflow sorter runs (sortInboxItem, behind the inflow_sorter
 * switch), once the reading has landed. Never for a mailbox at the company's
 * own domain, the intake address or an upload. The model sees the reading's
 * fields and the names of suppliers the company has booked, never the file.
 */
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getAiService } from '@/lib/ai'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { readCardOf, readKnownCards } from '@/lib/documents/bank-match/known-cards'
import { deleteInboxItem } from '@/lib/documents/inbox-item-actions'
import { isOwnIssuedInvoice } from '@/lib/documents/inbox-kind'
import { fetchOwnCompanyIdentity } from '@/lib/documents/inbox-extraction/extract-invoice-fields'
import { INBOX_ITEM_DOCUMENT_HOLD, itemStage, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { companyEvidenceOf, isPersonalMailbox, type CompanyEvidence } from '@/lib/inkorg/private-purchase'
import { normaliseSupplierName } from '@/lib/documents/same-invoice-reading'
import { createLogger, type Logger } from '@/lib/logger'

const defaultLog = createLogger('inbox.private')

/** Who takes a private purchase out, as Senast borttagna names it. */
export const INBOX_PRIVATE_ACTOR_LABEL = 'private-mailbox-check'

/** The feature the model call is metered under (ai_usage_events). */
const METER_FEATURE = 'mailbox_private_check'

/** How many of the company's booked suppliers the model is shown, most booked first. */
const SUPPLIERS_SHOWN = 40
/** How many booked items are read to name them. */
const BOOKED_READ = 400

const ITEM_COLUMNS = `id, user_id, status, document_id, kind_hint, email_subject, email_from, channel_context, extracted_data, matched_supplier_id, routed_to_arkiv_at, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id, ${INBOX_ITEM_DOCUMENT_HOLD}`

interface ItemRow {
  id: string
  user_id: string | null
  status: string | null
  document_id: string | null
  kind_hint: string | null
  email_subject: string | null
  email_from: string | null
  channel_context: { mail_mailbox?: unknown } | null
  extracted_data: Record<string, unknown> | null
  matched_supplier_id: string | null
  routed_to_arkiv_at: string | null
  matched_transaction_id: string | null
  created_supplier_invoice_id: string | null
  created_journal_entry_id: string | null
  document_journal_entry_id: string | null
}

export type PrivateVerdict = 'business' | 'private' | 'unsure'

const VerdictSchema = z.object({
  verdict: z.preprocess((v) => (typeof v === 'string' ? v.toLowerCase() : v), z.enum(['business', 'private', 'unsure'])),
  reason: z.string().max(200).nullable().default(null),
})

const VERDICT_TOOL = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['business', 'private', 'unsure'] },
    reason: { type: ['string', 'null'], description: 'At most twelve words: what was bought and why that decides it.' },
  },
  required: ['verdict', 'reason'],
  additionalProperties: false,
}

const SYSTEM = `You decide whether a purchase found in a person's own private mailbox belongs in a company's books.

The mailbox is the company owner's personal one, so it holds the owner's private purchases beside the company's. You get the company's name and legal form, the suppliers it has booked before, and the fields read off one document.

Answer:
- "business" when it is plausibly a cost of the company's business: software, services, equipment, work travel, things like what the company already buys.
- "private" only when it is plainly personal consumption with no business reading: a local commuting ticket or travel card, a gym or sports membership, groceries, clothing, entertainment, a personal subscription, a purchase of nothing (0).
- "unsure" when it could be either. When in doubt, "unsure": the company's own people decide then.

Never "private" for travel away from home: a flight, a hotel, an airport train or taxi, a long-distance train or a rental car is work travel as often as not, so "business" or "unsure".

Judge what was bought, never the amount alone. The reason is at most twelve words.`

/** The suppliers the company has booked, most booked first, as the model is shown them. */
export async function bookedSuppliers(supabase: SupabaseClient, companyId: string, limit: number = SUPPLIERS_SHOWN): Promise<string[]> {
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select('extracted_data->supplier->>name, created_journal_entry_id, created_supplier_invoice_id, matched_transaction_id')
    .eq('company_id', companyId)
    .or('created_journal_entry_id.not.is.null,created_supplier_invoice_id.not.is.null,matched_transaction_id.not.is.null')
    .order('created_at', { ascending: false })
    .limit(BOOKED_READ)
  if (error) throw new Error(`booked suppliers read failed: ${error.message}`)
  const counts = new Map<string, { name: string; n: number }>()
  for (const row of (data ?? []) as Array<{ name?: string | null }>) {
    const key = normaliseSupplierName(row.name)
    if (!key || !row.name) continue
    const seen = counts.get(key)
    counts.set(key, { name: seen?.name ?? row.name.trim(), n: (seen?.n ?? 0) + 1 })
  }
  return [...counts.values()].sort((a, b) => b.n - a.n).slice(0, limit).map((s) => s.name)
}

/** Whether an item from the same supplier is booked or registered already: read for that one name, so a supplier booked once counts as much as one booked every month. */
export async function supplierBooked(supabase: SupabaseClient, companyId: string, supplierName: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('invoice_inbox_items')
    .select('id')
    .eq('company_id', companyId)
    .eq('extracted_data->supplier->>name', supplierName)
    .or('created_journal_entry_id.not.is.null,created_supplier_invoice_id.not.is.null,matched_transaction_id.not.is.null')
    .limit(1)
  if (error) throw new Error(`supplier booked read failed: ${error.message}`)
  return ((data ?? []) as unknown[]).length > 0
}

/** What the reading says, as the model is shown it: fields, never the file. */
function documentFacts(item: ItemRow): Record<string, unknown> {
  const data = (item.extracted_data ?? {}) as {
    documentKind?: unknown
    merchantCategory?: unknown
    supplier?: { name?: unknown } | null
    buyer?: { name?: unknown } | null
    totals?: { total?: unknown } | null
    invoice?: { currency?: unknown } | null
    payment?: { method?: unknown } | null
    lineItems?: Array<{ description?: unknown }> | null
  }
  return {
    kind: data.documentKind ?? null,
    supplier: data.supplier?.name ?? null,
    merchant_category: data.merchantCategory ?? null,
    lines: (data.lineItems ?? []).map((line) => line.description).filter((d): d is string => typeof d === 'string').slice(0, 8),
    total: data.totals?.total ?? null,
    currency: data.invoice?.currency ?? null,
    paid_with: data.payment?.method ?? null,
    buyer: data.buyer?.name ?? null,
    mail_subject: item.email_subject,
    mail_from: item.email_from,
  }
}

/** The model's answer on one document; 'unsure' when it could not be asked or its answer could not be read. */
export async function askPrivateVerdict(
  companyId: string,
  input: { company: { name: string | null; legalForm: string | null }; suppliers: string[]; document: Record<string, unknown> },
  log: Pick<Logger, 'warn'> = defaultLog,
): Promise<{ verdict: PrivateVerdict; reason: string | null }> {
  try {
    const { value } = await getAiService().generateStructured({
      tier: 'extraction',
      meter: { feature: METER_FEATURE, companyId },
      system: SYSTEM,
      prompt: JSON.stringify(input, null, 1),
      maxTokens: 200,
      schema: { name: 'business_or_private', description: 'Return the verdict in this exact shape.', jsonSchema: VERDICT_TOOL, strict: true },
    })
    const parsed = VerdictSchema.parse(value)
    return { verdict: parsed.verdict, reason: parsed.reason }
  } catch (err) {
    log.warn('private check: no verdict', { companyId, reason: err instanceof Error ? err.message : String(err) })
    return { verdict: 'unsure', reason: null }
  }
}

export interface PrivateTakenOut {
  reason: string | null
}

/**
 * Take `inboxItemId` out of the Inkorg when it came out of a person's own
 * mailbox, nothing says it is the company's, and the model reads it as plainly
 * private. Null when it stays. Never throws.
 */
export async function takeOutPrivatePurchase(
  supabase: SupabaseClient,
  companyId: string,
  inboxItemId: string,
  log: Pick<Logger, 'warn'> = defaultLog,
): Promise<PrivateTakenOut | null> {
  try {
    const { data, error } = await supabase.from('invoice_inbox_items').select(ITEM_COLUMNS).eq('id', inboxItemId).eq('company_id', companyId).maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) return null
    const item = withDocumentHold(data as unknown as ItemRow & DocumentHoldRow) as ItemRow
    const mailbox = typeof item.channel_context?.mail_mailbox === 'string' ? item.channel_context.mail_mailbox : null
    if (!isPersonalMailbox(mailbox) || !item.user_id || !item.extracted_data) return null
    if (item.routed_to_arkiv_at || itemStage(item) !== 'needs_action' || isOwnIssuedInvoice(item.extracted_data)) return null

    const evidence = await evidenceOf(supabase, companyId, item)
    if (evidence) return null

    const [identity, suppliers, company] = await Promise.all([
      fetchOwnCompanyIdentity(supabase, companyId),
      bookedSuppliers(supabase, companyId),
      supabase.from('companies').select('entity_type').eq('id', companyId).maybeSingle(),
    ])
    // The legal form only colours the judgement: a failed read asks without it rather than not at all.
    if (company.error) log.warn('private check: legal form not read', { inboxItemId, reason: company.error.message })
    const { verdict, reason } = await askPrivateVerdict(
      companyId,
      {
        company: { name: identity.name, legalForm: company.error ? null : ((company.data as { entity_type?: string | null } | null)?.entity_type ?? null) },
        suppliers,
        document: documentFacts(item),
      },
      log,
    )
    if (verdict !== 'private') return null

    const ctx = { supabase, companyId, userId: item.user_id, log: defaultLog }
    const because = { id: 'private_purchase' as const, result: 'pass' as const, detail: null }
    const outcome = await runWithActor({ type: 'system', label: INBOX_PRIVATE_ACTOR_LABEL }, () => deleteInboxItem(ctx, inboxItemId, { because }))
    if (!outcome.ok) {
      log.warn('private purchase not taken out', { inboxItemId, code: outcome.code })
      return null
    }
    defaultLog.info('private purchase taken out', { inboxItemId })
    return { reason }
  } catch (err) {
    log.warn('private check failed', { inboxItemId, reason: err instanceof Error ? err.message : String(err) })
    return null
  }
}

/** The first evidence that the item is the company's, looked up in the order it costs. */
async function evidenceOf(supabase: SupabaseClient, companyId: string, item: ItemRow): Promise<CompanyEvidence | null> {
  if (item.matched_supplier_id) return 'supplier'
  const identity = await fetchOwnCompanyIdentity(supabase, companyId)
  const card = readCardOf(item.extracted_data)
  const cardKnown = card ? (await readKnownCards(supabase, companyId, [card])).has(card) : false
  const quick = companyEvidenceOf(item.extracted_data, { identity, cardKnown, supplierKnown: false })
  if (quick) return quick
  const supplier = (item.extracted_data?.supplier as { name?: unknown } | null | undefined)?.name
  if (typeof supplier === 'string' && supplier.trim() && (await supplierBooked(supabase, companyId, supplier))) return 'supplier'
  return null
}
