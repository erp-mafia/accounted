/**
 * A received e-invoice as a person reads it: the Peppol document parsed at
 * receipt (peppol_inbound_documents.ubl_json), for the preview of an inbox
 * item or supplier invoice whose only underlag is the XML. The archived XML
 * stays the räkenskapsinformation; this is a reading of it, nothing more.
 *
 * What the view leaves out: the embedded attachments' bytes (an attached PDF
 * is archived as its own document at receipt) and the reader's warnings.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { UNIT_CODES } from '@/lib/invoices/peppol-bis-billing'
import { parseUblJsonDocument, type PeppolInboundDocument, type PeppolInboundLine } from '@/lib/invoices/peppol-inbound-ubl'

export type EInvoiceViewLine = PeppolInboundLine & {
  /** The unit as the app's own invoices write it ('st', 'tim'), else the document's UN/ECE code. */
  unit: string | null
}

export type EInvoiceView = Omit<PeppolInboundDocument, 'attachments' | 'warnings' | 'customizationId' | 'profileId' | 'lines'> & {
  lines: EInvoiceViewLine[]
  attachments: Array<{ filename: string | null; description: string | null }>
}

// UN/ECE Rec 20, read back to the units the app's own e-invoices send.
// C62 ("one") and H87 ("piece") are the other codes a count arrives under.
const UNIT_BY_CODE: Record<string, string> = {
  ...Object.fromEntries(Object.entries(UNIT_CODES).map(([unit, code]) => [code, unit])),
  C62: 'st',
  H87: 'st',
}

export function toEInvoiceView(document: PeppolInboundDocument): EInvoiceView {
  const { attachments, warnings: _warnings, customizationId: _customizationId, profileId: _profileId, lines, ...rest } = document
  return {
    ...rest,
    lines: lines.map((line) => ({
      ...line,
      unit: line.unitCode ? (UNIT_BY_CODE[line.unitCode.toUpperCase()] ?? line.unitCode) : null,
    })),
    attachments: attachments.map((attachment) => ({ filename: attachment.filename, description: attachment.description })),
  }
}

/**
 * The e-invoice whose archived XML is `documentId`, or null when the
 * document is not one (an uploaded XML, a document of another company) or
 * the stored message cannot be read.
 */
export async function loadEInvoiceView(
  supabase: SupabaseClient,
  companyId: string,
  documentId: string,
): Promise<EInvoiceView | null> {
  const { data, error } = await supabase
    .from('peppol_inbound_documents')
    .select('ubl_json')
    .eq('company_id', companyId)
    .eq('xml_document_id', documentId)
    .order('received_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`e-invoice read failed: ${error.message}`)
  const ubl = (data as { ubl_json?: unknown } | null)?.ubl_json
  const document = ubl ? parseUblJsonDocument(ubl) : null
  return document ? toEInvoiceView(document) : null
}
