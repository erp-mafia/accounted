import { randomUUID } from 'crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { nestedPlans, type PlanNode } from './nested-plans'
import { insertAuthUser, insertFiscalPeriod, insertPostedJournalEntry, seedCompany } from './fixtures'

/**
 * arkiv_document_type_counts and arkiv_document_page: the Dokument tree counts
 * and pages its folders over the whole archive, with the list's filters (no
 * structured archives, admitted or held), newest added first, and its date
 * (the date the inbox read off a receipt or invoice, the upload day
 * otherwise), which the year filter reads. A booked document with
 * no type is a verifikat's underlag, apart from a loose one that awaits its
 * type, and a type set on a document in a closed period counts under that type
 * although the period lock keeps it off the row, whether the row has no type
 * or the one it had before it was corrected. A booked document is dated
 * by its verifikat, not by the upload day. That date is read by key, or, for
 * a large archive, from the company's own entries in one range scan; never
 * from a scan of every company's journal entries (seen 2026-10-26: 13 s, past
 * the statement timeout). A member sees their own company only.
 */
async function insertDocument(p: { userId: string; companyId: string; docType: string | null; mime?: string; createdAt: string; invoiceDate?: string; admission?: string; journalEntryId?: string; journalEntryLineId?: string }): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source, doc_type, admission_state, extracted_data, created_at, journal_entry_id, journal_entry_line_id)
     VALUES ($1, $2, $3, 'f.pdf', $4, 1024, $5, $6, 'file_upload', $7, $8, $9, $10, $11, $12)`,
    [
      id,
      p.userId,
      p.companyId,
      p.mime ?? 'application/pdf',
      `documents/${p.companyId}/${id}.pdf`,
      randomUUID().replace(/-/g, '').padEnd(64, '0'),
      p.docType,
      p.admission ?? 'admitted',
      p.invoiceDate ? JSON.stringify({ invoice: { invoiceDate: p.invoiceDate } }) : null,
      p.createdAt,
      p.journalEntryId ?? null,
      p.journalEntryLineId ?? null,
    ],
  )
  return id
}

/**
 * Scans of journal_entries that could read another company's rows: outside a
 * SubPlan (a lookup by key per document) the scan must be held to the one
 * company the function was called for.
 */
function journalEntryScansAcrossCompanies(node: PlanNode, inSubPlan = false): string[] {
  const lookup = inSubPlan || node['Parent Relationship'] === 'SubPlan'
  const ownCompanyOnly = /company_id = \$\d+/.test(`${node['Index Cond'] ?? ''} ${node['Recheck Cond'] ?? ''} ${node.Filter ?? ''}`)
  const own = node['Relation Name'] === 'journal_entries' && !lookup && !ownCompanyOnly ? [`${node['Node Type']} on journal_entries`] : []
  return [...own, ...(node.Plans ?? []).flatMap((child) => journalEntryScansAcrossCompanies(child, lookup))]
}

describe('arkiv_document_type_counts and arkiv_document_page', () => {
  let userId: string
  let companyId: string
  let fiscalPeriodId: string
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    ;({ userId, companyId, fiscalPeriodId } = await seedCompany())
    const c = { userId, companyId }
    // A receipt uploaded in 2026 but dated 2025: it counts in 2025. Uploaded after the 2026 receipt, so it lists before it.
    ids.receipt2025 = await insertDocument({ ...c, docType: 'receipt', createdAt: '2026-03-05T10:00:00Z', invoiceDate: '2025-12-30' })
    ids.receipt2026 = await insertDocument({ ...c, docType: 'receipt', createdAt: '2026-03-01T10:00:00Z', invoiceDate: '2026-02-28' })
    ids.loan = await insertDocument({ ...c, docType: 'agreement.loan', createdAt: '2026-01-15T10:00:00Z', invoiceDate: '2024-01-01' })
    ids.untyped = await insertDocument({ ...c, docType: null, createdAt: '2026-04-01T10:00:00Z' })
    ids.oddType = await insertDocument({ ...c, docType: 'something_new', createdAt: '2026-05-01T10:00:00Z' })
    ids.held = await insertDocument({ ...c, docType: 'receipt', createdAt: '2026-06-01T10:00:00Z', admission: 'held' })
    ids.bankJson = await insertDocument({ ...c, docType: null, mime: 'application/json', createdAt: '2026-07-01T10:00:00Z' })
  })

  const counts = (year: number | null) =>
    withUserContext(userId, async (client) => {
      const { rows } = await client.query<{ doc_type: string | null; booked: boolean; n: string }>(`SELECT doc_type, booked, n FROM public.arkiv_document_type_counts($1, $2)`, [companyId, year])
      // Keyed as the tree folds it: a type whether booked or not, the untyped by whether a verifikat holds them.
      const out: Record<string, number> = {}
      for (const r of rows) {
        const key = r.doc_type ?? (r.booked ? 'booked' : 'untyped')
        out[key] = (out[key] ?? 0) + Number(r.n)
      }
      return out
    })

  const page = (mode: string, types: string[] | null, year: number | null, offset = 0, limit = 25) =>
    withUserContext(userId, async (client) => {
      const { rows } = await client.query<{ id: string; doc_day: string }>(`SELECT id, doc_day FROM public.arkiv_document_page($1, $2, $3, $4, $5, $6)`, [companyId, mode, types, year, offset, limit])
      return rows
    })

  it('counts every type over the whole archive, held included, structured archives left out', async () => {
    expect(await counts(null)).toEqual({ receipt: 3, 'agreement.loan': 1, untyped: 1, something_new: 1 })
  })

  it('counts a year by the date on the document, the upload day when it has none', async () => {
    expect(await counts(2025)).toEqual({ receipt: 1 })
    // The loan agreement's invoice date is ignored: only receipts and invoices take the inbox's date.
    expect(await counts(2026)).toEqual({ receipt: 2, 'agreement.loan': 1, untyped: 1, something_new: 1 })
  })

  it('pages a folder newest added first, each row with its own date, and the other folder holds any type no folder names', async () => {
    // The receipt dated 2025 was added after the one dated 2026: what came in last comes first, whatever date it carries.
    const receipts = await page('in', ['receipt'], null)
    expect(receipts.map((r) => r.id)).toEqual([ids.held, ids.receipt2025, ids.receipt2026])
    expect(receipts.map((r) => r.doc_day)).toEqual(['2026-06-01', '2025-12-30', '2026-02-28'])
    expect((await page('in', ['receipt'], null, 1, 1)).map((r) => r.id)).toEqual([ids.receipt2025])
    expect((await page('not_in', ['receipt', 'agreement.loan'], null)).map((r) => r.id)).toEqual([ids.oddType])
    expect((await page('untyped', null, null)).map((r) => r.id)).toEqual([ids.untyped])
    expect((await page('in', ['receipt'], 2025)).map((r) => r.id)).toEqual([ids.receipt2025])
  })

  it("tells a booked document with no type (a verifikat's underlag) apart from a loose one, and counts a type the period lock kept off the row", async () => {
    const c = { userId, companyId }
    const openEntry = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, entryDate: '2026-06-01' })
    ids.booked = await insertDocument({ ...c, docType: null, createdAt: '2026-06-02T10:00:00Z', journalEntryId: openEntry })
    // A document linked while its period was open, then the period closed: the row refuses the type, the classification carries it.
    const oldPeriod = await insertFiscalPeriod({ userId, companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31' })
    const oldEntry = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId: oldPeriod, entryDate: '2025-06-01' })
    ids.locked = await insertDocument({ ...c, docType: null, createdAt: '2025-06-02T10:00:00Z', journalEntryId: oldEntry })
    await getPool().query(`UPDATE public.fiscal_periods SET is_closed = true, closed_at = now() WHERE id = $1`, [oldPeriod])
    await expect(getPool().query(`UPDATE public.document_attachments SET doc_type = 'receipt' WHERE id = $1`, [ids.locked])).rejects.toThrow(/locked\/closed fiscal period/)
    await getPool().query(
      `INSERT INTO public.document_classifications (company_id, document_id, doc_type, confidence, relevance, relevance_reason, decided_by, is_current)
       VALUES ($1, $2, 'receipt', 1, 'relevant', '', 'human', true)`,
      [companyId, ids.locked],
    )

    // Uploaded in 2026 as the underlag for a 2024 verifikat: it belongs to 2024, not to the upload year.
    const period2024 = await insertFiscalPeriod({ userId, companyId, name: '2024', periodStart: '2024-01-01', periodEnd: '2024-12-31' })
    const entry2024 = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId: period2024, entryDate: '2024-03-15' })
    ids.booked2024 = await insertDocument({ ...c, docType: null, createdAt: '2026-05-20T10:00:00Z', journalEntryId: entry2024 })

    expect(await counts(null)).toEqual({ receipt: 4, 'agreement.loan': 1, untyped: 1, something_new: 1, booked: 2 })
    expect(await counts(2024)).toEqual({ booked: 1 })
    const bookedPage = await page('booked', null, null)
    expect(bookedPage.map((r) => r.id)).toEqual([ids.booked, ids.booked2024])
    expect(bookedPage.map((r) => r.doc_day)).toEqual(['2026-06-01', '2024-03-15'])
    expect((await page('untyped', null, null)).map((r) => r.id)).toEqual([ids.untyped])
    expect((await page('in', ['receipt'], 2025)).map((r) => r.id)).toEqual([ids.receipt2025, ids.locked])
  })

  it('files a document whose type was corrected after its period closed under the corrected type, not the one the lock kept on the row', async () => {
    const own = await seedCompany()
    const asOwner = <T extends object>(sql: string, params: unknown[]) => withUserContext(own.userId, async (client) => (await client.query<T>(sql, params)).rows)
    const folder = async (type: string, year: number | null = null) =>
      (await asOwner<{ id: string }>(`SELECT id FROM public.arkiv_document_page($1, 'in', ARRAY[$2], $3, 0, 25)`, [own.companyId, type, year])).map((r) => r.id)
    const verdict = (documentId: string, type: string, current = true) =>
      getPool().query(
        `INSERT INTO public.document_classifications (company_id, document_id, doc_type, confidence, relevance, relevance_reason, decided_by, is_current)
         VALUES ($1, $2, $3, 1, 'relevant', '', 'model', $4)`,
        [own.companyId, documentId, type, current],
      )
    const entry = await insertPostedJournalEntry({ userId: own.userId, companyId: own.companyId, fiscalPeriodId: own.fiscalPeriodId, entryDate: '2026-02-10' })
    const c = { userId: own.userId, companyId: own.companyId, docType: 'supplier_invoice', invoiceDate: '2025-11-03' }
    const corrected = await insertDocument({ ...c, createdAt: '2026-03-01T10:00:00Z', journalEntryId: entry })
    // A byte copy made for a second verifikat has a type on its row and no classification.
    const unclassified = await insertDocument({ ...c, createdAt: '2026-03-02T10:00:00Z', journalEntryId: entry })
    const loose = await insertDocument({ ...c, createdAt: '2026-03-03T10:00:00Z' })
    const { rows: lines } = await getPool().query<{ id: string }>(`SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 LIMIT 1`, [entry])
    const byLine = await insertDocument({ ...c, createdAt: '2026-03-04T10:00:00Z', journalEntryLineId: lines[0].id })
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [own.fiscalPeriodId])
    await expect(getPool().query(`UPDATE public.document_attachments SET doc_type = 'customer_invoice' WHERE id = $1`, [corrected])).rejects.toThrow(/locked\/closed fiscal period/)
    await verdict(corrected, 'supplier_invoice', false)
    await verdict(corrected, 'customer_invoice')
    await verdict(byLine, 'customer_invoice')
    // Nothing locks the row of a document on no verifikat: its own type is the one it has.
    await verdict(loose, 'customer_invoice')

    expect(await folder('customer_invoice')).toEqual([byLine, corrected])
    expect(await folder('supplier_invoice')).toEqual([loose, unclassified])
    // Dated by the date read off it, as an invoice is, and counted once.
    expect(await folder('customer_invoice', 2025)).toEqual([byLine, corrected])
    const counts = await asOwner<{ doc_type: string; booked: boolean; n: string }>(`SELECT doc_type, booked, n FROM public.arkiv_document_type_counts($1, NULL) ORDER BY doc_type, booked`, [own.companyId])
    expect(counts).toEqual([
      { doc_type: 'customer_invoice', booked: true, n: '2' },
      { doc_type: 'supplier_invoice', booked: false, n: '1' },
      { doc_type: 'supplier_invoice', booked: true, n: '1' },
    ])
  })

  it('shows a stranger nothing of another company', async () => {
    const stranger = await insertAuthUser()
    const rows = await withUserContext(stranger, async (client) => {
      const a = await client.query(`SELECT * FROM public.arkiv_document_type_counts($1, NULL)`, [companyId])
      const b = await client.query(`SELECT * FROM public.arkiv_document_page($1, 'in', ARRAY['receipt'], NULL, 0, 25)`, [companyId])
      return [...a.rows, ...b.rows]
    })
    expect(rows).toEqual([])
  })

  it('dates a document that names a verifikat line by that verifikat', async () => {
    const period2023 = await insertFiscalPeriod({ userId, companyId, name: '2023', periodStart: '2023-01-01', periodEnd: '2023-12-31' })
    const entry2023 = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId: period2023, entryDate: '2023-09-14' })
    const { rows } = await getPool().query<{ id: string }>(`SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 LIMIT 1`, [entry2023])
    ids.lineLinked = await insertDocument({ userId, companyId, docType: null, createdAt: '2026-08-01T10:00:00Z', journalEntryLineId: rows[0].id })

    expect(await counts(2023)).toEqual({ booked: 1 })
    expect(await page('booked', null, 2023)).toEqual([{ id: ids.lineLinked, doc_day: '2023-09-14' }])
  })

  it("finds the verifikat by key or inside the company, never by a join over every company's journal entries", async () => {
    // The functions run on a generic plan; a plain join there hash-joined a
    // scan of the whole journal_entries table (13 s at 2.27 million
    // rows). A lookup by key is a SubPlan per document; the range scan
    // for a large archive carries the company it was called for.
    const calls: Array<[string, unknown[]]> = [
      ['SELECT * FROM public.arkiv_document_type_counts($1, $2)', [companyId, 2024]],
      [`SELECT * FROM public.arkiv_document_page($1, 'booked', NULL, NULL, 0, 25)`, [companyId]],
    ]
    for (const [sql, params] of calls) {
      const own = (await nestedPlans(userId, sql, params)).filter((p) => p.query.includes('public.document_attachments'))
      expect(own).toHaveLength(1)
      expect(journalEntryScansAcrossCompanies(own[0].plan)).toEqual([])
    }
  })

  it('dates a large archive from one read of the company\'s entries, with the same answer as the lookup by key', async () => {
    // From 2 000 booked documents the verifikat dates come from one range scan
    // of the company's entries instead of a probe per document (prod
    // 2026-11-12: 15 633 probes took 550 ms of a 900 ms call).
    const big = await seedCompany()
    const p2024 = await insertFiscalPeriod({ userId: big.userId, companyId: big.companyId, name: '2024', periodStart: '2024-01-01', periodEnd: '2024-12-31' })
    const p2025 = await insertFiscalPeriod({ userId: big.userId, companyId: big.companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31' })
    const entries = [
      await insertPostedJournalEntry({ userId: big.userId, companyId: big.companyId, fiscalPeriodId: p2024, entryDate: '2024-03-15' }),
      await insertPostedJournalEntry({ userId: big.userId, companyId: big.companyId, fiscalPeriodId: p2025, entryDate: '2025-07-01' }),
      await insertPostedJournalEntry({ userId: big.userId, companyId: big.companyId, fiscalPeriodId: big.fiscalPeriodId, entryDate: '2026-02-10' }),
    ]
    await getPool().query(
      `INSERT INTO public.document_attachments
         (id, user_id, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source, doc_type, admission_state, created_at, journal_entry_id)
       SELECT gen_random_uuid(), $1::uuid, $2::uuid, 'f.pdf', 'application/pdf', 1024, 'documents/' || ($2::uuid)::text || '/' || g || '.pdf',
              md5(g::text) || md5((g + 1)::text), 'file_upload', NULL, 'admitted',
              '2026-08-01T00:00:00Z'::timestamptz + make_interval(secs => g), ($3::uuid[])[1 + g % 3]
       FROM generate_series(1, 2001) g`,
      [big.userId, big.companyId, entries],
    )

    const result = await withUserContext(big.userId, async (client) => {
      const counts = await client.query<{ booked: boolean; n: string }>(`SELECT booked, n FROM public.arkiv_document_type_counts($1, NULL)`, [big.companyId])
      const in2024 = await client.query<{ n: string }>(`SELECT n FROM public.arkiv_document_type_counts($1, 2024)`, [big.companyId])
      const wrong = await client.query<{ n: string }>(
        `SELECT count(*) AS n
         FROM public.arkiv_document_rows($1, true) r
         JOIN public.document_attachments d ON d.id = r.id
         JOIN public.journal_entries e ON e.id = d.journal_entry_id
         WHERE r.doc_day IS DISTINCT FROM to_char(e.entry_date, 'YYYY-MM-DD')`,
        [big.companyId],
      )
      // Newest added first: the last two inserted (g = 2001 and 2000) name the 2024 and the 2026 verifikat.
      const firstPage = await client.query<{ doc_day: string }>(`SELECT doc_day FROM public.arkiv_document_page($1, 'booked', NULL, NULL, 0, 2)`, [big.companyId])
      const lastPage = await client.query<{ doc_day: string }>(`SELECT doc_day FROM public.arkiv_document_page($1, 'booked', NULL, 2024, 666, 5)`, [big.companyId])
      return { counts: counts.rows, in2024: in2024.rows, wrong: wrong.rows[0].n, firstPage: firstPage.rows, lastPage: lastPage.rows }
    })
    expect(result.counts).toEqual([{ booked: true, n: '2001' }])
    expect(result.in2024).toEqual([{ n: '667' }])
    expect(result.wrong).toBe('0')
    expect(result.firstPage).toEqual([{ doc_day: '2024-03-15' }, { doc_day: '2026-02-10' }])
    // 667 documents belong to 2024: the page from offset 666 holds the last one only.
    expect(result.lastPage).toEqual([{ doc_day: '2024-03-15' }])
  }, 60000)
})
