import { randomUUID } from 'crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, seedCompany } from './fixtures'

/**
 * The command palette's document search (search_documents_by_reading,
 * 20261216164500 and the two indexes after it): a company's documents by the
 * file name, the seller and the invoice number read off them, or by their
 * read total; newest first; only for a member of the company.
 */
interface Row {
  id: string
  file_name: string
  supplier_name: string | null
  invoice_number: string | null
  total: string | null
}

async function insertDocument(
  userId: string,
  companyId: string,
  fileName: string,
  reading: Record<string, unknown> | null,
  options: { createdAt?: string; mimeType?: string; admission?: 'admitted' | 'held' } = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source, extracted_data, created_at, admission_state)
     VALUES ($1, $2, $3, $4, $5, 1024, $6, $7, 'file_upload', $8, $9, $10)`,
    [
      id,
      userId,
      companyId,
      fileName,
      options.mimeType ?? 'application/pdf',
      `documents/${companyId}/${id}.pdf`,
      randomUUID().replace(/-/g, '').padEnd(64, '0'),
      reading ? JSON.stringify(reading) : null,
      options.createdAt ?? new Date().toISOString(),
      options.admission ?? 'admitted',
    ],
  )
  return id
}

const reading = (seller: string, invoiceNumber: string, total: number) => ({
  supplier: { name: seller },
  invoice: { invoiceNumber, invoiceDate: '2026-11-02', currency: 'SEK' },
  totals: { total },
  lineItems: [{ description: 'Skruv', quantity: 1, unitPrice: total, lineTotal: total }],
})

describe('search_documents_by_reading', () => {
  let userId: string
  let companyId: string
  let otherCompanyId: string
  let strangerId: string
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    ;({ userId, companyId } = await seedCompany())
    ;({ companyId: otherCompanyId } = await seedCompany())
    strangerId = await insertAuthUser()
    ids.older = await insertDocument(userId, companyId, 'IMG_7485.jpg', reading('Bauhaus Sverige AB', '215066768', 1250.5), {
      createdAt: '2026-10-01T10:00:00Z',
    })
    ids.newer = await insertDocument(userId, companyId, 'kvitto-bauhaus.pdf', reading('Bauhaus Sverige AB', '9001', 99), {
      createdAt: '2026-11-01T10:00:00Z',
    })
    ids.held = await insertDocument(userId, companyId, 'hyresavtal.pdf', null, { admission: 'held' })
    ids.structured = await insertDocument(userId, companyId, 'bauhaus-bank.json', reading('Bauhaus Sverige AB', '1', 1), {
      mimeType: 'application/json',
    })
    ids.unread = await insertDocument(userId, companyId, 'scan.pdf', null)
    ids.other = await insertDocument(userId, otherCompanyId, 'bauhaus.pdf', reading('Bauhaus Sverige AB', '215066768', 1250.5))
  })

  const search = (who: string, company: string, pattern: string | null, amount: number | null, limit = 10) =>
    withUserContext(who, async (client) => {
      const { rows } = await client.query<Row>(
        `SELECT id, file_name, supplier_name, invoice_number, total::text FROM public.search_documents_by_reading($1, $2, $3, $4)`,
        [company, pattern, amount, limit],
      )
      return rows
    })

  it("finds the company's documents by the seller read off them, newest first, and never another company's", async () => {
    const rows = await search(userId, companyId, '%bauhaus%', null)
    expect(rows.map((r) => r.id)).toEqual([ids.newer, ids.older])
    expect(rows[1]).toMatchObject({ supplier_name: 'Bauhaus Sverige AB', invoice_number: '215066768', total: '1250.5' })
  })

  it('finds a document by its file name, whatever the case, and by its invoice number', async () => {
    expect((await search(userId, companyId, '%img_7485%', null)).map((r) => r.id)).toEqual([ids.older])
    expect((await search(userId, companyId, '%5066%', null)).map((r) => r.id)).toEqual([ids.older])
    // Held documents are listed as Arkiv lists them; a structured archive (a bank JSON) is not a document here.
    expect((await search(userId, companyId, '%hyresavtal%', null)).map((r) => r.id)).toEqual([ids.held])
    expect(await search(userId, companyId, '%bank.json%', null)).toEqual([])
  })

  it('finds a document by its read total to the öre, however the amount is written', async () => {
    expect((await search(userId, companyId, null, 1250.5)).map((r) => r.id)).toEqual([ids.older])
    expect((await search(userId, companyId, null, 1250.5)).map((r) => r.id)).toEqual(
      (await search(userId, companyId, null, Number('1250.50'))).map((r) => r.id),
    )
    expect(await search(userId, companyId, null, 1250)).toEqual([])
  })

  it('answers the word first, then the amount, each capped', async () => {
    const rows = await search(userId, companyId, '%bauhaus%', 1250.5, 1)
    expect(rows.map((r) => r.id)).toEqual([ids.newer, ids.older])
  })

  it('refuses a caller who is not a member of the company', async () => {
    await expect(search(strangerId, companyId, '%bauhaus%', null)).rejects.toThrow(/not a member/)
  })

  it('serves the word from the trigram index over document_search_text and the amount from the total index', async () => {
    const { rows } = await getPool().query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'document_attachments'
         AND indexname IN ('idx_document_attachments_search_text', 'idx_document_attachments_read_total') ORDER BY indexname`,
    )
    expect(rows.map((r) => r.indexname)).toEqual(['idx_document_attachments_read_total', 'idx_document_attachments_search_text'])
    // The opclass is printed with its schema only where extensions is off the search path.
    expect(rows[1].indexdef).toMatch(/gin \(document_search_text\(file_name, extracted_data\) (extensions\.)?gin_trgm_ops\)/)
    expect(rows[0].indexdef).toContain("(company_id, ((extracted_data #> '{totals,total}'::text[])))")
  })
})
