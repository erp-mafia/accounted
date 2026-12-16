import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { NextResponse } from 'next/server'
import { documentTitle, underlagPayload } from '@/lib/arkiv/documents/title'
import { withRouteContext } from '@/lib/api/with-route-context'
import { isArkivBrainEnabled } from '@/lib/arkiv/flag'
import { folderFor, type FolderKey } from '@/lib/arkiv/folders'
import type { FactRow } from '@/lib/arkiv/facts/store'
import { predicateDef } from '@/lib/arkiv/facts/predicates'
import type { Payload } from '@/lib/documents/extract/fields'
import { schemaForType } from '@/lib/documents/extract/schemas'
import { dbError } from '@/lib/errors/db-error'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { needsReadOnDemand, readLaneFor, type ReadLane } from '@/lib/documents/read/lanes'
import { hasStoredPages, isBookedRow } from '@/lib/documents/locked-period'
import { canDeleteDocument, offersDocumentDelete, readDocumentDeletePins, type DocumentDeletePins } from '@/lib/documents/deletion'
import { whereInboxItemOpen } from '@/lib/documents/inbox-item-state'
import { INKORG_FOCUS_QUERY, INKORG_HREF, LEGACY_INBOX_HREF, isInkorgV2Enabled } from '@/lib/inkorg/flag'

/**
 * GET /api/arkiv/documents/[id]
 * One document as a record page needs it: what it is, every extracted field
 * with its page and quote, the facts it established (with history), what it
 * is tied to, and the agreement it made, if any.
 */
export interface DocumentRecordView {
  document_id: string
  file_name: string
  /** So the viewer picks <object> or <img> without a second round trip for it. */
  mime_type: string | null
  title: string
  created_at: string
  page_count: number | null
  doc_type: string | null
  /** The Arkiv folder it lies in. */
  folder: FolderKey
  admission_state: string
  /** How far the reading got (phase 9f): history the lanes left for a question says so. */
  read: { state: 'read' | 'partial' | 'unread' | 'skipped'; lane: ReadLane }
  journal_entry: { id: string; voucher: string } | null
  /**
   * The supplier invoice whose file this is (supplier_invoices.document_id): the record shows its kontering,
   * as posted or as Bokför would post it (GET /api/supplier-invoices/[id]/booking-lines).
   */
  supplier_invoice: { id: string; supplier_invoice_number: string | null; arrival_number: number | null; is_credit_note: boolean } | null
  /** Where the document still waits in the inbox for its first decision, the address that opens it there; else null. */
  inbox_href: string | null
  /**
   * Whether the record offers the delete (offersDocumentDelete): exactly where DELETE /api/documents/[id] would take it,
   * by the same rule (documentDeleteRefusal) over the same pins (readDocumentDeletePins).
   */
  deletable: boolean
  classification: { summary: string | null; confidence: number | null; decided_by: string; signals: string[]; suggested_type?: string | null } | null
  /** The rows of a receipt or invoice as the Underlag reader saw them; empty for anything else. */
  line_items: Array<{ description: string; quantity: number | null; unit_price: number | null; line_total: number | null; vat_rate: number | null }>
  record: {
    extraction_id: string
    schema_type: string
    pass: string
    review_fields: string[]
    fields: Array<{ field: string; label: string; value: unknown; page: number | null; quote: string | null; confidence: number; under_review: boolean }>
  } | null
  facts: Array<{ fact_id: string; predicate: string; label: string; value_text: string; valid_from: string | null; sys_from: string; source_kind: string; superseded_by: boolean }>
  links: Array<{ link_id: string; target_kind: string; target_id: string; basis: string; method: string; label: string | null; href: string | null }>
  agreement: { id: string; title: string } | null
}

export const GET = withRouteContext('arkiv.document', async (_request, ctx, { params }: { params: Promise<{ id: string }> }) => {
  const notFound = () => errorResponseFromCode('NOT_FOUND', ctx.log, { requestId: ctx.requestId })
  const { id } = await params
  const { data: doc, error } = await ctx.supabase
    .from('document_attachments')
    .select('id, file_name, created_at, page_count, doc_type, admission_state, journal_entry_id, journal_entry_line_id, pages_read_at, read_error, extracted_data, mime_type')
    .eq('id', id)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  // A failed read is thrown with its SQLSTATE: withRouteContext answers it in the canonical envelope.
  if (error) throw dbError(error)
  if (!doc) return notFound()
  const d = doc as {
    id: string
    file_name: string
    created_at: string
    page_count: number | null
    doc_type: string | null
    admission_state: string
    journal_entry_id: string | null
    journal_entry_line_id: string | null
    pages_read_at: string | null
    read_error: string | null
    mime_type?: string | null
    extracted_data: {
      lineItems?: Array<{ description?: string | null; quantity?: number | null; unitPrice?: number | null; lineTotal?: number | null; vatRate?: number | null }>
    } | null
  }

  // The reading, the facts, the links and the agreement are the brain's: outside it the record is the document, its type and its verifikat.
  const brain = isArkivBrainEnabled(ctx.companyId)
  const none = Promise.resolve({ data: null, error: null })
  const noneList = Promise.resolve({ data: [], error: null })
  const [classification, extraction, facts, links, agreement, entry, invoice] = await Promise.all([
    ctx.supabase.from('document_classifications').select('summary, confidence, decided_by, signals, suggested_type, doc_type').eq('document_id', id).eq('is_current', true).maybeSingle(),
    brain ? ctx.supabase.from('document_extractions').select('id, schema_type, pass, payload, review_fields').eq('document_id', id).eq('is_current', true).maybeSingle() : none,
    brain ? ctx.supabase
      .from('company_facts')
      .select(
        'id, company_id, subject_kind, subject_id, predicate, value, value_text, single_valued, valid_from, valid_to, sys_from, sys_to, rank, deprecation_reason, supersedes_id, status, source_kind, source_document_id, source_extraction_id, sources, confidence, rationale, approved_by_user_id, created_at',
      )
      .eq('company_id', ctx.companyId)
      .eq('source_document_id', id)
      .neq('rank', 'deprecated')
      .order('sys_from', { ascending: false })
      .limit(200) : noneList,
    brain ? ctx.supabase.from('document_links').select('id, target_kind, target_id, party_id, agreement_id, asset_id, basis, method').eq('document_id', id).is('retired_at', null) : noneList,
    brain ? ctx.supabase.from('agreements').select('id, title').eq('source_document_id', id).maybeSingle() : none,
    d.journal_entry_id ? ctx.supabase.from('journal_entries').select('id, voucher_series, voucher_number').eq('id', d.journal_entry_id).maybeSingle() : none,
    // The oldest when two name the file: the invoice it was registered as first.
    ctx.supabase
      .from('supplier_invoices')
      .select('id, supplier_invoice_number, arrival_number, is_credit_note')
      .eq('company_id', ctx.companyId)
      .eq('document_id', id)
      .order('created_at', { ascending: true })
      .limit(1),
  ])
  for (const r of [classification, extraction, facts, links, agreement, entry, invoice]) if (r.error) throw dbError(r.error)
  const invoiceRow = ((invoice.data ?? []) as Array<NonNullable<DocumentRecordView['supplier_invoice']>>)[0] ?? null
  // Neither booked nor an invoice yet: still in the inbox, where its kontering is proposed (isOpenInboxItem).
  let inboxItemId: string | null = null
  if (!d.journal_entry_id && !invoiceRow) {
    const waiting = await whereInboxItemOpen(
      ctx.supabase.from('invoice_inbox_items').select('id').eq('company_id', ctx.companyId).eq('document_id', id),
    ).limit(1)
    if (waiting.error) throw dbError(waiting.error)
    inboxItemId = ((waiting.data ?? []) as Array<{ id: string }>)[0]?.id ?? null
  }

  const ext = extraction.data as { id: string; schema_type: string; pass: string; payload: Payload; review_fields: string[] } | null
  const labels = new Map(schemaForType(ext?.schema_type).fields.map((f) => [f.name, f.name]))
  const linkRows = (links.data ?? []) as Array<{
    id: string
    target_kind: string
    target_id: string
    party_id: string | null
    agreement_id: string | null
    asset_id: string | null
    basis: string
    method: string
  }>
  const partyIds = linkRows.filter((l) => l.party_id).map((l) => l.party_id as string)
  const parties = partyIds.length ? await ctx.supabase.from('parties').select('id, display_name').in('id', partyIds) : { data: [], error: null }
  if (parties.error) throw dbError(parties.error)
  const partyName = new Map(((parties.data ?? []) as Array<{ id: string; display_name: string }>).map((p) => [p.id, p.display_name]))
  const factRows = (facts.data ?? []) as FactRow[]
  const e = entry.data as { id: string; voucher_series: string | null; voucher_number: number | null } | null
  // A document tied to a closed or locked period keeps its type on the classification and its pages without a
  // stamp (lib/documents/locked-period.ts): shown typed and read all the same.
  const docType = d.doc_type ?? (isBookedRow(d) ? ((classification.data as { doc_type?: string | null } | null)?.doc_type ?? null) : null)
  const storedPages = !d.pages_read_at && (await hasStoredPages(ctx.supabase, id))
  // The same pins deleteDocument() reads, only for a document the verifikat half of the rule lets go.
  // A failed pin read throws with its SQLSTATE (dbError) and is left to withRouteContext's envelope.
  const pins: DocumentDeletePins | null = canDeleteDocument(d) ? await readDocumentDeletePins(ctx.supabase, ctx.companyId, d.id) : null

  const view: DocumentRecordView = {
    document_id: d.id,
    file_name: d.file_name,
    mime_type: d.mime_type ?? null,
    title: documentTitle({
      docType,
      fileName: d.file_name,
      payload: ext?.payload ?? underlagPayload(d.extracted_data as Record<string, unknown> | null, docType),
      agreementTitle: (agreement.data as { title: string } | null)?.title ?? null,
    }),
    created_at: d.created_at,
    page_count: d.page_count,
    doc_type: docType,
    folder: folderFor(docType, isBookedRow(d)),
    admission_state: d.admission_state,
    read: {
      state: !d.pages_read_at ? (storedPages ? 'read' : 'unread') : d.read_error?.startsWith('partial:') ? 'partial' : d.read_error ? (needsReadOnDemand(d) ? 'unread' : 'skipped') : 'read',
      lane: readLaneFor(d),
    },
    journal_entry: e ? { id: e.id, voucher: formatVoucher(e) } : null,
    supplier_invoice: invoiceRow,
    inbox_href: inboxItemId
      ? isInkorgV2Enabled(ctx.companyId)
        ? `${INKORG_HREF}?${INKORG_FOCUS_QUERY}=${inboxItemId}`
        : LEGACY_INBOX_HREF
      : null,
    deletable: pins != null && offersDocumentDelete(d, pins),
    classification: classification.data ? (classification.data as DocumentRecordView['classification']) : null,
    line_items: (d.extracted_data?.lineItems ?? [])
      .filter((li) => li && typeof li === 'object')
      .map((li) => ({
        description: li.description ?? '',
        quantity: li.quantity ?? null,
        unit_price: li.unitPrice ?? null,
        line_total: li.lineTotal ?? null,
        vat_rate: li.vatRate ?? null,
      })),
    record: ext
      ? {
          extraction_id: ext.id,
          schema_type: ext.schema_type,
          pass: ext.pass,
          review_fields: ext.review_fields,
          fields: Object.entries(ext.payload).map(([name, f]) => ({
            field: name,
            label: labels.get(name) ?? name,
            value: f.normalized ?? f.value ?? null,
            page: f.page,
            quote: f.quote,
            confidence: f.confidence,
            under_review: ext.review_fields.includes(name),
          })),
        }
      : null,
    facts: factRows.map((f) => ({
      fact_id: f.id,
      predicate: f.predicate,
      label: predicateDef(f.predicate)?.label ?? f.predicate,
      value_text: f.value_text,
      valid_from: f.valid_from,
      sys_from: f.sys_from,
      source_kind: f.source_kind,
      superseded_by: f.sys_to != null,
    })),
    links: linkRows.map((l) => ({
      link_id: l.id,
      target_kind: l.target_kind,
      target_id: l.target_id,
      basis: l.basis,
      method: l.method,
      label: l.party_id ? (partyName.get(l.party_id) ?? null) : l.agreement_id ? ((agreement.data as { title: string } | null)?.title ?? null) : null,
      href: l.party_id ? `/parties?party=${l.party_id}` : l.agreement_id ? `/arkiv/avtal/${l.agreement_id}` : l.asset_id ? '/assets' : null,
    })),
    agreement: (agreement.data as { id: string; title: string } | null) ?? null,
  }
  return NextResponse.json({ data: view })
})

