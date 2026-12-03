/**
 * The agent's door to a wrongly linked underlag, on real Postgres: a receipt
 * on the wrong posted verifikat, whose right verifikat already holds a copy
 * of the same bytes (an agent linked it there with copy: true). The agent
 * stages gnubok_strike_document_link, a person approves it as in the app, and
 * the real enforce_document_link_strike takes the strike from the service
 * role in the approver's name: struck once, with who, when and why, the copy
 * named, nothing moved and nothing new stored.
 *
 * Staging writes nothing to the document; no key approves it, whatever it
 * holds: the strike stays staged until a person approves it in the app, and
 * the struck document stays on its verifikat, never deletable; an approval
 * after the period was locked is refused and strikes nothing; a second
 * strike is refused when it is
 * staged; and an approval after a correction carried the document on to the
 * correction strikes nothing there, also when the correction lands between
 * the copy and the strike: the strike holds to the verifikat the card named.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts).
 */
import { randomUUID } from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { eventBus } from '@/lib/events/bus'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { PendingOperation } from '@/types'
import { insertAuthUser, insertCompanyMember, insertPostedJournalEntry, seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({
  rest: null as PgRest | null,
  /** Runs before a request reaches PostgREST: how a test acts between two of the app's own requests. */
  before: null as ((url: string, init?: RequestInit) => Promise<void>) | null,
}))

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  shim.rest ??= createPgRest({ role: 'service_role' })
  return {
    ...actual,
    createServiceRoleClient: (_url: string, _key: string, options?: Parameters<typeof actual.createServiceRoleClient>[2]) =>
      actual.createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
        ...options,
        global: {
          ...options?.global,
          fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
            await shim.before?.(String(input), init)
            return shim.rest!.fetch(input, init)
          }) as typeof fetch,
        },
        realtime: { transport: UnusedRealtimeTransport as never },
      }),
  }
})
vi.mock('@/lib/supabase/server', async (importOriginal) => {
  const serviceClient = await import('@/lib/supabase/service-client')
  return {
    ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
    createServiceClient: () => serviceClient.createServiceRoleClient('', ''),
    createClient: async () => {
      throw new Error('pg-real: no request scope (cookie session) in this test')
    },
  }
})

const strikeTool = () => {
  const found = tools.find((candidate) => candidate.name === 'gnubok_strike_document_link')
  if (!found) throw new Error('no tool gnubok_strike_document_link')
  return found
}

function makeHash(): string {
  return randomUUID().replace(/-/g, '').padEnd(64, '0')
}

async function attach(userId: string, companyId: string, journalEntryId: string, sha256: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, journal_entry_id, file_name, mime_type,
        file_size_bytes, storage_path, sha256_hash, upload_source)
     VALUES ($1, $2, $3, $4, 'kvitto.pdf', 'application/pdf', 1024, $5, $6, 'file_upload')`,
    [id, userId, companyId, journalEntryId, `documents/${companyId}/${id}.pdf`, sha256],
  )
  return id
}

interface Seed {
  userId: string
  companyId: string
  fiscalPeriodId: string
  /** The verifikat the receipt was linked to by mistake. */
  wrongEntry: string
  /** The verifikat the receipt belongs to; it already holds a copy. */
  rightEntry: string
  receipt: string
  copy: string
  supabase: ReturnType<typeof createServiceClientNoCookies>
}

async function seed(): Promise<Seed> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const wrongEntry = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, voucherNumber: 36, entryDate: '2026-11-02' })
  const rightEntry = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, voucherNumber: 37, entryDate: '2026-11-03' })
  const bytes = makeHash()
  const receipt = await attach(userId, companyId, wrongEntry, bytes)
  // The wrong verifikat's own underlag, added beside the receipt.
  await attach(userId, companyId, wrongEntry, makeHash())
  const copy = await attach(userId, companyId, rightEntry, bytes)
  return { userId, companyId, fiscalPeriodId, wrongEntry, rightEntry, receipt, copy, supabase: createServiceClientNoCookies() }
}

async function stage(s: Seed, documentId: string): Promise<PendingOperation> {
  const staged = (await strikeTool().execute(
    { document_id: documentId, journal_entry_id: s.rightEntry, reason: 'Kvittot hör till A37, inte A36.', __keyScopes: [] } as never,
    s.companyId,
    s.userId,
    s.supabase as never,
    { type: 'api_key' } as never,
  )) as { operation_id: string }
  const { rows } = await getPool().query(`SELECT * FROM public.pending_operations WHERE id = $1`, [staged.operation_id])
  return rows[0] as PendingOperation
}

const approve = (s: Seed, op: PendingOperation, approverId: string = s.userId) =>
  runWithActor({ type: 'user' }, () =>
    commitPendingOperation(s.supabase, approverId, s.companyId, op, { commitMethod: 'user_accept', actor: { type: 'user' } }),
  )

/**
 * The wrong verifikat is corrected: storno and a correction, and the
 * correction takes the original's underlag with it. Returns the correction.
 */
async function carryOnToCorrection(s: Seed): Promise<string> {
  const correction = await insertPostedJournalEntry({
    userId: s.userId,
    companyId: s.companyId,
    fiscalPeriodId: s.fiscalPeriodId,
    voucherNumber: 40,
    entryDate: '2026-11-04',
  })
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`SET LOCAL session_replication_role = replica`)
    await client.query(`UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1`, [s.wrongEntry])
    await client.query(`UPDATE public.journal_entries SET correction_of_id = $1 WHERE id = $2`, [s.wrongEntry, correction])
    await client.query('COMMIT')
  } finally {
    client.release()
  }
  await getPool().query(`SELECT public.relink_documents_to_correction($1, $2, $3)`, [s.userId, s.wrongEntry, correction])
  return correction
}

async function documentRow(id: string) {
  const { rows } = await getPool().query<{
    journal_entry_id: string
    link_struck_at: Date | null
    link_struck_by: string | null
    link_struck_reason: string | null
    link_struck_copy_id: string | null
  }>(
    `SELECT journal_entry_id::text, link_struck_at, link_struck_by::text, link_struck_reason, link_struck_copy_id::text
       FROM public.document_attachments WHERE id = $1`,
    [id],
  )
  return rows[0]!
}

const documentCount = async (companyId: string) =>
  Number((await getPool().query(`SELECT count(*) FROM public.document_attachments WHERE company_id = $1`, [companyId])).rows[0].count)

beforeEach(() => {
  vi.stubEnv('POSTING_EVENTS', '')
  eventBus.clear()
})

afterEach(() => {
  shim.before = null
  vi.unstubAllEnvs()
  eventBus.clear()
  expect(shim.rest?.unsupported.splice(0) ?? []).toEqual([])
})

describe('gnubok_strike_document_link', () => {
  it('stages the strike, and the approval strikes it in the approver\'s name with the copy already there', { timeout: 90_000 }, async () => {
    const s = await seed()
    // Another member approves what the agent staged in the first member's name.
    const approver = await insertAuthUser()
    await insertCompanyMember({ companyId: s.companyId, userId: approver })
    const documentsBefore = await documentCount(s.companyId)

    const op = await stage(s, s.receipt)
    expect(op).toMatchObject({ operation_type: 'strike_document_link', risk_level: 'high', status: 'pending' })
    expect(op.title).toBe('Stryk underlag på A36, kopia till A37')
    // Staging wrote nothing to the document.
    expect((await documentRow(s.receipt)).link_struck_at).toBeNull()

    const approved = await approve(s, op, approver)
    expect(approved.status, JSON.stringify(approved)).toBe('committed')

    const struck = await documentRow(s.receipt)
    expect(struck).toMatchObject({
      journal_entry_id: s.wrongEntry,
      link_struck_by: approver,
      link_struck_reason: 'Kvittot hör till A37, inte A36.',
      link_struck_copy_id: s.copy,
    })
    expect(struck.link_struck_at).not.toBeNull()
    // The right verifikat's copy was reused: no new file was stored.
    expect(await documentCount(s.companyId)).toBe(documentsBefore)
    expect((await documentRow(s.copy)).link_struck_at).toBeNull()

    // A strike is made once: staging it again is refused before anything is queued.
    const refusal = await stage(s, s.receipt).then(
      () => null,
      (err: unknown) => err,
    )
    expect(JSON.stringify(refusal) + String(refusal)).toMatch(/DOC_STRIKE_ALREADY_STRUCK|redan struken/)
  })

  it('no key approves it: the strike stays staged for a person, and the struck document is never deleted', { timeout: 90_000 }, async () => {
    const s = await seed()
    const documentsBefore = await documentCount(s.companyId)
    const op = await stage(s, s.receipt)

    // A key holding every scope, approving as the agent: refused before the
    // claim, the operation still pending and nothing struck.
    const byKey = await runWithActor({ type: 'api_key', label: 'Agent' }, () =>
      commitPendingOperation(s.supabase, s.userId, s.companyId, op, {
        commitMethod: 'api_key',
        actor: { type: 'api_key', label: 'Agent' },
      }),
    )
    expect(byKey).toMatchObject({ status: 'failed', code: 'COLLECTION_ATTESTATION_WEB_ONLY', operation_status: 'pending' })
    const { rows: still } = await getPool().query(`SELECT status FROM public.pending_operations WHERE id = $1`, [op.id])
    expect(still[0].status).toBe('pending')
    expect((await documentRow(s.receipt)).link_struck_at).toBeNull()

    // The person approves it in the app.
    const approved = await approve(s, op)
    expect(approved.status, JSON.stringify(approved)).toBe('committed')
    const struck = await documentRow(s.receipt)
    expect(struck.journal_entry_id).toBe(s.wrongEntry)
    expect(struck.link_struck_at).not.toBeNull()
    expect(await documentCount(s.companyId)).toBe(documentsBefore)

    // Struck, it is still the posted verifikat's document: 7-year retention holds.
    await expect(getPool().query(`DELETE FROM public.document_attachments WHERE id = $1`, [s.receipt])).rejects.toThrow(
      /Cannot delete document linked to a posted journal entry/,
    )
    expect(await documentCount(s.companyId)).toBe(documentsBefore)
  })

  it('refuses an approval once the period is locked, and strikes nothing', { timeout: 90_000 }, async () => {
    const s = await seed()
    const op = await stage(s, s.receipt)

    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [s.fiscalPeriodId])
    const approved = await approve(s, op)

    expect(approved.status, JSON.stringify(approved)).not.toBe('committed')
    expect(JSON.stringify(approved)).toMatch(/DOC_STRIKE_PERIOD_LOCKED/)
    expect((await documentRow(s.receipt)).link_struck_at).toBeNull()
  })

  it('strikes nothing when a correction carried the document on before the approval', { timeout: 90_000 }, async () => {
    const s = await seed()
    const op = await stage(s, s.receipt)

    const correction = await carryOnToCorrection(s)
    expect((await documentRow(s.receipt)).journal_entry_id).toBe(correction)

    const approved = await approve(s, op)

    expect(approved.status, JSON.stringify(approved)).not.toBe('committed')
    expect(JSON.stringify(approved)).toMatch(/DOC_STRIKE_HOLDER_CHANGED/)
    expect((await documentRow(s.receipt)).link_struck_at).toBeNull()
  })

  it('strikes nothing when the correction lands after the checks, between the copy and the strike', { timeout: 90_000 }, async () => {
    const s = await seed()
    const op = await stage(s, s.receipt)

    // Every check of the approval has passed and the copy is in place: the
    // correction carries the document on just before the strike's update.
    let correction: string | null = null
    shim.before = async (url, init) => {
      if (init?.method !== 'PATCH' || !url.includes('/document_attachments')) return
      if (!String(init.body).includes('link_struck_reason')) return
      shim.before = null
      correction = await carryOnToCorrection(s)
    }

    const approved = await approve(s, op)

    expect(correction).not.toBeNull()
    expect(approved.status, JSON.stringify(approved)).not.toBe('committed')
    expect(JSON.stringify(approved)).toMatch(/DOC_STRIKE_HOLDER_CHANGED/)
    const receipt = await documentRow(s.receipt)
    expect(receipt.journal_entry_id).toBe(correction)
    expect(receipt.link_struck_at).toBeNull()
  })
})
