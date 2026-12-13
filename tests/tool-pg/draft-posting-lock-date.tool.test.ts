/**
 * The doors that post a saved draft, over a real PostgREST and Postgres: the
 * app's "Bokför" and the v1 commit. Behind the lock date they answer 400
 * PERIOD_LOCKED, as for a new verifikat, and the draft stays a draft. An
 * agent's proposal (gnubok_post_draft_entry) is in post-draft-entry.tool.test.ts,
 * the database's own doors in tests/pg/draft-posting-lock-date.pg.test.ts.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { insertBalancedLines, insertDraftJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { getErrorMessage } from '@/lib/errors/get-error-message'

const session = vi.hoisted(() => ({ userId: '', companyId: '' }))

// The session and the key, on the service role: the owner of the seeded company.
vi.mock('@/lib/auth/require-auth', async () => {
  const { createToolPgClient } = await import('./client')
  return {
    requireAuth: async () => ({ user: { id: session.userId }, supabase: createToolPgClient(), error: null }),
  }
})
vi.mock('@/lib/company/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/context')>()),
  getActiveCompanyId: async () => session.companyId,
}))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const { createToolPgClient } = await import('./client')
  return {
    ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
    createServiceClientNoCookies: () => createToolPgClient(),
    validateApiKey: async () => ({
      userId: session.userId,
      companyId: session.companyId,
      apiKeyId: null,
      apiKeyName: 'Nyckel',
      scopes: ['bookkeeping:write'],
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
      readOnlyCompanyIds: null,
      serviceAccount: null,
    }),
  }
})

import { POST as bokfor } from '@/app/api/bookkeeping/journal-entries/[id]/commit/route'
import { POST as v1Commit } from '@/app/api/v1/companies/[companyId]/journal-entries/[id]/commit/route'

const DAY = '2026-03-31'

/** A draft on DAY in a company whose lock date is `lockedThrough`. */
async function draftThenLockDate(lockedThrough: string): Promise<string> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  Object.assign(session, { userId, companyId })
  const id = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId, entryDate: DAY })
  await insertBalancedLines(id)
  await getPool().query(
    'INSERT INTO public.company_settings (user_id, company_id, vat_registered, bookkeeping_locked_through) VALUES ($1, $2, false, $3)',
    [userId, companyId, lockedThrough],
  )
  return id
}

async function statusOf(id: string): Promise<string> {
  const { rows } = await getPool().query<{ status: string }>('SELECT status FROM public.journal_entries WHERE id = $1', [id])
  return rows[0]!.status
}

const bokforDraft = (id: string) =>
  bokfor(new Request(`http://localhost/api/bookkeeping/journal-entries/${id}/commit`, { method: 'POST' }), {
    params: Promise.resolve({ id }),
  })

const commitOverV1 = (id: string, query = '') =>
  v1Commit(
    new Request(`http://localhost/api/v1/companies/${session.companyId}/journal-entries/${id}/commit${query}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Idempotency-Key': randomUUID() },
    }),
    { params: Promise.resolve({ companyId: session.companyId, id }) },
  )

const DOORS: Array<[door: string, post: (id: string) => Promise<Response>]> = [
  ["the app's Bokför", bokforDraft],
  ['the v1 commit', (id) => commitOverV1(id)],
]

/** The status and the code of an answer. */
async function answer(response: Response) {
  const body = (await response.json()) as { error?: { code?: string } }
  return [response.status, body.error?.code]
}

describe('a draft on the lock date', () => {
  it.each(DOORS)('is refused as a new verifikat on that day is, and stays a draft: %s', async (_door, post) => {
    const id = await draftThenLockDate(DAY)

    expect(await answer(await post(id))).toEqual([400, 'PERIOD_LOCKED'])
    expect(await statusOf(id)).toBe('draft')
  })

  it.each(DOORS)('is posted when the lock date stops the day before: %s', async (_door, post) => {
    const id = await draftThenLockDate('2026-03-30')

    expect((await post(id)).status).toBe(200)
    expect(await statusOf(id)).toBe('posted')
  })

  it('is told which day the books are locked through, in the app', async () => {
    const id = await draftThenLockDate(DAY)

    expect(getErrorMessage(await (await bokforDraft(id)).json(), { context: 'journal_entry' })).toBe('Bokföringen är låst t.o.m. 2026-03-31.')
  })

  it('answers a v1 dry run as it answers the commit', async () => {
    const id = await draftThenLockDate(DAY)

    expect(await answer(await commitOverV1(id, '?dry_run=true'))).toEqual([400, 'PERIOD_LOCKED'])
  })
})
