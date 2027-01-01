import type { SupabaseClient } from '@supabase/supabase-js'
import { isArkivBrainEnabled } from '@/lib/arkiv/flag'
import { ofLiveCompanies } from '@/lib/company/live-company'
import { enqueueDocumentJob } from '@/lib/documents/jobs/queue'
import { createLogger } from '@/lib/logger'
import { correctVerdictType } from './classify'
import { UNDERLAG_DOC_TYPES } from './taxonomy'

const log = createLogger('documents/classify/issued-copies')

export interface IssuedCopySummary {
  /** Copies of the companies' own invoices found with a purchase's type. */
  found: number
  retyped: number
  /** Left as they were: a read or write failed or the time was up (tried again the next lap), or a person typed it meanwhile. */
  left: number
}

/** How many parts the deliveries are read in, one part a run: by the first byte of their id, which is random. */
export const ISSUED_COPY_SLICES = 256
/** How often the classify cron runs (vercel.json), so that each run takes the part after the last one's: a lap is 21 hours. */
const RUN_EVERY_MS = 5 * 60_000

/**
 * Gives the archived copy of an invoice the company issued its right type, customer_invoice, where a model verdict
 * from before classifyDocument asked for it says it is a purchase (a supplier invoice, a credit note, a receipt).
 * Those copies stood among the supplier invoices in Dokument. At most `limit` a run, and no model is asked: the
 * invoice that holds the copy says what it is. A corrected verdict no longer matches. A person's verdict is left
 * alone, and so are an archived company's documents (lib/company/live-company.ts).
 *
 * The read starts from the deliveries, whose documents and verdicts are found by key. Started from the verdicts it
 * would look through the deliveries once per purchase in every company: they have no index on the document. A run
 * reads one part of the deliveries (ISSUED_COPY_SLICES), chosen by the clock: when few copies are wrong, a read of
 * all of them goes through every delivery there is before it has `limit`, and runs into the statement timeout.
 *
 * No copy is started at or after `deadlineAt` (epoch ms). On the service role: invoice_deliveries shows a member only
 * the deliveries they sent.
 */
export async function retypeIssuedInvoiceCopies(serviceRole: SupabaseClient, limit: number, now: number, deadlineAt: number): Promise<IssuedCopySummary> {
  const summary: IssuedCopySummary = { found: 0, retyped: 0, left: 0 }
  if (limit <= 0) return summary
  const slice = (Math.floor(now / RUN_EVERY_MS) % ISSUED_COPY_SLICES).toString(16).padStart(2, '0')
  const verdict = 'document_attachments.document_classifications'
  const { data, error } = await ofLiveCompanies(
    serviceRole
      .from('invoice_deliveries')
      .select('document_attachment_id, company_id, companies!inner(archived_at), invoices!inner(document_type), document_attachments!inner(document_classifications!inner(id))'),
  )
    .gte('id', `${slice}000000-0000-0000-0000-000000000000`)
    .lte('id', `${slice}ffffff-ffff-ffff-ffff-ffffffffffff`)
    .not('document_attachment_id', 'is', null)
    .eq('invoices.document_type', 'invoice')
    .eq(`${verdict}.is_current`, true)
    .eq(`${verdict}.decided_by`, 'model')
    .in(`${verdict}.doc_type`, [...UNDERLAG_DOC_TYPES])
    .order('id', { ascending: true })
    .limit(limit)
  if (error) throw new Error(`issued copies fetch failed: ${error.message}`)
  const rows = (data ?? []) as unknown as Array<{ document_attachment_id: string; company_id: string }>
  // An invoice sent again holds the same copy on a second delivery.
  const companyOf = new Map(rows.map((r) => [r.document_attachment_id, r.company_id]))
  summary.found = companyOf.size
  for (const [documentId, companyId] of companyOf) {
    if (Date.now() >= deadlineAt) {
      summary.left = summary.found - summary.retyped
      break
    }
    const out = await correctVerdictType(serviceRole, documentId, 'customer_invoice', 'issued_copy')
    if (out.status !== 'classified') {
      summary.left++
      log.warn('issued copy not retyped', { doc: documentId, reason: out.reason })
      continue
    }
    summary.retyped++
    // The brain read it as a purchase: it reads it again as what it is, as after a person's correction (set-type.ts).
    if (out.admission !== 'admitted' || !isArkivBrainEnabled(companyId)) continue
    try {
      await enqueueDocumentJob(serviceRole, companyId, documentId, 'extract')
    } catch (err) {
      log.warn('extraction of a retyped copy not queued', { doc: documentId, reason: err instanceof Error ? err.message : String(err) })
    }
  }
  return summary
}
