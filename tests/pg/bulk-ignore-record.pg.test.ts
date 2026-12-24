/**
 * One press over many bank rows leaves one row in audit_log, and a member of
 * the company reads it as one event in the behandlingshistorik: who, when, how
 * many rows and what they add up to. The press runs as the signed-in member;
 * only the record goes through the service role, since audit_log takes no
 * insert from a session.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { generateBehandlingshistorik } from '@/lib/reports/behandlingshistorik'
import { applyBulkIgnore, findBulkIgnoreCandidates } from '@/lib/transactions/bulk-ignore'
import { insertAuthUser, insertCashAccount, insertTransaction, seedCompany, setActiveCompany } from './fixtures'
import { createPgRest, type PgRest } from './postgrest-over-pg'
import { getPool } from './setup'

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() { throw new Error('pg-real: realtime is not used') }
}

const shims: PgRest[] = []

function clientOver(rest: PgRest): SupabaseClient {
  shims.push(rest)
  return createClient('http://pg-real.invalid', 'pg-real-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
}

vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => clientOver(createPgRest({ role: 'service_role' })),
}))

afterEach(() => {
  expect(shims.splice(0).flatMap((rest) => rest.unsupported)).toEqual([])
})

const recordsOf = async (companyId: string) => (await getPool().query(
  `SELECT user_id, action, record_id, new_state FROM public.audit_log
    WHERE company_id = $1 AND table_name = 'transactions' AND new_state ? 'bulk_reason' ORDER BY created_at`, [companyId])).rows

describe('the record of bank rows ignored many at a time', () => {
  it('a press and its restore are one event each, read by a member and by nobody else', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await setActiveCompany(userId, companyId)
    const bank = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    const row = (date: string, amount: number) =>
      insertTransaction({ companyId, userId, amount, date, description: 'bank row', cashAccountId: bank })
    const ids = [await row('2026-03-09', -12000), await row('2026-03-17', -850.43), await row('2026-03-24', 1200)]
    const client = clientOver(createPgRest({ role: 'authenticated', userId }))

    for (const ignored of [true, false]) {
      const selection = { cashAccountId: bank, beforeDate: '2026-04-01', ignored }
      const found = await findBulkIgnoreCandidates(client, companyId, selection)
      expect(found).toMatchObject({ ids, sums: [{ currency: 'SEK', amount_out: 12850.43, amount_in: 1200 }] })
      expect(await applyBulkIgnore(client, companyId, selection, found.ids, userId)).toEqual({ changed: 3, skipped: 0 })
      // Nothing left to change: no second record.
      expect(await applyBulkIgnore(client, companyId, selection, found.ids, userId)).toEqual({ changed: 0, skipped: 3 })
    }

    const records = await recordsOf(companyId)
    expect(records).toHaveLength(2)
    expect(records[0]).toMatchObject({
      user_id: userId,
      action: 'UPDATE',
      record_id: null,
      // The write answers its rows in no fixed order.
      new_state: { is_ignored: true, bulk_reason: 'before_date', row_count: 3, transaction_ids: expect.arrayContaining(ids) },
    })

    // The whole range of days, so the test does not depend on the day it runs.
    const window = { periodId: fiscalPeriodId, fromDate: '2020-01-01', toDate: '2099-12-31', categories: ['beslut' as const] }
    const report = await generateBehandlingshistorik(client, companyId, window)
    const events = report!.events.filter((event) => event.code.startsWith('bank_rows.'))
    expect(events.map((event) => event.event).sort()).toEqual(['Bankrader ignorerade', 'Ignorerade bankrader återställda'])
    for (const event of events) {
      expect(event).toMatchObject({ object: '3 bankrader', source: 'audit_log', actor: { type: 'user', user_id: userId } })
      expect(event.details).toHaveLength(4)
    }

    const outsider = await insertAuthUser()
    const { data } = await clientOver(createPgRest({ role: 'authenticated', userId: outsider }))
      .from('audit_log').select('id').eq('company_id', companyId)
    expect(data).toEqual([])
  })
})
