// AI-driven invoice/receipt field extraction.
//
// Sends the uploaded document to the configured AI backend through the
// job-shaped service in lib/ai (Claude on Bedrock or the direct API on
// hosted; any OpenAI-compatible endpoint, e.g. a Swedish inference provider,
// on a sovereign self-host) and asks for a structured InvoiceExtractionResult
// JSON. Vision models read PDFs, images and scans, which the previous regex
// extractor couldn't: that's why English receipts (Anthropic, AWS, Stripe, …)
// and image-only PDFs came back empty.
//
// The AI output is validated against a Zod schema; anything that doesn't
// parse falls back to an empty result so the inbox row still lands and
// the user can fill the fields in manually.

import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { InvoiceExtractionResult } from '@/types'
import { getAiService, readAiConfig, extractJsonObject } from '@/lib/ai'
import { isLegalPersonOrgNumber, isValidOrgNumber, orgNumberKey, sameOrgNumber } from '@/lib/invariants/org-number'
import { statedReference } from '@/lib/invariants/reference-number'
import { personFieldPaths } from '@/lib/documents/person-corrections'
import { ownSalesReading } from '@/lib/documents/inbox-kind'
import { addressedToCompany, buyerNamedAsAnotherCompany } from '@/lib/inkorg/private-purchase'
import { isMalformedEuVatNumber } from '@/lib/invariants/vat-number'
import { deriveSwedishVatNumber } from '@/lib/vat/vat-number'
import type { AiDocumentInput, AiImageMediaType, ExtractionSkipReason } from '@/lib/ai'
import { createLogger } from '@/lib/logger'
import { fitImageForModel, HEIC_MIME_TYPES } from '@/lib/documents/read/image'
import { DUE_DATE_RULE } from '@/lib/documents/due-date-labels'
import { replaceBlocks, replaceUpToLastCloser } from '@/lib/documents/html-markup'
import { classifyExtractionError, isInputRefusal, type ExtractionFailure } from './extraction-failure'
import {
  AMBIGUOUS_DATE_RULE,
  emailContextInstruction,
  settleDatesByEmail,
  type ExtractionEmailContext,
} from './email-date-context'
import { withoutAmountlessLines } from './lines-without-amount'
import { OWN_SHARE_RULE, keepOwnShareAsTotal, ownCompanyInstruction } from './own-share'
import { SERVICE_PERIOD_RULE, settleServicePeriodYears } from './service-period-years'

// Re-exported for callers and tests that import it from here.
export { extractJsonObject }

const log = createLogger('invoice-inbox-extract')

// Output cap: AI_EXTRACTION_MAX_TOKENS (legacy BEDROCK_MAX_TOKENS) or 8192,
// enough headroom for invoices with 20+ line items. The model id per tier is
// resolved by lib/ai/config.ts (AI_EXTRACTION_MODEL, legacy BEDROCK_MODEL_ID,
// AI_MODEL, then the Claude default on the Anthropic family).

// Media types the extraction accepts. HEIC/HEIF are not on the list: they are
// transcoded to JPEG first (fitImageForExtraction), and one that cannot be
// decoded is skipped, so the inbox row still lands and the user can edit
// fields manually or replace the file. text/html (mail-body invoices from the
// inbound pipeline) is not sent as a document block: it is converted to plain
// text via htmlToText() first, which also makes it work on text-only models.
const SUPPORTED_MEDIA_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'text/html',
])

export interface ExtractionInput {
  buffer: Buffer
  mimeType: string
  fileName: string
  /**
   * The receiving company's own identity. When set, an extracted supplier
   * that turns out to BE this company (the model read the Kund/Kunduppgifter
   * block instead of the issuer) is stripped to all-null before the result is
   * returned, so the own company is never supplier-matched or offered for
   * creation. Optional: callers without company context lose only this guard.
   */
  ownCompany?: OwnCompanyIdentity
  /**
   * The email the document arrived with (Inkorg mail and partner deliveries).
   * Its received day and subject go to the model as context for numeric dates
   * that read both ways, and the read invoice and due dates are held to the
   * received day (email-date-context.ts, crm#1749). Absent on uploads.
   */
  emailContext?: ExtractionEmailContext | null
}

export interface OwnCompanyIdentity {
  orgNumber: string | null
  name: string | null
  /** The company itself, so the extraction call is metered to it (ai_usage_events). */
  companyId?: string | null
}

export type ExtractionSkipped = ExtractionSkipReason | 'unsupported_media'

export interface ExtractionOutput {
  data: InvoiceExtractionResult
  /** The raw JSON string returned by the model, or null on failure/skip. */
  rawText: string | null
  /** Provider-form id of the model that answered, when a call was made. */
  model?: string | null
  /** Set when no model call was made at all (and why). */
  skipped?: ExtractionSkipped | null
  /**
   * Set when a call was made and failed: `provider_unavailable` when the AI
   * provider could not take it (an outage, a throttle, a dropped connection,
   * the reading's deadline), `input_refused` when the provider refused this
   * file (isInputRefusal), `error` for anything else. Absent on success
   * and on a skip.
   */
  failure?: ExtractionFailure | null
}

// Classification fields are nullable AND .catch(null): a hallucinated enum
// value must degrade to "unknown", never fail the whole document parse. The
// amount/date fields keep strict parsing on purpose: a malformed amount
// SHOULD reject the output rather than store garbage.
const DocumentKind = z
  .enum(['receipt', 'supplier_invoice', 'credit_note', 'government_letter', 'other'])
  .nullable()
  .catch(null)
const PaymentMethod = z
  .enum(['card', 'swish', 'cash', 'invoice', 'other'])
  .nullable()
  .catch(null)
const MerchantCategory = z
  .enum(['restaurant', 'cafe', 'taxi', 'parking', 'fuel', 'grocery', 'hotel', 'other'])
  .nullable()
  .catch(null)
const Legibility = z.enum(['good', 'partial', 'unreadable']).nullable().catch(null)

// The buyer's order number and an article number as printed. What only says
// that there is none ("-", "N/A", 0) is null (statedReference).
const StatedNumber = z.string().nullable().transform(statedReference)

export const ExtractionSchema = z.object({
  // All optional: raw model outputs cached before these fields existed must
  // still validate (same convention as servicePeriodStart/End below). These
  // route UI emphasis and clarifying questions only; they never book anything.
  documentKind: DocumentKind.optional(),
  merchantCategory: MerchantCategory.optional(),
  legibility: Legibility.optional(),
  purchaseTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .nullable()
    .catch(null)
    .optional(),
  payment: z
    .object({
      method: PaymentMethod,
      // Length + digits-only, deliberately not the shared four-digit
      // invariant from @/lib/invariants: this is the tail of a masked card
      // number, not a BAS account and not a fiscal year.
      cardLast4: z.string().length(4).regex(/^\d+$/).nullable().catch(null),
    })
    .nullable()
    .catch(null)
    .optional(),
  supplier: z.object({
    name: z.string().nullable(),
    orgNumber: z.string().nullable(),
    vatNumber: z.string().nullable(),
    address: z.string().nullable(),
    bankgiro: z.string().nullable(),
    plusgiro: z.string().nullable(),
    // Older extractions predate these: optional, so a stored document still parses.
    iban: z.string().nullable().optional(),
    bic: z.string().nullable().optional(),
  }),
  // The party the document is addressed to. Optional: readings stored before it existed still parse.
  buyer: z
    .object({
      name: z.string().nullable().catch(null),
      orgNumber: z.string().nullable().catch(null),
      vatNumber: z.string().nullable().catch(null),
    })
    .nullable()
    .catch(null)
    .optional(),
  invoice: z.object({
    invoiceNumber: z.string().nullable(),
    invoiceDate: z.string().nullable(),
    dueDate: z.string().nullable(),
    paymentReference: z.string().nullable(),
    currency: z.string(),
    // Service/coverage window the invoice charges for (insurance period,
    // license term, "avtalsperiod"). Drives the periodisering prefill in the
    // supplier-invoice form. Optional so cached raw outputs from before this
    // field still validate. A boundary printed without its year arrives as
    // --MM-DD or --MM and gets its year right after the parse
    // (service-period-years.ts), so a stored reading holds full dates or null.
    servicePeriodStart: z.string().nullable().optional(),
    servicePeriodEnd: z.string().nullable().optional(),
    // On a credit note: the number of the invoice it credits, which is how
    // the inbox finds the invoice to credit (issue #2980). A reference, not
    // an amount: .catch(null) so a malformed value never fails the parse.
    creditedInvoiceNumber: z.string().nullable().catch(null).optional(),
    // The buyer's own purchase order number (BT-13), the same way.
    purchaseOrderNumber: StatedNumber.catch(null).optional(),
  }),
  lineItems: z.array(
    z.object({
      description: z.string(),
      quantity: z.number(),
      unitPrice: z.number().nullable(),
      lineTotal: z.number(),
      // Sane range for any real-world VAT rate. We allow non-Swedish rates
      // (UK 20, DE 19, NO 25, ...) since Accounted stores foreign invoices
      // for reference; the strict Swedish allowlist applies later when the
      // user converts to a supplier invoice.
      vatRate: z.number().min(0).max(100).nullable(),
      // The seller's article number (BT-155): an identifier, never an amount,
      // so a malformed one never fails the parse. Optional like the above.
      articleNumber: StatedNumber.catch(null).optional(),
      // accountSuggestion is forcibly null at parse time: we never
      // delegate BAS account assignment to an unvalidated AI output.
      // .transform coerces a hallucinated string to null without
      // failing the whole document parse, and eliminates the
      // post-validation null-forcing pattern that left a brief window
      // where a non-null value could appear in the parsed object.
      accountSuggestion: z.union([z.string(), z.null()]).transform(() => null as null),
    })
  ),
  totals: z.object({
    subtotal: z.number().nullable(),
    vatAmount: z.number().nullable(),
    total: z.number().nullable(),
    // Öresavrundning line on Swedish receipts (can be negative). Optional so
    // cached raw outputs from before the field still validate.
    roundingAmount: z.number().nullable().catch(null).optional(),
    // BT-113: settled before this payment (an applied balance, a credit, a
    // deposit), deducted from total to reach the amount due (crm#1518). The
    // reading derives the amount due from it; total stays what is booked.
    // Optional so cached raw outputs from before the field still validate.
    prepaidAmount: z.number().nullable().catch(null).optional(),
    // On a document with a row per party (a capital call, a cost split): the
    // sum for all of them, kept apart from total, which is this company's own
    // row (crm#1831, own-share.ts). Information only, never booked or matched.
    // Optional so cached raw outputs from before the field still validate.
    documentTotal: z.number().nullable().catch(null).optional(),
  }),
  vatBreakdown: z.array(
    z.object({
      rate: z.number().min(0).max(100),
      base: z.number(),
      amount: z.number(),
    })
  ),
  // Amounts visible on non-invoice documents (bankintyg, avtal, contracts)
  // that carry no invoice-style total. Matching hint only; never booked.
  // .catch([]) so a hallucinated shape degrades to "no amounts" instead of
  // failing the whole document parse; optional so cached raw outputs from
  // before the field existed still validate.
  prominentAmounts: z
    .array(
      z.object({
        amount: z.number(),
        label: z.string().nullable(),
      })
    )
    .catch([])
    .optional(),
  // Set by promoteSingleProminentAmount (code, never the model): 'prominent'
  // means totals.total was copied from the document's single prominent amount
  // so the user gets one editable TOTALT field. Matching treats such a total
  // as fallback-grade (discounted, date-guarded, hunt-excluded); a user edit
  // of totals.total clears it. In the schema so re-validation paths
  // (PUT /extracted-data, MCP set) don't silently strip the provenance and
  // launder a printed figure into a full-weight invoice total.
  totalSource: z.enum(['prominent']).nullable().catch(null).optional(),
})

/**
 * Give non-invoice documents one editable amount field.
 *
 * A bankintyg or avtal has no "Att betala" total, so the extractor leaves
 * totals.total null; but when the document shows exactly one distinct amount
 * there is nothing ambiguous about which figure the user means, and leaving
 * TOTALT empty while the amount hides in a read-only row read as "extraction
 * failed" (and made a misread amount uncorrectable). Promote that single
 * amount into totals.total, stamped totalSource: 'prominent' so matching
 * keeps treating it as fallback-grade evidence and the fields-PATCH route can
 * clear the stamp when a human edits the value.
 *
 * Multi-amount documents are left alone: picking one silently would invent a
 * total the document does not have.
 */
export function promoteSingleProminentAmount(
  data: InvoiceExtractionResult
): InvoiceExtractionResult {
  if (data.documentKind !== 'other' && data.documentKind !== 'government_letter') return data
  if (data.totals.total != null) return data
  const distinct = [
    ...new Set(
      (data.prominentAmounts ?? [])
        .map((a) => a.amount)
        .filter((a) => Number.isFinite(a) && a !== 0)
    ),
  ]
  if (distinct.length !== 1) return data
  return {
    ...data,
    totals: { ...data.totals, total: distinct[0] },
    totalSource: 'prominent',
  }
}

/** Digits only; the comparable core of a VAT number. */
const digitsOf = (value: string | null | undefined): string => (value ?? '').replace(/\D/g, '')

/**
 * Canonical 10-digit form of a Swedish organisation number, or '' when the
 * input is not one: the same key the supplier matcher compares through
 * (lib/invariants/org-number.ts). Junk never matches anything.
 */
const toOrg10 = (value: string | null | undefined): string => orgNumberKey(value) ?? ''

/**
 * A VAT number the model read that is not one never reaches the reading
 * (crm#1411): a supplier's VAT-code label ("SESL000D" on a US seller's
 * invoice) came back as supplier.vatNumber, and its SE prefix made the seller
 * Swedish. An EU-prefixed value whose national part is not that state's
 * number is cleared; the seller's country then comes from the IBAN, the
 * organisationsnummer or the address (lib/vat/seller-country.ts).
 */
export function dropMalformedVatNumber(data: InvoiceExtractionResult): InvoiceExtractionResult {
  if (!isMalformedEuVatNumber(data.supplier.vatNumber)) return data
  return { ...data, supplier: { ...data.supplier, vatNumber: null } }
}

/**
 * Never present the receiving company as its own supplier.
 *
 * Documents like bank agreements and bankintyg print the CUSTOMER's company
 * in a prominent Kund/Kunduppgifter block while the issuer (the bank) sits in
 * a logo. The model sometimes extracts that block as the supplier, and the
 * inbox then offers to create the user's own company as a leverantör. The
 * prompt tells the model not to; this guard makes it deterministic: when the
 * extracted supplier's org number, VAT number (SE<orgnr>01), or exact name
 * equals the receiving company's own, the whole supplier block is nulled.
 * A false positive costs an empty LEVERANTÖR field the user fills in by
 * hand; wrong data is never written.
 *
 * An invoice or a credit note whose seller is the company itself is the
 * company's own sales document, issued from another invoicing system and sent
 * in (crm#1830): never a purchase. Emptying the seller alone left it a
 * "supplier invoice" with no supplier and a cost category proposed off its
 * lines. The reading says so instead: documentKind 'other' (not a purchase
 * to any reader) and sellerIsOwnCompany, which the inbox shows as the
 * company's own invoice (isOwnIssuedInvoice, lib/documents/inbox-kind.ts).
 * A person who names a seller or types the document takes it back.
 */
export function stripOwnCompanyAsSupplier(
  data: InvoiceExtractionResult,
  own: OwnCompanyIdentity | undefined
): InvoiceExtractionResult {
  if (!own) return data
  const ownOrg10 = toOrg10(own.orgNumber)
  const extractedOrg10 = toOrg10(data.supplier.orgNumber)
  const extractedVat = digitsOf(data.supplier.vatNumber)
  const orgHit = ownOrg10 !== '' && extractedOrg10 !== '' && extractedOrg10 === ownOrg10
  const vatHit = ownOrg10 !== '' && extractedVat === `${ownOrg10}01`
  // A name coincidence must not outvote a real, provably different org
  // number: a same-named foreign or unrelated entity stays a valid supplier.
  const orgProvenDifferent =
    ownOrg10 !== '' && extractedOrg10 !== '' && extractedOrg10 !== ownOrg10
  const ownName = own.name?.trim().toLowerCase() ?? ''
  const nameHit =
    !orgProvenDifferent &&
    ownName !== '' &&
    data.supplier.name?.trim().toLowerCase() === ownName
  if (!orgHit && !vatHit && !nameHit) return data
  if (data.documentKind === 'supplier_invoice' || data.documentKind === 'credit_note') return ownSalesReading(data)
  return {
    ...data,
    supplier: {
      name: null,
      orgNumber: null,
      vatNumber: null,
      address: null,
      bankgiro: null,
      plusgiro: null,
      iban: null,
      bic: null,
    },
  }
}

/**
 * Whether the document is addressed to another company: the buyer it names
 * carries an organisationsnummer of a legal person, or a Swedish VAT number,
 * that is provably not the receiving company's. A mailbox connected to the
 * company also brings in what it receives for others (a personal mailbox's
 * private purchases, another of the owner's companies): the Inkorg asks about
 * those first (lib/inkorg/decision.ts, addressedElsewhere) instead of
 * offering to book them. A number decides; without one, only a name that is
 * plainly another company's does (buyerNamedAsAnotherCompany: a company form,
 * and no word, spacing or near-spelling in common with the company's name), as
 * a name differs from the company's in many honest ways (a trading name, "AB"
 * left out, a misread letter) and a person's name says nothing. The company's
 * own sales document names a customer as its buyer, so it is never marked: nor
 * is one whose seller is the company by a name the guard above does not take
 * for it ("AB" left out, no number printed). Set by the reader, never the model.
 */
export function markBuyerElsewhere(
  data: InvoiceExtractionResult,
  own: OwnCompanyIdentity | undefined
): InvoiceExtractionResult {
  if (!own?.orgNumber || data.sellerIsOwnCompany === true || !data.buyer) return data
  if (!data.supplier.orgNumber && !data.supplier.vatNumber && addressedToCompany(data.supplier, own)) return data
  const ownVat = deriveSwedishVatNumber(own.orgNumber)
  const buyerOrg = data.buyer.orgNumber
  const buyerVat = (data.buyer.vatNumber ?? '').replace(/[\s.-]/g, '').toUpperCase()
  const swedishVat = /^SE\d{12}$/.test(buyerVat) ? buyerVat : null
  // One of the buyer's numbers is the company's own: it is the company's, whatever else it says.
  if ((buyerOrg && sameOrgNumber(buyerOrg, own.orgNumber)) || (swedishVat && swedishVat === ownVat)) return data
  const otherOrg = !!buyerOrg && isValidOrgNumber(buyerOrg) && isLegalPersonOrgNumber(buyerOrg)
  if (otherOrg || (swedishVat && ownVat) || buyerNamedAsAnotherCompany(data.buyer, own)) return { ...data, buyerIsOtherCompany: true }
  return data
}

/**
 * Best-effort lookup of the company's own name and org number for the
 * ownCompany guard above. Never throws: on any failure the guard simply does
 * not fire, which is the pre-guard behavior.
 */
export async function fetchOwnCompanyIdentity(
  supabase: SupabaseClient,
  companyId: string
): Promise<OwnCompanyIdentity> {
  try {
    const { data, error } = await supabase
      .from('companies')
      .select('name, org_number')
      .eq('id', companyId)
      .maybeSingle()
    // maybeSingle() reports query/RLS failures in `error` without throwing;
    // route them through the catch so they are logged, not silently nulled.
    if (error) throw error
    return {
      orgNumber: (data?.org_number as string | null) ?? null,
      name: (data?.name as string | null) ?? null,
      companyId,
    }
  } catch (err) {
    // Fail open, but visibly: a persistent lookup failure (RLS misconfig,
    // DB outage) silently disables the guard, and only this log reveals it.
    log.warn('own_company_identity_lookup_failed', {
      company_id: companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return { orgNumber: null, name: null, companyId }
  }
}

/** The keys of an object schema that may be null: the ones that must be present, or the optional ones too. */
function nullableKeysOf(schema: { shape: Record<string, z.core.$ZodType> }, which: 'required' | 'all' = 'required'): string[] {
  return Object.entries(schema.shape)
    .filter(([, field]) => z.safeParse(field, null).success && (which === 'all' || !z.safeParse(field, undefined).success))
    .map(([key]) => key)
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * An object schema whose keys that may be null may also be left out: a
 * missing one reads as null. For an agent's own reading
 * (gnubok_set_inbox_extracted_data), which sends what the document shows: a
 * receipt without a bankgiro, or a line without a chosen account, says so by
 * leaving the key out, and refusing that cost the agent a call for a value
 * the document does not have. A key that may not be null (a line's
 * lineTotal, the invoice currency) stays required, and an optional key stays
 * left out, so the stored reading has the same shape as one that sent the
 * nulls.
 *
 * Only when every key the object carries is the schema's own: a misspelled
 * key (organizationNumber, vat_rate) is stripped by the schema, so filling
 * the real one with null would lose the value without a word. Such an
 * object is refused as before, naming the keys it lacks.
 */
function missingAsNull<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
  const known = new Set(Object.keys(schema.shape))
  const nullableKeys = nullableKeysOf(schema)
  return z.preprocess((value) => {
    if (!isPlainObject(value) || Object.keys(value).some((key) => !known.has(key))) return value
    const filled: Record<string, unknown> = { ...value }
    for (const key of nullableKeys) {
      if (filled[key] === undefined) filled[key] = null
    }
    return filled
  }, schema)
}

/**
 * The parts of a reading the agent's door may leave keys out of, beside the
 * lines. An order number sent as a number is refused by name, as an article
 * number is: the model's reading drops it, which here would be without a word.
 */
const AGENT_READING_PARTS = {
  supplier: ExtractionSchema.shape.supplier,
  invoice: ExtractionSchema.shape.invoice.extend({ purchaseOrderNumber: StatedNumber.optional() }),
  totals: ExtractionSchema.shape.totals,
} as const

// Agent-supplied extraction: accountSuggestion is preserved instead of forced
// to null. Agents (unlike AI extractors) can reliably assign a BAS expense
// account; the regex enforces the class-4-7 range required for cost accounts.
const AGENT_LINE_ITEM = z.object({
  description: z.string(),
  itemDescription: z.string().nullable().optional(),
  quantity: z.number(),
  unitPrice: z.number().nullable(),
  lineTotal: z.number(),
  vatRate: z.number().min(0).max(100).nullable(),
  articleNumber: StatedNumber.optional(),
  accountSuggestion: z.string().regex(/^[4-7]\d{3}$/).nullable(),
})

// A key that may be null may be left out (missingAsNull).
export const AgentExtractionSchema = ExtractionSchema.omit({ lineItems: true }).extend({
  supplier: missingAsNull(AGENT_READING_PARTS.supplier),
  invoice: missingAsNull(AGENT_READING_PARTS.invoice),
  totals: missingAsNull(AGENT_READING_PARTS.totals),
  lineItems: z.array(missingAsNull(AGENT_LINE_ITEM)),
})

/**
 * Whether a stored value says no more than null does, so that nothing is lost
 * with it: an empty text, and a rounding or a prepayment of zero. A VAT, a
 * rate or a price of zero says that there is none, which null does not.
 */
const ZERO_IS_NONE = new Set(['totals.roundingAmount', 'totals.prepaidAmount'])
function saysNothing(path: string, value: unknown): boolean {
  return value === null || value === undefined || value === '' || (value === 0 && ZERO_IS_NONE.has(path))
}

/**
 * The keys an agent's reading leaves out while the item's stored reading has
 * a value for them, as paths (`supplier.bankgiro`, `lineItems.0.unitPrice`).
 * The agent's reading replaces the stored one whole, so such a key would be
 * lost, and with it what an earlier reading found (a bankgiro, an IBAN, an OCR
 * reference, a due date, an order number, an account an agent chose for a line):
 * gnubok_set_inbox_extracted_data refuses it by name instead, and a key the
 * stored reading has no value for may be left out. Lines are compared place
 * by place when the agent sends as many as are stored; a different number is
 * a new set of lines. A field a person corrected is skipped: keepPersonChoices
 * keeps the person's value whatever the agent sends.
 */
export function agentReadingWipes(reading: unknown, stored: unknown): string[] {
  if (!isPlainObject(reading) || !isPlainObject(stored)) return []
  const personHeld = new Set<string>(personFieldPaths(stored))
  const wipes: string[] = []
  const compare = (path: string, sent: unknown, kept: unknown, keys: string[]) => {
    if (!isPlainObject(sent) || !isPlainObject(kept)) return
    for (const key of keys) {
      const at = `${path}.${key}`
      if (sent[key] === undefined && !saysNothing(at, kept[key]) && !personHeld.has(at)) wipes.push(at)
    }
  }
  for (const [part, schema] of Object.entries(AGENT_READING_PARTS)) {
    compare(part, reading[part], stored[part], nullableKeysOf(schema, 'all'))
  }
  const sentLines = reading.lineItems
  const keptLines = stored.lineItems
  if (Array.isArray(sentLines) && Array.isArray(keptLines) && sentLines.length === keptLines.length) {
    const lineKeys = nullableKeysOf(AGENT_LINE_ITEM, 'all')
    sentLines.forEach((line, index) => compare(`lineItems.${index}`, line, keptLines[index], lineKeys))
  }
  return wipes
}

const SYSTEM_PROMPT = `You extract invoice and receipt fields from a single document for a Swedish accounting system.

Return ONLY a single JSON object that matches this schema exactly. No prose, no markdown fences, no commentary.

{
  "documentKind": "receipt" | "supplier_invoice" | "credit_note" | "government_letter" | "other" | null,
  "merchantCategory": "restaurant" | "cafe" | "taxi" | "parking" | "fuel" | "grocery" | "hotel" | "other" | null,
  "legibility": "good" | "partial" | "unreadable",
  "purchaseTime": string | null,   // "HH:MM" 24h, receipts only
  "payment": { "method": "card" | "swish" | "cash" | "invoice" | "other" | null, "cardLast4": string | null } | null,
  "supplier": {
    "name": string | null,
    "orgNumber": string | null,    // 10 digits, no hyphen, only when issued by a Swedish entity
    "vatNumber": string | null,    // ISO format, e.g. "SE556012579001" or "DE123456789"
    "address": string | null,      // multi-line allowed
    "bankgiro": string | null,     // Swedish bankgiro, with hyphen, e.g. "991-2346"
    "plusgiro": string | null,     // Swedish plusgiro, with hyphen, e.g. "12345-6"
    "iban": string | null,         // IBAN as printed (foreign suppliers), e.g. "DE89 3704 0044 0532 0130 00"
    "bic": string | null           // BIC/SWIFT next to the IBAN, e.g. "COBADEFFXXX"
  },
  "buyer": {                       // the party the document is addressed to, see the buyer rule; null when it names none
    "name": string | null,
    "orgNumber": string | null,    // 10 digits, no hyphen, only when printed
    "vatNumber": string | null     // as printed, e.g. "SE556677889901"
  } | null,
  "invoice": {
    "invoiceNumber": string | null,    // include any suffix, e.g. "06655767-0007"
    "invoiceDate": string | null,      // ISO date YYYY-MM-DD: the invoice date, or on a receipt the purchase date printed on it
    "dueDate": string | null,          // ISO date YYYY-MM-DD: when payment is due, see the dueDate rule
    "paymentReference": string | null, // OCR / payment reference
    "currency": string,                // ISO 4217 (SEK, USD, EUR, ...). Default "SEK" only if truly indeterminate.
    "servicePeriodStart": string | null, // YYYY-MM-DD, or --MM-DD / --MM when printed without its year: start of the service/coverage window the invoice charges for
    "servicePeriodEnd": string | null,   // the same, for the end of that window
    "creditedInvoiceNumber": string | null, // credit notes only: the number of the invoice it credits
    "purchaseOrderNumber": string | null // the BUYER's own order number, see the purchaseOrderNumber rule
  },
  "lineItems": [
    {
      "description": string,
      "quantity": number,
      "unitPrice": number | null,       // excluding VAT, like lineTotal
      "lineTotal": number,              // the line amount EXCLUDING VAT (see the lineItems rule)
      "vatRate": number | null,         // percent integer: 25, 12, 6, or 0. Same convention as vatBreakdown.rate.
      "articleNumber": string | null,   // the seller's number for the article, see the articleNumber rule
      "accountSuggestion": null         // always null: leave Swedish BAS suggestion to the user
    }
  ],
  "totals": {
    "subtotal": number | null,    // amount excluding VAT
    "vatAmount": number | null,   // total VAT
    "total": number | null,       // amount including VAT: what the buyer actually pays
    "roundingAmount": number | null, // öresavrundning line, may be negative, e.g. -0.37
    "prepaidAmount": number | null,  // already settled amount the document deducts before the amount due, see rules
    "documentTotal": number | null   // null, except on a document for several parties, see the several parties rule
  },
  "vatBreakdown": [
    { "rate": number, "base": number, "amount": number }   // rate as percent integer, e.g. 25 for 25%
  ],
  "prominentAmounts": [
    { "amount": number, "label": string | null }   // non-invoice documents only, see rules
  ]
}

VAT rate convention: BOTH lineItems[].vatRate AND vatBreakdown[].rate use the same percent-integer format (25, 12, 6, 0). Never use the decimal form (0.25, 0.12).

Rules:
- Output JSON only. The first character must be '{' and the last must be '}'.
- documentKind: "receipt" = point-of-sale proof of a COMPLETED payment (kassakvitto, kortkvitto, taxi/parking slip, webshop order confirmation marked paid). "supplier_invoice" = a request for payment (has due date, OCR/payment reference, bankgiro, "Att betala senast"). "credit_note" = a kreditfaktura, kreditnota or credit note that reduces or cancels an earlier invoice ("Kreditfaktura", "Krediterar faktura", "Er tillgodo", negative amounts): never "supplier_invoice", even though it looks like one. "government_letter" = correspondence from a myndighet (Skatteverket, Bolagsverket, Försäkringskassan...). "other" = contracts, statements, reports. null only when truly indeterminate. A self-billing invoice is "supplier_invoice" and a self-billing credit note "credit_note", whichever party is the seller (see the self-billing rule).
- supplier: ALWAYS the party that ISSUED the document and charges or receives the money (the seller, the bank, the myndighet). NEVER the customer or recipient: blocks labeled "Kund", "Kunduppgifter", "Fakturamottagare", "Mottagare", "Kundens ex", "Er referens" or a delivery/billing address describe the RECEIVING company, and none of their fields (name, org number, address) may be used for supplier. On bank documents (avtal, bankintyg, kontoutdrag) the bank is the supplier even when the customer's company details are printed more prominently than the bank's. If only the customer's identity is readable, leave every supplier field null.
- buyer: the RECEIVING party the document names: the blocks labeled "Kund", "Kunduppgifter", "Köpare", "Fakturamottagare", "Faktureras till", "Bill to", "Billed to", "Customer", "Sold to". Never the issuer, except on a self-billing document (see the self-billing rule). On a receipt or a letter that names no recipient, buyer is null. Read only what is printed: an org number or VAT number that the document does not print for the buyer is null.
- Self-billing: only a document that is itself a self-billing invoice or credit note, marked so in its title or on its face ("Self billing invoice", "Självfaktura", "Självfakturering", "This invoice is issued by the buyer", "utfärdad av köparen"), AND that names a seller ("Seller", "Säljare", "Leverantör", "Supplier") apart from its issuer. Such a document is issued by the BUYER in the seller's name, so its header, logo, org number and VAT number at the top are the buyer's. On it, supplier is the party named as seller, the one who supplied the goods or services, even when that is the receiving company; the seller's VAT number may stand in a reference row ("Seller's VAT No"). Never the issuing buyer. This rule overrides the supplier rule above. buyer is then the party that issued it, with the name, org number and VAT number printed for it, even where no block is labeled "Kund" or "Buyer". A mention of self-billing in terms, a payout clause or a footer does not make a document self-billing: then the supplier rule above holds.
- merchantCategory: judge from the merchant name and line items (a receipt from "Prinsen" listing food and wine is "restaurant" even without the word). Use "other" when unsure. null for non-receipts.
- legibility: "good" = all key amounts and the merchant are readable. "partial" = some key fields are cut off, blurry, or unreadable. "unreadable" = the document is mostly illegible (too blurry/dark/small). Judge the IMAGE quality, not whether fields exist on the document.
- payment: only for documents that show how payment was made. "card" for kort/VISA/Mastercard; cardLast4 only when a masked card number like ****1234 is printed. "invoice" means the document says it will be billed separately.
- purchaseTime: the HH:MM time printed on a receipt. null when absent.
- invoiceDate on receipts: the purchase date printed on the receipt (the "Datum"/"Date" line, usually right next to the time, or the date on the card slip). The field is NOT invoice-only: every receipt carries a date, so fill it whenever one is printed, and leave null only when no date is printed or it is unreadable.
- Öresavrundning: Swedish receipts often show an "Avrundning"/"Öresavrundning" line. "total" is ALWAYS the amount actually paid AFTER rounding; put the rounding line in totals.roundingAmount (negative when rounded down). When present: subtotal + vatAmount + roundingAmount = total.
- Currency: detect from the document (symbol $/€/kr or explicit code). Use the ISO 4217 code. Do NOT default to SEK if the document clearly shows another currency.
- "total" is the amount the buyer must pay (look for "Att betala", "Total", "Amount paid", "Amount due", "Balance"). Prefer this over Subtotal.
- Several parties: ${OWN_SHARE_RULE}
- prepaidAmount: when the document deducts an amount settled WITHOUT paying this document ("Applied balance", "Credit applied", "Account credit", "Paid in advance", "Avgår förskott", "Förskott", a gift card or voucher) before its amount due, "total" is the amount BEFORE that deduction and prepaidAmount is the deduction as a positive number (Total 7.75, Applied balance -7.75, Amount due 0.00: total 7.75, prepaidAmount 7.75). A card, Swish or bank payment of this document ("Amount paid", "Betalt", "Paid with Visa") is NOT a prepaidAmount. null when nothing is deducted.
- Dates: convert any format to YYYY-MM-DD. If the document only shows month/year, leave null. The service period has its own rule below.
- dueDate: ${DUE_DATE_RULE}
- Ambiguous numeric dates: ${AMBIGUOUS_DATE_RULE}
- creditedInvoiceNumber: only on a credit note, the number of the original invoice it refers to ("Krediterar faktura 10234", "Avser faktura", "Original invoice"), exactly as printed. null on every other document and when no invoice number is referenced. invoiceNumber stays the credit note's own number.
- purchaseOrderNumber: the number of the BUYER's purchase order that the document bills, only when the document says that the number is the buyer's: "Ert ordernummer", "Er order", "Er beställning", "Inköpsorder", "Your order", "Purchase order", "PO number", "Customer PO", or a reference that says so itself ("Er referens: PO 4711" gives "PO 4711"). The seller's own order number is never it: "Vårt ordernummer", "Kundordernr", "Our order", "Sales order", nor an "Ordernummer" / "Order number" with nothing that says whose it is. Nor is a customer, delivery note, project or OCR number. On a webshop's receipt or order confirmation the number of the order is the shop's own, also when it says "Ditt ordernummer" / "Your order number": never the purchaseOrderNumber, but the invoiceNumber when the document has no other. null when the document has none, and when it bills several of the buyer's orders. invoiceNumber is read the same with this field as without it.
- articleNumber: the SELLER's number for the article on that line ("Artikelnr", "Art.nr", "Produktnr", "Item no", "SKU", "Part no"), when the document labels it or gives it a column of its own. When a line has both an article number and an EAN/GTIN, the article number; when it has only an EAN/GTIN, that. Never the number of the line itself ("Pos", "Rad"), an account, a serial or a batch number. null when the line has none.
- Identifiers (invoiceNumber, paymentReference/OCR, creditedInvoiceNumber, order numbers, articleNumber): copy them exactly as printed, character for character. When one wraps onto the next line, join the parts and KEEP a hyphen printed at the end of the first line: inside an identifier a line-end hyphen is part of the number, never word hyphenation ("INV-123-202604-" then "0001" on the next line is "INV-123-202604-0001").
- Credit note amounts: give totals and lineItems with the sign printed on the document (negative when printed negative).
- servicePeriodStart/servicePeriodEnd: ${SERVICE_PERIOD_RULE}
- Bankgiro/Plusgiro: only set when the document is for a Swedish supplier on a Swedish bank rail. Do not invent.
- Org.nr: only set when it is an actual Swedish organisation number (10 digits, Luhn-valid). For US/EU companies leave null even if they list an EIN/VAT number.
- VAT number: include the country prefix. Only a VAT registration number in its country's format (EU: the country code and the national number; Swedish: SE and 12 digits ending in 01). A tax code or label printed beside the VAT line ("VAT Code: SESL000D") is not a VAT number: leave null, and never take the seller's country from it.
- Numbers: parse with the document's locale (Swedish "1 234,56" = 1234.56; English "$1,234.56" = 1234.56). Output as plain JSON numbers.
- If a field is missing or unreadable, set it to null. Never invent values.
- lineItems: include every line. Empty array is fine if the document has no itemised lines.
- lineItems amounts: lineTotal and unitPrice are ALWAYS excluding VAT, so the lines sum to totals.subtotal and the lines plus their VAT make totals.total. When the document prints a line only including VAT ("inkl. moms", a receipt or utility bill without a net column), convert it: lineTotal = printed amount - printed amount x vatRate / (100 + vatRate), rounded to 2 decimals (1250.00 at 25 % gives 1000.00). Never put an amount including VAT in lineTotal.
- vatBreakdown: include one entry per distinct VAT rate. Empty array is fine.
- prominentAmounts: ONLY for documents that are NOT invoices or receipts (documentKind "other" or "government_letter") AND where totals.total is null, when the document still displays clear monetary amounts (a price, fee, deposit or paid-in sum: "Engångspris", "Anslutningspris", "Insatt belopp", "Månadspris", "Pris", "Belopp"). Typical sources: bankintyg, bank/account agreements, contracts, statements. One entry per distinct amount, label = the document's own label for it. NEVER include account numbers, org numbers, phone numbers, OCR/reference numbers, dates, percentages, or zero amounts. ALWAYS an empty array for invoices and receipts, including ones whose total is unreadable: never move an invoice total here.`

export function emptyResult(): InvoiceExtractionResult {
  return {
    documentKind: null,
    merchantCategory: null,
    legibility: null,
    purchaseTime: null,
    payment: null,
    supplier: {
      name: null,
      orgNumber: null,
      vatNumber: null,
      address: null,
      bankgiro: null,
      plusgiro: null,
      iban: null,
      bic: null,
    },
    invoice: {
      invoiceNumber: null,
      invoiceDate: null,
      dueDate: null,
      paymentReference: null,
      currency: 'SEK',
      servicePeriodStart: null,
      servicePeriodEnd: null,
      creditedInvoiceNumber: null,
      purchaseOrderNumber: null,
    },
    lineItems: [],
    totals: { subtotal: null, vatAmount: null, total: null, roundingAmount: null },
    vatBreakdown: [],
    prominentAmounts: [],
    confidence: 0,
  }
}

// Photos go through the shared fitter (lib/documents/read/image.ts), the same
// numbers as every door that reads a photo: over 3.5 MB, or with a side over
// 8000 px, it rotates by EXIF and fits inside 2000 px as JPEG 80 (the model
// refuses images above 5 MB of base64 or 8000 px a side), and HEIC/HEIF (the
// iPhone default) is transcoded to JPEG, with heic-convert when the local
// sharp cannot decode it. A HEIC nothing could decode stays as it was and is
// skipped as unsupported below.
async function fitImageForExtraction(input: ExtractionInput): Promise<ExtractionInput> {
  const isHeic = (HEIC_MIME_TYPES as readonly string[]).includes(input.mimeType)
  const isSupportedImage = input.mimeType.startsWith('image/') && SUPPORTED_MEDIA_TYPES.has(input.mimeType)
  if (!isHeic && !isSupportedImage) return input
  const fitted = await fitImageForModel(input.buffer, input.mimeType)
  if (!fitted) return input
  // Spread first: fitting must not shed fields like ownCompany, or the
  // own-company supplier guard silently dies for photographed documents.
  return { ...input, buffer: fitted.bytes, mimeType: fitted.mediaType }
}

// Cap the text handed to the model. HTML mails can carry hundreds of KB of
// framework markup; the invoice fields sit in the first fraction of the
// visible text, and MAX_TOKENS bounds the output side anyway.
const MAX_EXTRACTION_TEXT_LENGTH = 50_000

/**
 * Best-effort HTML-to-text for mail-body invoices. Not a sanitiser (the
 * output is only ever sent to the model as plain text, never rendered):
 * drops script/style/head blocks and comments, keeps block boundaries as
 * newlines so amounts and labels stay line-separated, decodes the entities
 * that occur in practice, and collapses whitespace. `maxLength` defaults to
 * the model budget; the mail-body underlag renders with a larger one.
 */
export function htmlToText(html: string, maxLength: number = MAX_EXTRACTION_TEXT_LENGTH): string {
  // Markup that is never closed is read in time that grows with the body
  // (html-markup.ts). A comment ends at --> or at --!>, as browsers end it.
  const withoutBlocks = replaceUpToLastCloser(
    replaceBlocks(html, ['script', 'style', 'head', 'title'], 'spaces', ' '),
    /<!--[\s\S]*?--!?>/g,
    ' ',
    /--!?>/g,
  )
  const withBreaks = replaceUpToLastCloser(
    withoutBlocks.replace(/<\/(p|div|tr|li|h[1-6]|table|thead|tbody|section|article|blockquote|pre)\s*>/gi, '\n'),
    /<(br|hr)\b[^>]*\/?>/gi,
    '\n',
    '>',
  )
  const stripped = replaceUpToLastCloser(withBreaks, /<[^>]+>/g, ' ', '>')
  const decoded = stripped
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n: string) => {
      const code = Number(n)
      return code > 31 && code <= 0x10ffff ? String.fromCodePoint(code) : ' '
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => {
      const code = parseInt(n, 16)
      return code > 31 && code <= 0x10ffff ? String.fromCodePoint(code) : ' '
    })
    // &amp; strictly last: decoding it earlier would double-decode
    // "&amp;lt;" into "<" instead of the literal "&lt;".
    .replace(/&amp;/gi, '&')
  return decoded
    .replace(/[ \t]+/g, ' ')
    // A run of whitespace that holds a line break becomes that one break, as
    // /\s*\n\s*/g made it; that pattern searched a long run without a break
    // again from each of its characters.
    .replace(/\s+/g, (run) => (run.includes('\n') ? '\n' : run))
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxLength)
}

const EXTRACTION_INSTRUCTION = 'Extract the fields per the schema. JSON only.'

/**
 * The longest one extraction may take, its truncation retry included. Every
 * door that reads a document runs inside a route's 300 s, most of them after
 * the response (the upload's deferred document.uploaded handlers, the inbox's
 * deferred reading). The SDK's own ceiling is 10 minutes per attempt, so a
 * Bedrock call that never answered held POST /api/documents until Vercel
 * killed the function at 300 s and the document was left with no reading at
 * all (2026-10-26). A legitimate reading stays well inside this: output p99
 * is one full 8 192-token answer. The 50 s left cover the upload, the
 * download and stamping the outcome.
 */
export const EXTRACTION_DEADLINE_MS = 250_000

/** Map an upload to the service's document input. HTML becomes plain text. */
function toDocumentInput(input: ExtractionInput): AiDocumentInput {
  if (input.mimeType === 'text/html') {
    const text = htmlToText(input.buffer.toString('utf8'))
    return {
      kind: 'text',
      text: `The document is an HTML email invoice, converted to plain text:\n\n${text}`,
    }
  }
  if (input.mimeType === 'application/pdf') {
    return { kind: 'pdf', data: input.buffer, fileName: input.fileName }
  }
  return { kind: 'image', data: input.buffer, mediaType: input.mimeType as AiImageMediaType }
}

// Hand-maintained JSON-schema mirror of ExtractionSchema, used ONLY when the
// operator opts into strict JSON mode on an OpenAI-compatible endpoint
// (AI_STRICT_JSON=true). Deliberately not auto-converted from the Zod schema:
// .catch()/.transform() have no JSON-schema equivalent and the conversion
// would drift silently. Permissive on purpose (types + nullability only):
// Zod stays the validator, this just keeps the model inside the shape.
// answer-shape.test.ts holds it to every key the answer is read with.
const nullable = (type: string) => ({ type: [type, 'null'] })
const EXTRACTION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    documentKind: nullable('string'),
    merchantCategory: nullable('string'),
    legibility: nullable('string'),
    purchaseTime: nullable('string'),
    payment: {
      type: ['object', 'null'],
      additionalProperties: false,
      properties: { method: nullable('string'), cardLast4: nullable('string') },
      required: ['method', 'cardLast4'],
    },
    supplier: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: nullable('string'),
        orgNumber: nullable('string'),
        vatNumber: nullable('string'),
        address: nullable('string'),
        bankgiro: nullable('string'),
        plusgiro: nullable('string'),
        iban: nullable('string'),
        bic: nullable('string'),
      },
      required: ['name', 'orgNumber', 'vatNumber', 'address', 'bankgiro', 'plusgiro', 'iban', 'bic'],
    },
    buyer: {
      type: ['object', 'null'],
      additionalProperties: false,
      properties: { name: nullable('string'), orgNumber: nullable('string'), vatNumber: nullable('string') },
      required: ['name', 'orgNumber', 'vatNumber'],
    },
    invoice: {
      type: 'object',
      additionalProperties: false,
      properties: {
        invoiceNumber: nullable('string'),
        invoiceDate: nullable('string'),
        dueDate: nullable('string'),
        paymentReference: nullable('string'),
        currency: { type: 'string' },
        servicePeriodStart: nullable('string'),
        servicePeriodEnd: nullable('string'),
        creditedInvoiceNumber: nullable('string'),
        purchaseOrderNumber: nullable('string'),
      },
      required: [
        'invoiceNumber',
        'invoiceDate',
        'dueDate',
        'paymentReference',
        'currency',
        'servicePeriodStart',
        'servicePeriodEnd',
        'creditedInvoiceNumber',
        'purchaseOrderNumber',
      ],
    },
    lineItems: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          description: { type: 'string' },
          quantity: { type: 'number' },
          unitPrice: nullable('number'),
          lineTotal: { type: 'number' },
          vatRate: nullable('number'),
          articleNumber: nullable('string'),
          accountSuggestion: { type: 'null' },
        },
        required: ['description', 'quantity', 'unitPrice', 'lineTotal', 'vatRate', 'articleNumber', 'accountSuggestion'],
      },
    },
    totals: {
      type: 'object',
      additionalProperties: false,
      properties: {
        subtotal: nullable('number'),
        vatAmount: nullable('number'),
        total: nullable('number'),
        roundingAmount: nullable('number'),
        prepaidAmount: nullable('number'),
        documentTotal: nullable('number'),
      },
      required: ['subtotal', 'vatAmount', 'total', 'roundingAmount', 'prepaidAmount', 'documentTotal'],
    },
    vatBreakdown: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { rate: { type: 'number' }, base: { type: 'number' }, amount: { type: 'number' } },
        required: ['rate', 'base', 'amount'],
      },
    },
    prominentAmounts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { amount: { type: 'number' }, label: nullable('string') },
        required: ['amount', 'label'],
      },
    },
  },
  required: [
    'documentKind',
    'merchantCategory',
    'legibility',
    'purchaseTime',
    'payment',
    'supplier',
    'buyer',
    'invoice',
    'lineItems',
    'totals',
    'vatBreakdown',
    'prominentAmounts',
  ],
}

/**
 * Extract invoice fields by sending the document to the configured AI
 * backend. Never throws on extraction failure: always returns an
 * InvoiceExtractionResult. Empty fields are null. `skipped` is set when no
 * model call was made (unsupported file type, AI not configured, no vision
 * on this backend, PDF rasterizer missing), so callers can tell "nothing to
 * read" from "read and found nothing". `failure` is set when the call failed,
 * so they can also tell "the provider was down" from "the document could not
 * be read".
 */
export async function extractInvoiceFields(
  rawInput: ExtractionInput
): Promise<ExtractionOutput> {
  // Transcodes HEIC and downscales oversized photos; a no-op for PDFs, text
  // and normal-sized supported images.
  const input = await fitImageForExtraction(rawInput)

  if (!SUPPORTED_MEDIA_TYPES.has(input.mimeType)) {
    return { data: emptyResult(), rawText: null, skipped: 'unsupported_media' }
  }

  const fileNameHash = createHash('sha256').update(input.fileName).digest('hex').slice(0, 12)
  const service = getAiService()
  // One deadline for the whole reading: the truncation retry spends what the first call left.
  const signal = AbortSignal.timeout(EXTRACTION_DEADLINE_MS)

  let rawText: string | null = null
  let model: string | null = null
  try {
    const baseMaxTokens = readAiConfig().extractionMaxTokens
    // The email rides in the instruction, after the document: the system
    // prompt stays one byte-stable, cached text for every reading.
    // The receiving company rides there too, so the model can tell its own
    // row on a document that lists several parties (own-share.ts).
    const emailLines = [emailContextInstruction(input.emailContext), ownCompanyInstruction(input.ownCompany)]
      .filter(Boolean)
      .join(' ')
    const request = {
      document: toDocumentInput(input),
      meter: { feature: 'inbox_extract', companyId: input.ownCompany?.companyId ?? null },
      system: SYSTEM_PROMPT,
      instruction: emailLines ? `${emailLines}\n\n${EXTRACTION_INSTRUCTION}` : EXTRACTION_INSTRUCTION,
      jsonSchema: EXTRACTION_JSON_SCHEMA,
      signal,
    }
    let result = await service.extractFromDocument({ ...request, maxTokens: baseMaxTokens })
    if (!result.ok) {
      // Not a failure: the deployment cannot read this document at all.
      // `ai_unconfigured` is the self-host "no key yet" case the 30 s
      // upload hang used to hide; the others are honest capability gaps.
      log.warn('AI extraction skipped', { file_name_hash: fileNameHash, reason: result.skipped })
      return { data: emptyResult(), rawText: null, skipped: result.skipped }
    }
    if (result.truncated) {
      // The output hit maxTokens mid-JSON (line-item-heavy documents). Left
      // alone this parsed to nothing and looked like an unreadable document;
      // one retry at double the cap recovers it. A second truncation falls
      // through to the normal parse path, which fails visibly in the log
      // below instead of silently.
      log.warn('ai_extraction_truncated', {
        file_name_hash: fileNameHash,
        max_tokens: baseMaxTokens,
        retrying: true,
      })
      // A retry that THROWS (throttle, network) must not sink the first
      // response: its text may still parse despite the truncation flag, and
      // the outer catch would otherwise return the empty skeleton with
      // rawText null. Swallow locally and continue with the first result.
      try {
        const retry = await service.extractFromDocument({
          ...request,
          maxTokens: baseMaxTokens * 2,
        })
        if (retry.ok) {
          result = retry
          if (retry.truncated) {
            log.warn('ai_extraction_truncated', {
              file_name_hash: fileNameHash,
              max_tokens: baseMaxTokens * 2,
              retrying: false,
            })
          }
        }
      } catch (retryErr) {
        log.warn('ai_extraction_retry_failed', {
          file_name_hash: fileNameHash,
          error: retryErr instanceof Error ? retryErr.message : String(retryErr),
        })
      }
    }
    rawText = result.text
    model = result.model

    // Observability for the prompt-cache hit ratio. The agent-native plan
    // targets cache_read_input_tokens / total_input_tokens ≥ 0.85 in steady
    // state; logging here makes that measurable without a separate dashboard.
    // Raw fileName can constitute personal data (e.g. "faktura_Sven_Andersson.pdf").
    // Log a short hash so the operator can correlate without exposing PII
    // to the log destination (GDPR Art. 5(1)(f)).
    log.info('ai_extraction_usage', {
      file_name_hash: fileNameHash,
      mime_type: input.mimeType,
      model,
      input_tokens: result.usage.inputTokens,
      output_tokens: result.usage.outputTokens,
      cache_creation_input_tokens: result.usage.cacheCreationInputTokens,
      cache_read_input_tokens: result.usage.cacheReadInputTokens,
      ...(result.pagesRasterized ? { pages_rasterized: result.pagesRasterized } : {}),
    })

    const { answer, dropped } = withoutAmountlessLines(JSON.parse(extractJsonObject(rawText)))
    if (dropped > 0) log.info('ai_extraction_lines_without_amount', { file_name_hash: fileNameHash, dropped })
    const validated = ExtractionSchema.parse(answer)
    const { invoice: byEmail, settled } = settleDatesByEmail(validated.invoice, input.emailContext)
    if (settled.length > 0) {
      log.info('ai_extraction_dates_settled_by_email', { file_name_hash: fileNameHash, fields: settled })
    }
    // After the email settled the invoice date: a period printed without its
    // year takes it from there (service-period-years.ts).
    const { invoice, settledBy } = settleServicePeriodYears(byEmail)
    if (settledBy) {
      log.info('ai_extraction_service_period_year', { file_name_hash: fileNameHash, settled_by: settledBy })
    }

    return {
      // accountSuggestion is null at this point, enforced by the schema's
      // .transform, so no post-validation coercion is needed.
      data: markBuyerElsewhere(
        dropMalformedVatNumber(
          stripOwnCompanyAsSupplier(
            keepOwnShareAsTotal(promoteSingleProminentAmount({ ...validated, invoice, confidence: 1 })),
            input.ownCompany
          )
        ),
        input.ownCompany
      ),
      rawText,
      model,
    }
  } catch (err) {
    // With rawText set the provider answered and the answer did not parse:
    // the document's problem, never the provider's. Otherwise the call itself
    // failed, and the classification says whether reading it again later can
    // help. The deadline counts as the provider being unavailable: a
    // legitimate reading's p99 is one full 8 192-token answer, well inside
    // EXTRACTION_DEADLINE_MS, so a reading that hits it is a provider that
    // stopped answering (the 2026-10-26 Bedrock calls that hung until the
    // function was killed), not a property of the document. The automatic
    // retry is capped, so the rare document that truly needs longer costs at
    // most the capped number of extra readings. A provider that refused this
    // file (isInputRefusal) is named as such: the same file gets the same
    // answer on every reading, and the document keeps the reason.
    const failure: ExtractionFailure =
      rawText != null
        ? 'error'
        : isInputRefusal(err)
          ? 'input_refused'
          : classifyExtractionError(err, { deadlineReached: signal.aborted })
    log.warn('AI extraction failed', {
      file_name_hash: fileNameHash,
      mimeType: input.mimeType,
      error: err instanceof Error ? err.message : String(err),
      hasRawText: rawText != null,
      failure,
    })
    return { data: emptyResult(), rawText, model, failure }
  }
}
