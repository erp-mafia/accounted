/**
 * Reading a whole räkenskapsår over the v1 API, against a real PostgREST and
 * Postgres: GET /journal-entries?include=lines carries every line GET /{id}
 * carries, and GET /documents?fiscal_period_id= lists the underlag of that
 * year's verifikat, by the verifikat's year and never by the upload date or
 * another company's period. Both are embeds the unit tests can only assert
 * the shape of; here PostgREST resolves them.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { insertDraftJournalEntry, insertFiscalPeriod, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

const session = vi.hoisted(() => ({ userId: '', companyId: '' }))

// The key, on the service role: the owner of the seeded company.
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const { createToolPgClient } = await import('./client')
  return {
    ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
    createServiceClientNoCookies: () => createToolPgClient(),
    validateApiKey: async () => ({
      userId: session.userId,
      companyId: session.companyId,
      apiKeyId: null,
      apiKeyName: 'Revision',
      scopes: ['reports:read', 'documents:read'],
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      serviceAccount: null,
    }),
  }
})

import { GET as listEntries } from '@/app/api/v1/companies/[companyId]/journal-entries/route'
import { GET as getEntry } from '@/app/api/v1/companies/[companyId]/journal-entries/[id]/route'
import { GET as listDocuments } from '@/app/api/v1/companies/[companyId]/documents/route'

let year2025: string
let year2026: string
let entry2025: string
let entry2026: string
let doc2025: string
let doc2026: string
let otherCompanyYear: string

async function document(companyId: string, userId: string, journalEntryId: string | null, createdAt: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments (id, company_id, user_id, storage_path, file_name, sha256_hash, mime_type, journal_entry_id, created_at)
     VALUES ($1, $2, $3, $4, 'kvitto.pdf', $5, 'application/pdf', $6, $7)`,
    [id, companyId, userId, `${companyId}/${id}.pdf`, `sha-${id}`, journalEntryId, createdAt],
  )
  return id
}

function request(path: string): Request {
  return new Request(`http://localhost/api/v1/companies/${session.companyId}/${path}`, {
    headers: { Authorization: 'Bearer test-fixture-not-a-real-key' },
  })
}

const companyParams = () => ({ params: Promise.resolve({ companyId: session.companyId }) })

beforeAll(async () => {
  const seeded = await seedCompany()
  Object.assign(session, { userId: seeded.userId, companyId: seeded.companyId })
  year2026 = seeded.fiscalPeriodId
  year2025 = await insertFiscalPeriod({
    userId: seeded.userId,
    companyId: seeded.companyId,
    name: '2025',
    periodStart: '2025-01-01',
    periodEnd: '2025-12-31',
  })
  entry2025 = await insertPostedJournalEntry({
    userId: seeded.userId,
    companyId: seeded.companyId,
    fiscalPeriodId: year2025,
    entryDate: '2025-12-30',
    voucherNumber: 1,
    description: 'Konsultarvode december',
    lines: [
      { accountNumber: '1510', debitAmount: 12500, creditAmount: 0, sortOrder: 0 },
      { accountNumber: '3011', debitAmount: 0, creditAmount: 10000, sortOrder: 1, dimensions: { '1': 'KS01', '20': 'SYD' }, lineDescription: 'Arvode' },
      { accountNumber: '2611', debitAmount: 0, creditAmount: 2500, sortOrder: 2 },
    ],
  })
  entry2026 = await insertPostedJournalEntry({
    userId: seeded.userId,
    companyId: seeded.companyId,
    fiscalPeriodId: year2026,
    entryDate: '2026-02-03',
    voucherNumber: 1,
  })
  // The underlag of the 2025 verifikat arrives after the year end: it is still 2025's.
  doc2025 = await document(seeded.companyId, seeded.userId, entry2025, '2026-01-20T09:00:00Z')
  doc2026 = await document(seeded.companyId, seeded.userId, entry2026, '2026-02-03T09:00:00Z')
  await document(seeded.companyId, seeded.userId, null, '2025-11-01T09:00:00Z')
  // A cancelled draft is no verifikat: its document is in no year.
  const cancelled2025 = await insertDraftJournalEntry({
    userId: seeded.userId,
    companyId: seeded.companyId,
    fiscalPeriodId: year2025,
    entryDate: '2025-12-15',
    status: 'cancelled',
  })
  await document(seeded.companyId, seeded.userId, cancelled2025, '2025-12-15T09:00:00Z')

  const other = await seedCompany()
  otherCompanyYear = other.fiscalPeriodId
  const otherEntry = await insertPostedJournalEntry({
    userId: other.userId,
    companyId: other.companyId,
    fiscalPeriodId: other.fiscalPeriodId,
    voucherNumber: 1,
  })
  await document(other.companyId, other.userId, otherEntry, '2026-06-01T09:00:00Z')
})

describe('GET /journal-entries?include=lines over PostgREST', () => {
  it('carries every line GET /{id} carries, in sort_order, for the entries of the asked year only', async () => {
    const res = await listEntries(request(`journal-entries?fiscal_period_id=${year2025}&include=lines`), companyParams())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.map((e: { id: string }) => e.id)).toEqual([entry2025])
    const [listed] = body.data
    expect(listed.lines.map((l: { account_number: string }) => l.account_number)).toEqual(['1510', '3011', '2611'])

    const detailRes = await getEntry(request(`journal-entries/${entry2025}`), {
      params: Promise.resolve({ companyId: session.companyId, id: entry2025 }),
    })
    const detail = await detailRes.json()
    const bySortOrder = [...detail.data.lines].sort((a: { sort_order: number }, b: { sort_order: number }) => a.sort_order - b.sort_order)
    expect(listed.lines).toEqual(bySortOrder)
    expect(listed.lines[1]).toMatchObject({ dimensions: { '1': 'KS01', '20': 'SYD' }, cost_center: 'KS01', line_description: 'Arvode' })
  })

  it('gives each verifikat of a page its own lines', async () => {
    const { data } = await (await listEntries(request('journal-entries?include=lines'), companyParams())).json()
    expect(data.map((e: { id: string }) => e.id).sort()).toEqual([entry2025, entry2026].sort())
    for (const listed of data) {
      const detail = await (await getEntry(request(`journal-entries/${listed.id}`), {
        params: Promise.resolve({ companyId: session.companyId, id: listed.id }),
      })).json()
      const ids = (lines: Array<{ id: string }>) => lines.map((l) => l.id).sort()
      expect(listed.lines.length).toBeGreaterThan(0)
      expect(ids(listed.lines)).toEqual(ids(detail.data.lines))
    }
  })

  it('without include stays the header only', async () => {
    const body = await (await listEntries(request(`journal-entries?fiscal_period_id=${year2025}`), companyParams())).json()
    expect(body.data).toHaveLength(1)
    expect(body.data[0]).not.toHaveProperty('lines')
  })
})

describe('GET /documents?fiscal_period_id= over PostgREST', () => {
  const ids = async (query: string) => {
    const res = await listDocuments(request(`documents?${query}`), companyParams())
    expect(res.status).toBe(200)
    return (await res.json()).data.documents.map((d: { document_id: string }) => d.document_id)
  }

  it('lists the underlag of the year\'s verifikat by the verifikat\'s year, not the upload date, and not a cancelled draft\'s', async () => {
    expect(await ids(`fiscal_period_id=${year2025}`)).toEqual([doc2025])
    expect(await ids(`fiscal_period_id=${year2026}`)).toEqual([doc2026])
  })

  it('an unlinked document is in no year, and another company\'s year lists nothing', async () => {
    expect(await ids(`fiscal_period_id=${year2025}&linked=false`)).toEqual([])
    expect(await ids(`fiscal_period_id=${otherCompanyYear}`)).toEqual([])
  })

  it('the list without the filter still holds every document of the company', async () => {
    expect(await ids('')).toHaveLength(4)
  })
})
