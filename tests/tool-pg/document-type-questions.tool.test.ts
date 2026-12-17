/**
 * The documents a person is asked to type, over a real PostgREST: what Att
 * göra counts is what Granska asks. The filters reach the document through an
 * embed, and the page reads a bounded list, so an archive with more uncertain
 * documents than the bound is the case a mock cannot answer.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn() }))

import { GET } from '@/app/api/arkiv/review/route'
import { requireAuth } from '@/lib/auth/require-auth'
import { getActiveCompanyId } from '@/lib/company/context'
import type { ReviewData } from '@/lib/arkiv/questions'
import { countUnclassifiedDocuments } from '@/lib/worklist/categories'

const supabase = createToolPgClient()
const DAY = 86_400_000

let companyId: string
let userId: string
let recent: string[]
let held: string

async function typed(
  name: string,
  given: { daysOld: number; docType?: string; confidence?: number; relevance?: string; reason?: string | null; admission?: string },
): Promise<string> {
  const id = randomUUID()
  const at = new Date(Date.now() - given.daysOld * DAY).toISOString()
  await getPool().query(
    `INSERT INTO public.document_attachments (id, company_id, user_id, storage_path, file_name, sha256_hash, mime_type, doc_type, admission_state, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'application/pdf', $7, $8, $9)`,
    [id, companyId, userId, `${companyId}/${id}.pdf`, name, `sha-${id}`, given.docType ?? 'other', given.admission ?? 'admitted', at],
  )
  await getPool().query(
    `INSERT INTO public.document_classifications (company_id, document_id, doc_type, confidence, relevance, relevance_reason, decided_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'model', $7)`,
    [companyId, id, given.docType ?? 'other', given.confidence ?? 0.9, given.relevance ?? 'relevant', given.reason ?? null, at],
  )
  return id
}

async function review(): Promise<ReviewData> {
  const response = await GET(new Request('http://localhost/api/arkiv/review'), {} as never)
  expect(response.status).toBe(200)
  return ((await response.json()) as { data: ReviewData }).data
}

beforeAll(async () => {
  ;({ userId, companyId } = await seedCompany())
  vi.stubEnv('ARKIV_BRAIN_COMPANY_IDS', '')
  vi.stubEnv('ARKIV_COMPANY_IDS', companyId)
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: userId, email: 'a@example.com' }, supabase } as never)
  vi.mocked(getActiveCompanyId).mockResolvedValue(companyId)
  // History the model could not name: asked about nowhere, and more of it than the page reads.
  for (let n = 0; n < 230; n++) await typed(`gammalt-${n}.pdf`, { daysOld: 200 })
  recent = [
    await typed('nytt-1.pdf', { daysOld: 3 }),
    await typed('nytt-2.pdf', { daysOld: 2, docType: 'receipt', confidence: 0.4 }),
    await typed('nytt-3.pdf', { daysOld: 1 }),
  ]
  // Typed with confidence: no question.
  await typed('klart.pdf', { daysOld: 1, docType: 'receipt', confidence: 0.95 })
  held = await typed('semester.pdf', { daysOld: 1, relevance: 'ask', reason: 'Ingen koppling till bolaget.', admission: 'held' })
}, 60_000)

describe('documents waiting for a type', () => {
  it('Granska asks about every document Att göra counts, newest first, however large the archive is', async () => {
    await expect(countUnclassifiedDocuments(supabase, companyId)).resolves.toBe(3)
    const { unclassified } = await review()
    expect(unclassified.map((row) => row.document_id)).toEqual([...recent].reverse())
  })

  it('a document held at the door keeps the reason it is held for', async () => {
    const { held: rows } = await review()
    expect(rows).toEqual([expect.objectContaining({ document_id: held, relevance: 'ask', relevance_reason: 'Ingen koppling till bolaget.' })])
  })
})
