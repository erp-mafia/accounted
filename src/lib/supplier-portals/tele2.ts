import 'server-only'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { inboxServices } from '@/lib/digital-mailboxes/receive'
import { recordDocumentArrival } from '@/lib/intake/arrivals'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { emptyResult } from '@/lib/documents/inbox-extraction/extract-invoice-fields'
import { matchSupplierId } from '@/lib/suppliers/match-supplier'
import type { InvoiceExtractionResult } from '@/types'
import { isoDateSchema as isoDate } from '@/lib/invariants/zod'
import { receivedFileType } from '@/lib/core/documents/file-type'

/**
 * Tele2 invoices fetched by the private browser worker (Mitt Tele2, BankID), filed in the Inkorg
 * the way a Kivra document is: each PDF goes through the invoice-inbox pipeline as a supplier
 * invoice from Tele2 (content dedupe, reading, Arkiv), nothing is booked, and the person matches
 * it to the invoice already registered or registers it there. Each filed invoice is an arrival
 * under the door 'portal' with source_ref `tele2:<key>` (its invoice number, or the PDF's hash
 * when none was read), so one invoice is filed once however often it is fetched.
 */
export const TELE2_PORTAL_SOURCE = 'portal'
export const TELE2_SENDER = 'Tele2'
const REF_PREFIX = 'tele2:'

const money = z.number().finite().min(-1_000_000).max(1_000_000)

export const Tele2BundleSchema = z.object({
  source: z.literal('tele2'),
  invoices: z.array(z.object({
    key: z.string().regex(/^(?:\d{5,20}|sha256:[0-9a-f]{64})$/),
    number: z.string().regex(/^\d{5,20}$/).nullable(),
    date: isoDate.nullable(),
    dueDate: isoDate.nullable(),
    total: money.nullable(),
    vat: money.nullable(),
    ocr: z.string().regex(/^\d{5,25}$/).nullable(),
    // Read from the PDF since the worker learned them; an older worker leaves them out.
    orgNumber: z.string().regex(/^\d{6}-\d{4}$/).nullable().default(null),
    plusgiro: z.string().regex(/^\d{1,7}-\d$/).nullable().default(null),
    bankgiro: z.string().regex(/^\d{3,4}-\d{4}$/).nullable().default(null),
    fileName: z.string().min(1).max(200),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    pdf: z.string().min(1),
  })).max(100),
})
export type Tele2Bundle = z.infer<typeof Tele2BundleSchema>
export type Tele2Invoice = Tele2Bundle['invoices'][number]

export const tele2SourceRef = (key: string) => `${REF_PREFIX}${key}`

/** The name a Tele2 invoice is issued under, for the reading and the supplier match. */
export const TELE2_LEGAL_NAME = 'Tele2 Sverige AB'

/**
 * The Inkorg's reading of a Tele2 invoice, from what the worker read in its PDF (the numbers are
 * Tele2's own print, not a model's guess): the registration form opens with supplier, invoice
 * number, dates, OCR, amounts and giro filled in.
 */
export function tele2Extraction(invoice: Tele2Invoice): InvoiceExtractionResult {
  const reading = emptyResult()
  const subtotal = invoice.total !== null && invoice.vat !== null ? roundOre(invoice.total - invoice.vat) : null
  return {
    ...reading,
    documentKind: 'supplier_invoice',
    legibility: 'good',
    supplier: { ...reading.supplier, name: TELE2_LEGAL_NAME, orgNumber: invoice.orgNumber, plusgiro: invoice.plusgiro, bankgiro: invoice.bankgiro },
    invoice: { ...reading.invoice, invoiceNumber: invoice.number, invoiceDate: invoice.date, dueDate: invoice.dueDate, paymentReference: invoice.ocr },
    totals: { ...reading.totals, subtotal, vatAmount: invoice.vat, total: invoice.total },
    vatBreakdown: subtotal !== null && invoice.vat !== null && invoice.vat > 0 ? [{ rate: 25, base: subtotal, amount: invoice.vat }] : [],
    confidence: invoice.number && invoice.total !== null ? 1 : 0.5,
  }
}

/** The company's Tele2 supplier: by org number or exact name, else the one supplier whose name starts with Tele2. */
async function tele2SupplierId(supabase: SupabaseClient, companyId: string, invoice: Tele2Invoice): Promise<string | null> {
  const exact = await matchSupplierId(supabase, companyId, { orgNumber: invoice.orgNumber, name: TELE2_LEGAL_NAME })
  if (exact) return exact
  const { data } = await supabase.from('suppliers').select('id').eq('company_id', companyId).ilike('name', 'tele2%').limit(2)
  return data?.length === 1 ? (data[0] as { id: string }).id : null
}

/** The Inkorg item an earlier fetch filed this invoice as (its delivery's external_ref), if it is still there. */
async function filedTele2Item(supabase: SupabaseClient, companyId: string, key: string): Promise<string | null> {
  const { data, error } = await supabase.from('invoice_inbox_items').select('id')
    .eq('company_id', companyId).eq('channel_context->>intake_source', TELE2_PORTAL_SOURCE).eq('channel_context->>external_ref', key)
    .order('created_at', { ascending: false }).limit(1)
  if (error) throw new Error(`Tele2 inbox item lookup failed: ${error.message}`)
  return (data as { id: string }[] | null)?.[0]?.id ?? null
}

/**
 * Put the Tele2 reading on a filed item that has none: one filed without a model (no AI in this
 * installation, or extraction skipped). An item a model is reading (status processing) or has read
 * is left alone.
 */
async function prefillTele2Reading(supabase: SupabaseClient, companyId: string, inboxItemId: string, invoice: Tele2Invoice): Promise<boolean> {
  const { data: item, error } = await supabase.from('invoice_inbox_items')
    .select('id, status, extraction_skipped, extracted_data, matched_supplier_id')
    .eq('id', inboxItemId).eq('company_id', companyId).maybeSingle()
  if (error) throw new Error(`Tele2 inbox item lookup failed: ${error.message}`)
  const row = item as { status: string; extraction_skipped: boolean | null; extracted_data: InvoiceExtractionResult | null; matched_supplier_id: string | null } | null
  if (!row || row.status === 'processing') return false
  if (!row.extraction_skipped && row.extracted_data?.invoice?.invoiceNumber) return false
  const matchedSupplierId = row.matched_supplier_id ?? await tele2SupplierId(supabase, companyId, invoice)
  const { error: updateError } = await supabase.from('invoice_inbox_items')
    .update({ extracted_data: tele2Extraction(invoice), extraction_skipped: false, matched_supplier_id: matchedSupplierId })
    .eq('id', inboxItemId).eq('company_id', companyId)
  if (updateError) throw new Error(`Tele2 reading update failed: ${updateError.message}`)
  return true
}

/** Keys of the Tele2 invoices this company's Inkorg already received. */
export async function filedTele2Keys(supabase: SupabaseClient, companyId: string): Promise<Set<string>> {
  const { data, error } = await supabase.from('arrivals').select('source_ref')
    .eq('company_id', companyId).eq('source', TELE2_PORTAL_SOURCE).like('source_ref', `${REF_PREFIX}%`)
  if (error) throw new Error(`Tele2 arrival lookup failed: ${error.message}`)
  return new Set(((data ?? []) as { source_ref: string | null }[])
    .map(r => r.source_ref?.slice(REF_PREFIX.length) ?? '').filter(Boolean))
}

/** Invoice numbers already filed, newest first, at most 200 (the worker's limit): it skips those rows. */
export async function tele2KnownNumbers(supabase: SupabaseClient, companyId: string): Promise<string[]> {
  const { data, error } = await supabase.from('arrivals').select('source_ref')
    .eq('company_id', companyId).eq('source', TELE2_PORTAL_SOURCE).like('source_ref', `${REF_PREFIX}%`)
    .order('received_at', { ascending: false }).limit(400)
  if (error) return []
  return ((data ?? []) as { source_ref: string | null }[])
    .map(r => r.source_ref?.slice(REF_PREFIX.length) ?? '')
    .filter(key => /^\d{5,20}$/.test(key))
    .slice(0, 200)
}

const byDate = (a: Tele2Invoice, b: Tele2Invoice) => (a.date ?? '').localeCompare(b.date ?? '') || a.key.localeCompare(b.key)

/** What the review shows: the facts of each fetched invoice, without its PDF bytes. */
export async function tele2InvoiceReview(supabase: SupabaseClient, companyId: string, bundle: Tele2Bundle) {
  const filed = await filedTele2Keys(supabase, companyId)
  return [...bundle.invoices].sort(byDate)
    .map(({ pdf: _pdf, sha256: _sha, ...facts }) => ({ ...facts, filed: filed.has(facts.key) }))
}

export interface Tele2Filing {
  key: string
  number: string | null
  date: string | null
  total: number | null
  fileName: string
  /** filed: a new Inkorg item; already: filed before (or the same PDF was already in the Inkorg). */
  outcome: 'filed' | 'already' | 'failed'
  inboxItemId?: string
  error?: string
}

/**
 * File the chosen invoices of the bundle (all when `keys` is omitted) in the Inkorg. Each
 * invoice stands alone: one failure does not stop the others.
 */
export async function fileTele2Invoices(
  ctx: { supabase: SupabaseClient; companyId: string; userId: string; log: Pick<Logger, 'warn' | 'error'> },
  bundle: Tele2Bundle,
  keys?: readonly string[],
): Promise<Tele2Filing[]> {
  const { supabase, companyId, userId, log } = ctx
  const filed = await filedTele2Keys(supabase, companyId)
  const chosen = keys ? new Set(keys) : null
  const services = await inboxServices()
  const results: Tele2Filing[] = []
  for (const invoice of [...bundle.invoices].sort(byDate)) {
    if (chosen && !chosen.has(invoice.key)) continue
    const base = { key: invoice.key, number: invoice.number, date: invoice.date, total: invoice.total, fileName: invoice.fileName }
    if (filed.has(invoice.key)) {
      // Filed before: its item gets the reading if it still has none, and Registrera opens it.
      let inboxItemId: string | undefined
      try {
        inboxItemId = await filedTele2Item(supabase, companyId, invoice.key) ?? undefined
        if (inboxItemId) await prefillTele2Reading(supabase, companyId, inboxItemId, invoice)
      } catch (prefill) {
        log.warn('tele2 invoice reading not filled in', { key: invoice.key, error: (prefill as Error).message })
      }
      results.push({ ...base, outcome: 'already', ...(inboxItemId ? { inboxItemId } : {}) })
      continue
    }
    try {
      const pdf = Buffer.from(invoice.pdf, 'base64')
      if (receivedFileType(pdf, '') !== 'application/pdf') throw new Error('not a PDF')
      if (createHash('sha256').update(pdf).digest('hex') !== invoice.sha256) throw new Error('checksum mismatch')
      const subject = invoice.number ? `Faktura ${invoice.number}` : null
      const delivered = await services.fileInboxDelivery(supabase, {
        userId,
        companyId,
        file: { name: invoice.fileName, buffer: pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer, type: 'application/pdf' },
        kindHint: 'supplier_invoice',
        senderName: TELE2_SENDER,
        subject,
        channelContext: { intake_source: TELE2_PORTAL_SOURCE, external_ref: invoice.key },
      })
      await recordDocumentArrival(supabase, {
        companyId,
        source: TELE2_PORTAL_SOURCE,
        documentId: delivered.document_id,
        inboxItemId: delivered.inbox_item_id,
        sourceRef: tele2SourceRef(invoice.key),
        fetchedBy: { type: 'user', user_id: userId },
        sender: { name: TELE2_SENDER },
        subject,
        sourceMeta: { portal: 'tele2', invoice_number: invoice.number, invoice_date: invoice.date, due_date: invoice.dueDate, total: invoice.total, ocr: invoice.ocr },
      })
      // The reading is a convenience: the filed PDF stands without it.
      try { await prefillTele2Reading(supabase, companyId, delivered.inbox_item_id, invoice) } catch (prefill) {
        log.warn('tele2 invoice reading not filled in', { key: invoice.key, error: (prefill as Error).message })
      }
      filed.add(invoice.key)
      results.push({ ...base, outcome: delivered.deduplicated ? 'already' : 'filed', inboxItemId: delivered.inbox_item_id })
    } catch (failure) {
      log.error('tele2 invoice filing failed', failure as Error, { key: invoice.key })
      results.push({ ...base, outcome: 'failed', error: 'FILING_FAILED' })
    }
  }
  return results
}
