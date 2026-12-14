import { NextResponse } from 'next/server'
import { reviewSince } from '@/lib/worklist/categories'
import { documentTitle } from '@/lib/arkiv/documents/title'
import type { FieldReviewDocument, ReviewDocument } from '@/lib/arkiv/questions'
import type { Payload } from '@/lib/documents/extract/fields'
import type { CheckFailure } from '@/lib/documents/extract/merge'
import { withRouteContext } from '@/lib/api/with-route-context'
import { isArkivBrainEnabled, isArkivSectionEnabled } from '@/lib/arkiv/flag'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { documentsHeldByOpenExpenseReports } from '@/lib/documents/expense-report-hold'

/**
 * GET /api/arkiv/review
 * The review queues of Arkiv for the active company: documents held at the
 * door ("rör det här bolaget?"), admitted documents whose type the model
 * could not settle, and records with fields a person must confirm (phase 3:
 * the two readings disagreed or a check failed), each with the readings to
 * choose between so a page can ask in one line. The first two work wherever
 * the Dokument section is open; field questions come from the brain. A
 * document on a verifikat is never asked about: the booking already says what
 * it is (2026-09-26: 1 309 of 1 435 "other" documents were booked). 404
 * where neither is on.
 */
export type { ReviewDocument, FieldReviewDocument, FieldQuestion, ReviewData } from '@/lib/arkiv/questions'

export const GET = withRouteContext('arkiv.review', async (_request, ctx) => {
  const brain = isArkivBrainEnabled(ctx.companyId)
  if (!brain && !isArkivSectionEnabled(ctx.companyId)) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const { data: held, error: heldError } = await ctx.supabase
    .from('document_attachments')
    .select('id, file_name, created_at, page_count, doc_type')
    .eq('company_id', ctx.companyId)
    .eq('admission_state', 'held')
    .order('created_at', { ascending: false })
    .limit(100)
  if (heldError) return NextResponse.json({ error: getErrorMessage(heldError) }, { status: 500 })

  const { data: unsure, error: unsureError } = await ctx.supabase
    .from('document_classifications')
    .select('document_id, doc_type, confidence, relevance, relevance_reason, addressed_to, summary, suggested_type')
    .eq('company_id', ctx.companyId)
    .eq('is_current', true)
    .eq('decided_by', 'model')
    .or('relevance.neq.relevant,doc_type.eq.other,confidence.lt.0.6')
    .limit(200)
  if (unsureError) return NextResponse.json({ error: getErrorMessage(unsureError) }, { status: 500 })

  // The receipt of an expense an employee sent in is decided under Utlägg while its report is open: it is asked
  // about in none of the queues here (lib/documents/expense-report-hold.ts). Read once the queues are, and only
  // when one of them holds something; a failed read leaves the queues whole.
  const asked = async (queues: { held: ReviewDocument[]; unclassified: ReviewDocument[]; fields: FieldReviewDocument[] }) => {
    if (queues.held.length + queues.unclassified.length + queues.fields.length === 0) return queues
    const decidedUnderUtlagg = await documentsHeldByOpenExpenseReports(ctx.supabase, ctx.companyId).catch(() => new Set<string>())
    const left = <T extends { document_id: string }>(rows: T[]): T[] => rows.filter((row) => !decidedUnderUtlagg.has(row.document_id))
    return { held: left(queues.held), unclassified: left(queues.unclassified), fields: left(queues.fields) }
  }

  const byDoc = new Map<string, Record<string, unknown>>()
  for (const c of (unsure ?? []) as Array<Record<string, unknown>>) byDoc.set(c.document_id as string, c)

  const heldRows = ((held ?? []) as Array<Record<string, unknown>>).map((d) => toReview(d, byDoc.get(d.id as string)))
  const heldIds = new Set(heldRows.map((r) => r.document_id))
  const unsureIds = [...byDoc.keys()].filter((id) => !heldIds.has(id))
  let unclassifiedRows: ReviewDocument[] = []
  if (unsureIds.length) {
    const { data: docs, error: docsError } = await ctx.supabase
      .from('document_attachments')
      .select('id, file_name, created_at, page_count, doc_type')
      .eq('company_id', ctx.companyId)
      .eq('admission_state', 'admitted')
      .in('id', unsureIds)
      .is('journal_entry_id', null)
      .is('journal_entry_line_id', null)
      .gte('created_at', reviewSince())
      .order('created_at', { ascending: false })
    if (docsError) return NextResponse.json({ error: getErrorMessage(docsError) }, { status: 500 })
    unclassifiedRows = ((docs ?? []) as Array<Record<string, unknown>>).map((d) => toReview(d, byDoc.get(d.id as string))).filter((r) => r.relevance === 'relevant')
  }
  if (!brain) return NextResponse.json({ data: await asked({ held: heldRows, unclassified: unclassifiedRows, fields: [] }) })
  const { data: pending, error: pendingError } = await ctx.supabase
    .from('document_extractions')
    .select('document_id, schema_type, review_fields, payload, validation')
    .eq('company_id', ctx.companyId)
    .eq('is_current', true)
    .not('review_fields', 'eq', '{}')
    .limit(200)
  if (pendingError) return NextResponse.json({ error: getErrorMessage(pendingError) }, { status: 500 })
  let fieldRows: FieldReviewDocument[] = []
  const pendingList = (pending ?? []) as Array<{ document_id: string; schema_type: string; review_fields: string[]; payload: Payload; validation: CheckFailure[] | null }>
  if (pendingList.length) {
    const { data: docs, error: docsError } = await ctx.supabase
      .from('document_attachments')
      .select('id, file_name, created_at, page_count, doc_type')
      .eq('company_id', ctx.companyId)
      .in(
        'id',
        pendingList.map((p) => p.document_id),
      )
      .order('created_at', { ascending: false })
    if (docsError) return NextResponse.json({ error: getErrorMessage(docsError) }, { status: 500 })
    const byId = new Map(pendingList.map((p) => [p.document_id, p]))
    fieldRows = ((docs ?? []) as Array<{ id: string; file_name: string; created_at: string; page_count: number | null; doc_type: string | null }>).map((d) => ({
      document_id: d.id,
      file_name: d.file_name,
      title: documentTitle({ docType: d.doc_type, fileName: d.file_name, payload: byId.get(d.id)?.payload ?? null }),
      created_at: d.created_at,
      page_count: d.page_count,
      doc_type: d.doc_type,
      schema_type: byId.get(d.id)?.schema_type ?? 'generic',
      review_fields: byId.get(d.id)?.review_fields ?? [],
      questions: (byId.get(d.id)?.review_fields ?? []).map((field) => ({
        field,
        check: (byId.get(d.id)?.validation ?? []).find((c) => c.field === field)?.check ?? null,
        readings: byId.get(d.id)?.payload[field]?.readings ?? [],
      })),
    }))
  }
  return NextResponse.json({ data: await asked({ held: heldRows, unclassified: unclassifiedRows, fields: fieldRows }) })
})

function toReview(d: Record<string, unknown>, c: Record<string, unknown> | undefined): ReviewDocument {
  return {
    document_id: d.id as string,
    file_name: d.file_name as string,
    title: documentTitle({ docType: (d.doc_type as string | null) ?? null, fileName: d.file_name as string, payload: null }),
    created_at: d.created_at as string,
    page_count: (d.page_count as number | null) ?? null,
    doc_type: (c?.doc_type as string | undefined) ?? (d.doc_type as string | null) ?? null,
    confidence: (c?.confidence as number | undefined) ?? null,
    relevance: (c?.relevance as string | undefined) ?? null,
    relevance_reason: (c?.relevance_reason as string | undefined) ?? null,
    addressed_to: (c?.addressed_to as string | undefined) ?? null,
    summary: (c?.summary as string | undefined) ?? null,
    suggested_type: (c?.suggested_type as string | undefined) ?? null,
  }
}
