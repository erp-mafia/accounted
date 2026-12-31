import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { seedCompany, insertPostedJournalEntry, insertTransaction } from './fixtures'

/**
 * A file of 0 bytes is no underlag of the verifikat it sits on.
 *
 * An import from another system could store a file that came without content.
 * The document stays on its verifikat, but every missing-underlag surface
 * counted the verifikat as backed by it. All three reach the same verdict:
 * verifikat_without_documents, list_verifikat_missing_underlag and
 * transactions_without_documents.
 */
describe('an empty file backs no verifikat', () => {
  let userId: string
  let companyId: string
  let fiscalPeriodId: string
  let voucher = 0

  const entry = async (sourceType: 'manual' | 'import' = 'manual') => {
    voucher += 1
    const day = `2026-05-${String(voucher).padStart(2, '0')}`
    const id = await insertPostedJournalEntry({
      userId,
      companyId,
      fiscalPeriodId,
      voucherNumber: voucher,
      entryDate: day,
      description: `Verifikat ${voucher}`,
      sourceType,
      lines: [
        { accountNumber: '6110', debitAmount: voucher * 100, creditAmount: 0 },
        { accountNumber: '1930', debitAmount: 0, creditAmount: voucher * 100 },
      ],
    })
    await insertTransaction({ userId, companyId, journalEntryId: id, date: day, amount: -voucher * 100 })
    return id
  }

  const file = async (journalEntryId: string, bytes: number | null) => {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.document_attachments
         (id, user_id, company_id, journal_entry_id, file_name, mime_type,
          file_size_bytes, storage_path, sha256_hash, upload_source, is_current_version)
       VALUES ($1, $2, $3, $4, 'underlag.bin', 'application/octet-stream', $5, $6, $7, 'api', true)`,
      [id, userId, companyId, journalEntryId, bytes, `documents/${companyId}/${id}.bin`, id.replace(/-/g, '').padEnd(64, '0')],
    )
  }

  // Missing: only an empty file. The imported one is asked for on request only.
  let emptyOnly: string
  let importedEmpty: string
  // Backed: a file with content beside the empty one, or one whose size is not known.
  let besideContent: string
  let sizeUnknown: string

  beforeAll(async () => {
    const seeded = await seedCompany()
    userId = seeded.userId
    companyId = seeded.companyId
    fiscalPeriodId = seeded.fiscalPeriodId

    emptyOnly = await entry()
    await file(emptyOnly, 0)
    importedEmpty = await entry('import')
    await file(importedEmpty, 0)
    besideContent = await entry()
    await file(besideContent, 0)
    await file(besideContent, 1024)
    sizeUnknown = await entry()
    await file(sizeUnknown, null)
  })

  type Answer = { ok: boolean; verifikat?: { journal_entry_id: string }[]; transactions?: { journal_entry_id: string }[]; ids?: string[] }
  const surfaces = {
    badge: `SELECT public.verifikat_without_documents($1, NULL, 0, 100, 0, p_include_imported => $2) AS r`,
    list: `SELECT public.list_verifikat_missing_underlag($1, p_limit => 1000, p_include_imported => $2) AS r`,
    'bank rows': `SELECT public.transactions_without_documents($1, NULL, 100, 0, p_include_imported => $2) AS r`,
  }

  it.each(Object.entries(surfaces))('the %s names the verifikat with only an empty file', async (_surface, sql) => {
    const missing = async (includeImported: boolean) => {
      const { rows } = await getPool().query<{ r: Answer }>(sql, [companyId, includeImported])
      const answer = rows[0].r
      expect(answer.ok).toBe(true)
      return (answer.ids ?? (answer.verifikat ?? answer.transactions ?? []).map((row) => row.journal_entry_id)).sort()
    }
    expect(await missing(false)).toEqual([emptyOnly])
    expect(await missing(true)).toEqual([emptyOnly, importedEmpty].sort())
  })
})
