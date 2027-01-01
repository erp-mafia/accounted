import 'server-only'
import { z } from 'zod'
import { isoDateSchema } from '@/lib/invariants/zod'
import { archiveBankDocument, bankDocumentName, bankRowsSince, bookedRowIds, matchBankItems, toOre, type ArchiveContext } from './bank-row-documents'
import { receivedFileType } from '@/lib/core/documents/file-type'

/**
 * Avanza's contract notes (notor) for the depå rows a sync brought in: the worker read them in
 * the same login (collectDocuments in services/northmill-browser/avanza.mjs), each with the row's
 * date and amount as the statement states them. A buy, sell or dividend gets its nota as underlag.
 * An interest charge has no nota: it gets a screenshot (PNG) of Avanza's transaction list with
 * its row in view, the underlag a person saved by hand before.
 */
const notes = z.object({ documents: z.array(z.object({
  noteId: z.string().regex(/^[A-Za-z0-9_]{1,40}$/),
  accountId: z.string(),
  type: z.string().max(40),
  date: isoDateSchema,
  amount: z.number().finite(),
  currency: z.string().max(10).nullable(),
  description: z.string().max(200),
  pdf: z.base64().optional(),
  png: z.base64().optional(),
}).refine((d) => (d.pdf === undefined) !== (d.png === undefined))).max(60) })

const KIND: Record<string, string> = { BUY: 'köpnota', SELL: 'säljnota', DIVIDEND: 'utdelning', FOREX: 'valutaväxling', FOREIGN_TAX: 'källskatt', INTEREST: 'räntedragning' }
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Archive each nota on the row it belongs to; returns how many rows got one. */
export async function attachAvanzaNotes(ctx: ArchiveContext, cashAccountId: string, report: unknown): Promise<number> {
  const parsed = notes.safeParse(report)
  if (!parsed.success) { ctx.log.warn('avanza notes unreadable'); return 0 }
  // Matched on the statement's own amount: a nota in another currency finds no row and stays out.
  const documents = parsed.data.documents
  if (documents.length === 0) return 0
  const from = documents.reduce((min, d) => (d.date < min ? d.date : min), documents[0].date)
  const rows = await bankRowsSince(ctx.supabase, ctx.companyId, cashAccountId, from)
  const matched = matchBankItems(rows, documents.map((d) => ({ ...d, amountOre: toOre(d.amount), text: d.description })))
  // Underlag for what is still to be reviewed and booked: a booked row is the person's.
  const booked = await bookedRowIds(ctx.supabase, rows.filter((row) => matched.has(row.id)))
  let attached = 0
  for (const row of rows) {
    const note = matched.get(row.id)
    if (!note || row.document_id || booked.has(row.id)) continue
    const kind = KIND[note.type] ?? 'nota'
    if (note.png !== undefined) {
      const png = Buffer.from(note.png, 'base64')
      if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) continue
      if (await archiveBankDocument(ctx, row, {
        key: `avanza-screenshot:${note.accountId}:${note.noteId}`,
        name: bankDocumentName('Avanza', kind, note.date, note.description, 'png'),
        png,
      })) attached++
      continue
    }
    const pdf = Buffer.from(note.pdf!, 'base64')
    if (receivedFileType(pdf, '') !== 'application/pdf') continue
    if (await archiveBankDocument(ctx, row, {
      key: `avanza-note:${note.accountId}:${note.noteId}`,
      name: bankDocumentName('Avanza', kind, note.date, note.description),
      pdf,
    })) attached++
  }
  return attached
}
