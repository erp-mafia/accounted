/**
 * The type a document list filters on is the type it shows (lib/documents/locked-period.ts), over a real PostgREST
 * and Postgres: two filtered joins of the same table inside a nested or() are PostgREST's to judge. The state is a
 * document whose type was corrected after the period of its verifikat was locked, beside the ones that must stay put.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { listRecords } from '@/lib/arkiv/list-records'
import { listDocumentsPage } from '@/lib/documents/document-actions'
import type { OperationContext } from '@/lib/operations/types'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient() as SupabaseClient

describe('a document list filtered by type, over a real PostgREST', () => {
  let companyId: string
  const nameOf = new Map<string, string>()

  beforeAll(async () => {
    const seed = await seedCompany()
    companyId = seed.companyId
    const entryId = await insertPostedJournalEntry({ userId: seed.userId, companyId, fiscalPeriodId: seed.fiscalPeriodId })
    const { rows: lines } = await getPool().query<{ id: string }>(`SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 LIMIT 1`, [entryId])
    const add = async (name: string, rowType: string | null, booked: boolean | 'by-line', verdict?: string) => {
      const id = randomUUID()
      nameOf.set(id, name)
      await getPool().query(
        `INSERT INTO public.document_attachments
           (id, user_id, company_id, storage_path, file_name, file_size_bytes, mime_type, sha256_hash, admission_state, doc_type, journal_entry_id, journal_entry_line_id)
         VALUES ($1, $2, $3, $4, $5, 2048, 'application/pdf', $6, 'admitted', $7, $8, $9)`,
        [id, seed.userId, companyId, `documents/${seed.userId}/${id}.pdf`, `${name}.pdf`, randomUUID().replace(/-/g, '').repeat(2), rowType, booked === true ? entryId : null, booked === 'by-line' ? lines[0].id : null],
      )
      if (!verdict) return
      // The verdict it had first is kept as history, and must never match.
      for (const [type, current] of [['receipt', false], [verdict, true]] as const) {
        await getPool().query(
          `INSERT INTO public.document_classifications (company_id, document_id, doc_type, confidence, relevance, decided_by, is_current)
           VALUES ($1, $2, $3, 0.8, 'relevant', 'model', $4)`,
          [companyId, id, type, current],
        )
      }
    }
    await add('corrected', 'supplier_invoice', true, 'customer_invoice')
    await add('typed-late', null, true, 'customer_invoice')
    await add('agrees', 'supplier_invoice', true, 'supplier_invoice')
    await add('copy', 'supplier_invoice', true)
    await add('by-line', 'supplier_invoice', 'by-line', 'customer_invoice')
    await add('loose', 'supplier_invoice', false, 'supplier_invoice')
    // Nothing locks the row of a document on no verifikat: its own type is the one it has.
    await add('loose-differs', 'supplier_invoice', false, 'customer_invoice')
    await add('underlag', null, true)
    await add('loose-untyped', null, false)
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [seed.fiscalPeriodId])
  })

  const expected: Array<[string, string[] | null, string[]]> = [
    ['customer_invoice', ['customer_invoice'], ['by-line', 'corrected', 'typed-late']],
    ['supplier_invoices', ['supplier_invoice', 'credit_note'], ['agrees', 'copy', 'loose', 'loose-differs']],
    ['receipt', ['receipt'], []],
    ['untyped', null, ['loose-untyped', 'underlag']],
  ]

  it.each(expected)('the document list: %s', async (_name, types, names) => {
    const out = await listDocumentsPage({ supabase, companyId } as unknown as OperationContext, { types, current_only: 'true' })
    if (!out.ok || out.dryRun) throw new Error(JSON.stringify(out))
    const { documents } = out.data
    expect(documents.map((d) => nameOf.get(d.document_id)).sort()).toEqual(names)
    // What a filtered page shows is what it was filtered on.
    for (const d of documents) expect(types === null ? d.doc_type === null : types.includes(d.doc_type as string), nameOf.get(d.document_id)).toBe(true)
  })

  it.each(expected)('the record list an agent pages through: %s', async (type, types, names) => {
    const { items, total } = await listRecords(supabase, companyId, { type })
    expect(items.map((r) => r.file_name.replace('.pdf', '')).sort()).toEqual(names)
    expect(total).toBe(names.length)
    for (const r of items) expect(types === null ? r.doc_type === null : types.includes(r.doc_type as string), r.file_name).toBe(true)
  })
})
