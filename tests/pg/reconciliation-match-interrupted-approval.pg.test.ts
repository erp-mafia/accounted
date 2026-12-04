/**
 * An approval of a staged reconciliation_match that the platform cut off part
 * way, on real Postgres.
 *
 * The approval links the staged pairs one after another inside one request.
 * A batch larger than that request could finish was stopped by the route's
 * time limit: its first pairs linked, the rest not, the operation left in
 * 'committing'. The recovery sweep then closed it as 'unknown', "no trace of
 * posted side effects", while most of the batch had posted.
 *
 * Here the executor's own engine (matchPairs, as commitReconciliationMatch
 * calls it) links the first pairs of a staged batch, the operation stays
 * 'committing' past the sweep's threshold, and the sweep runs for real: it
 * reads the links where the link writers put them (a bank row's pointer, the
 * bank_line links of a split) and closes the operation through the real
 * triggers as what happened.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts).
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { matchPairs } from '@/lib/reconciliation/actions'
import { recoverStuckCommittingOperations } from '@/lib/pending-operations/recover-stuck-committing'
import { createPgRest } from './postgrest-over-pg'
import { insertCashAccount, insertPostedJournalEntry, insertTransaction, seedCompany } from './fixtures'
import { getPool } from './setup'

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

/** The service-role client the sweep's crons and the approval's engine use. */
function serviceClient(): SupabaseClient {
  const rest = createPgRest({ role: 'service_role' })
  return createClient('http://pg-real.invalid', 'pg-real-service-role', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
}

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => silent } as never
const DATE = '2026-06-01'

interface Pair {
  external_ids: string[]
  journal_entry_ids: string[]
  allocations?: Array<{ journal_entry_id: string; amount: number }>
}

describe('a reconciliation_match approval cut off part way (pg-real)', () => {
  const supabase = serviceClient()
  let userId: string
  let companyId: string
  let fiscalPeriodId: string
  let cash: string
  let accountKey: string
  let fourth: Pair
  let batch: Pair[]

  /** A verifikat that books `amount` into the bank account. */
  const deposit = (amount: number) =>
    insertPostedJournalEntry({
      userId,
      companyId,
      fiscalPeriodId,
      entryDate: DATE,
      description: `Insättning ${amount}`,
      lines: [
        { accountNumber: '1930', debitAmount: amount, creditAmount: 0 },
        { accountNumber: '3001', debitAmount: 0, creditAmount: amount },
      ],
    })
  const bankRow = (amount: number) =>
    insertTransaction({ companyId, userId, amount, date: DATE, cashAccountId: cash, externalId: `row-${randomUUID()}` })

  /** One bank row against one verifikat. */
  async function oneToOne(amount: number): Promise<Pair> {
    return { external_ids: [await bankRow(amount)], journal_entry_ids: [await deposit(amount)] }
  }

  /** One bank row split over two verifikat, as the use_proposals path stages a sum match. */
  async function split(first: number, second: number): Promise<Pair> {
    const row = await bankRow(first + second)
    const a = await deposit(first)
    const b = await deposit(second)
    return {
      external_ids: [row],
      journal_entry_ids: [a, b],
      allocations: [
        { journal_entry_id: a, amount: first },
        { journal_entry_id: b, amount: second },
      ],
    }
  }

  /** Two verifikat without a bank row that take each other out on the bank account. */
  async function settledAgainstEachOther(amount: number): Promise<Pair> {
    const wrong = await deposit(amount)
    const correction = await insertPostedJournalEntry({
      userId,
      companyId,
      fiscalPeriodId,
      entryDate: DATE,
      description: `Rättelse ${amount}`,
      lines: [
        { accountNumber: '1930', debitAmount: 0, creditAmount: amount },
        { accountNumber: '3001', debitAmount: amount, creditAmount: 0 },
      ],
    })
    return { external_ids: [], journal_entry_ids: [wrong, correction] }
  }

  /** A staged batch whose approval claimed it 20 minutes ago and never finished. */
  async function stuckBatch(pairs: Pair[]): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.pending_operations (id, user_id, company_id, operation_type, status, title, params, updated_at)
       VALUES ($1, $2, $3, 'reconciliation_match', 'committing', 'Koppla bankrader', $4, now() - interval '20 minutes')`,
      [id, userId, companyId, JSON.stringify({ account_key: accountKey, pairs })],
    )
    return id
  }

  async function operation(id: string) {
    const { rows } = await getPool().query<{ status: string; resolved_at: Date | null; result_data: Record<string, unknown> }>(
      `SELECT status, resolved_at, result_data FROM public.pending_operations WHERE id = $1`,
      [id],
    )
    return rows[0]
  }

  beforeAll(async () => {
    ;({ userId, companyId, fiscalPeriodId } = await seedCompany())
    cash = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
    accountKey = `bank:${cash}`
    // Two rows one verifikat each, one row split over two verifikat, two
    // verifikat settled against each other, and the pair the request never
    // reached.
    fourth = await oneToOne(700)
    batch = [await oneToOne(1000), await oneToOne(2000), await split(1000, 500), await settledAgainstEachOther(300), fourth]
  })

  it('closes the batch as failed_partial with what stands linked and the pairs that are not, never "no trace"', async () => {
    const id = await stuckBatch(batch)
    // The request the platform stopped: the executor's engine linked the
    // first four pairs and never reached the last.
    const linked = await matchPairs(supabase, companyId, userId, accountKey, { pairs: batch.slice(0, 4) }, { dryRun: false })
    expect(linked?.skipped).toEqual([])
    expect(linked?.applied).toHaveLength(4) // two rows, and the split's two slices
    expect(linked?.settled).toHaveLength(1)

    await recoverStuckCommittingOperations(supabase, { log: silent })

    const op = await operation(id)
    expect(op.status).toBe('failed_partial')
    expect(op.resolved_at).not.toBeNull()
    expect(op.result_data).toMatchObject({
      reason: 'stuck_committing',
      recovery: {
        evidence: 'reconciliation_pairs_partly_linked',
        account_key: accountKey,
        pair_count: 5,
        linked_pair_count: 4,
        open_pairs: [{ external_ids: fourth.external_ids, journal_entry_ids: fourth.journal_entry_ids }],
      },
    })
    expect(op.result_data.error).toMatch(/4 of the 5 pairs stand linked/)
    expect(op.result_data.outcome_unknown).toBeUndefined()

    // Terminal: never replayed, never deleted.
    await expect(
      getPool().query(`UPDATE public.pending_operations SET status = 'pending' WHERE id = $1`, [id]),
    ).rejects.toThrow(/terminal state failed_partial/)
  })

  it('closes a batch whose every pair stands linked as committed, recovered', async () => {
    // The open pair, staged again and approved.
    const rest = await matchPairs(supabase, companyId, userId, accountKey, { pairs: [fourth] }, { dryRun: false })
    expect(rest?.applied).toHaveLength(1)
    const id = await stuckBatch(batch)

    await recoverStuckCommittingOperations(supabase, { log: silent })

    const op = await operation(id)
    expect(op.status).toBe('committed')
    expect(op.result_data).toMatchObject({
      recovered: true,
      recovery: { reason: 'stuck_committing', evidence: 'reconciliation_pairs_linked' },
    })
  })

  it('still closes a batch with nothing linked as unknown', async () => {
    const id = await stuckBatch([await oneToOne(300), await split(200, 100)])

    await recoverStuckCommittingOperations(supabase, { log: silent })

    const op = await operation(id)
    expect(op.status).toBe('unknown')
    expect(op.result_data).toMatchObject({ outcome_unknown: true, recovery: { evidence: null } })
  })
})
