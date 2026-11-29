/**
 * The repair of the bank rows left open beside the verifikat that books them
 * (lib/reconciliation/bank-row-link-repair.ts), on real Postgres: the
 * verifikat posted before any door met a row, the rows it links and the ones
 * it leaves, the record it keeps under the run's one correlation id, and the
 * way back. The second legs of transfers are candidates only once the
 * matcher's read asks per account (20261129103517): with that migration in
 * the tree, the same run and the same dry run take them in; here the read is
 * the one before it, which names none.
 *
 * Two judges. The links must be exactly the pairs the read-only dry run
 * (scripts/ops/bank-row-repair-count.sql, worked out in SQL without the
 * app) counts on the same books; and each case must come out as the matcher's
 * rules say: an exact pair links; two equal rows, a verifikat dated a day off
 * (at most a suggestion, which the repair never writes), an import and a
 * verifikat somebody unlinked are left alone.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts).
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UNLIMITED_RUN } from '@/lib/api/run-budget'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { unlinkReconciliation } from '@/lib/reconciliation/bank-reconciliation'
import {
  BANK_ROW_LINK_REPAIR,
  repairBankRowLinks,
  undoBankRowLinkRepair,
} from '@/lib/reconciliation/bank-row-link-repair'
import { linkOpenBankRowsToVoucher } from '@/lib/reconciliation/voucher-bank-link'
import { insertCashAccount, insertPostedJournalEntry, insertTransaction, seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))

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
        global: { ...options?.global, fetch: shim.rest!.fetch },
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

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

interface Books {
  userId: string
  companyId: string
  fiscalPeriodId: string
  cash: string
  supabase: ReturnType<typeof createServiceClientNoCookies>
}

async function books(): Promise<Books> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const cash = await insertCashAccount({ companyId, ledgerAccount: '1930', currency: 'SEK', isPrimary: true })
  return { userId, companyId, fiscalPeriodId, cash, supabase: createServiceClientNoCookies() }
}

/** A verifikat typed before any door met a row: posted through the engine, nothing else. */
async function typed(b: Books, entryDate: string, amount: number): Promise<string> {
  const entry = await createJournalEntry(b.supabase, b.companyId, b.userId, {
    fiscal_period_id: b.fiscalPeriodId,
    entry_date: entryDate,
    description: 'Inköp',
    source_type: 'manual',
    lines: [
      { account_number: '5410', debit_amount: amount, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: amount },
    ],
  })
  return entry.id
}

function openRow(b: Books, date: string, amount: number, cashAccountId: string | null = b.cash): Promise<string> {
  return insertTransaction({ companyId: b.companyId, userId: b.userId, cashAccountId, date, amount, description: 'Kortköp' })
}

interface RowState {
  journal_entry_id: string | null
  reconciliation_method: string | null
  potential_journal_entry_id: string | null
}

async function rowState(tx: string): Promise<RowState> {
  const { rows } = await getPool().query<RowState>(
    `SELECT journal_entry_id::text, reconciliation_method, potential_journal_entry_id::text FROM public.transactions WHERE id = $1`,
    [tx],
  )
  return rows[0]!
}

const OPEN: RowState = { journal_entry_id: null, reconciliation_method: null, potential_journal_entry_id: null }

/** The dry run's pairs for one company: the count file's own CTEs, read per pair. */
async function dryRunPairs(companyId: string): Promise<string[]> {
  const sql = readFileSync(join(process.cwd(), 'scripts/ops/bank-row-repair-count.sql'), 'utf8')
  const ctes = sql.slice(0, sql.lastIndexOf('select coalesce(kind'))
  const { rows } = await getPool().query<{ pair: string }>(
    `${ctes} select row_id::text || ':' || entry_id::text as pair from pairs where company_id = $1 order by 1`,
    [companyId],
  )
  return rows.map((row) => row.pair)
}

afterEach(() => {
  expect(shim.rest?.unsupported.splice(0) ?? []).toEqual([])
})

beforeEach(() => {
  vi.stubEnv('POSTING_EVENTS', '')
  return () => vi.unstubAllEnvs()
})

describe('the bank row link repair', () => {
  it('links what the dry run counts, records it under one correlation id, and is taken back', { timeout: 120_000 }, async () => {
    const b = await books()

    // Linked: an exact pair, and an exact pair whose row has no cash account (the primary account's).
    const exact = await openRow(b, '2026-03-10', -500)
    const exactEntry = await typed(b, '2026-03-10', 500)
    const unassigned = await openRow(b, '2026-03-11', -310, null)
    const unassignedEntry = await typed(b, '2026-03-11', 310)
    // Left: two equal rows for one verifikat.
    const twinA = await openRow(b, '2026-04-02', -700)
    const twinB = await openRow(b, '2026-04-02', -700)
    await typed(b, '2026-04-02', 700)
    // Left alone: a verifikat dated a day off its row could at most be a suggestion.
    const dayOff = await openRow(b, '2026-05-05', -250)
    await typed(b, '2026-05-06', 250)
    // Left: an imported verifikat, met by the import's own sweep.
    const imported = await openRow(b, '2026-06-01', -900)
    await insertPostedJournalEntry({
      userId: b.userId,
      companyId: b.companyId,
      fiscalPeriodId: b.fiscalPeriodId,
      entryDate: '2026-06-01',
      sourceType: 'import',
      voucherNumber: 900,
      lines: [
        { accountNumber: '5410', debitAmount: 900, creditAmount: 0 },
        { accountNumber: '1930', debitAmount: 0, creditAmount: 900 },
      ],
    })
    // Left: a verifikat somebody unlinked from its row.
    const unlinkedRow = await openRow(b, '2026-07-01', -120)
    const unlinkedEntry = await typed(b, '2026-07-01', 120)
    const linked = await linkOpenBankRowsToVoucher(
      b.supabase,
      b.companyId,
      b.userId,
      { journalEntryId: unlinkedEntry, entryDate: '2026-07-01', lines: [{ account_number: '1930' }] },
      log,
    )
    expect(linked.linked).toBe(1)
    expect((await unlinkReconciliation(b.supabase, b.companyId, unlinkedRow, b.userId)).success).toBe(true)

    // The dry run, before: exactly the two exact pairs.
    expect(await dryRunPairs(b.companyId)).toEqual([`${exact}:${exactEntry}`, `${unassigned}:${unassignedEntry}`].sort())

    const correlationId = randomUUID()
    const summary = await repairBankRowLinks(b.supabase, { correlationId, budget: UNLIMITED_RUN, log, companyIds: [b.companyId] })

    // Four candidates the matcher's score pairs at the floor: the two linked, the twins' verifikat and the unlinked one.
    expect(summary).toMatchObject({
      correlation_id: correlationId,
      complete: true,
      candidates: 4,
      linked: 2,
      left: 2,
      suggested: 0,
      unrecorded: 0,
      failed_companies: 0,
    })
    expect(await rowState(exact)).toMatchObject({ journal_entry_id: exactEntry, reconciliation_method: 'auto_exact' })
    expect(await rowState(unassigned)).toMatchObject({ journal_entry_id: unassignedEntry, reconciliation_method: 'auto_exact' })
    expect(await rowState(twinA)).toEqual(OPEN)
    expect(await rowState(twinB)).toEqual(OPEN)
    expect(await rowState(dayOff)).toEqual(OPEN)
    expect(await rowState(imported)).toEqual(OPEN)
    expect(await rowState(unlinkedRow)).toEqual(OPEN)
    // The dry run, after: nothing left to link.
    expect(await dryRunPairs(b.companyId)).toEqual([])

    // Every link has its behandlingshistorik row and its event under the run's id.
    const { rows: matched } = await getPool().query<{ transaction_id: string }>(
      `SELECT transaction_id::text FROM public.payment_match_log WHERE transaction_id = ANY($1::uuid[]) AND action = 'matched' ORDER BY 1`,
      [[exact, unassigned]],
    )
    expect(matched.map((row) => row.transaction_id)).toEqual([exact, unassigned].sort())
    const { rows: events } = await getPool().query<{ aggregate_id: string; payload: Record<string, unknown> }>(
      `SELECT aggregate_id::text, payload FROM public.processing_history
       WHERE correlation_id = $1 AND event_type = 'BankTransactionStrandedRelinked' ORDER BY aggregate_id`,
      [correlationId],
    )
    expect(events.map((event) => event.aggregate_id)).toEqual([exact, unassigned].sort())
    for (const event of events) {
      expect(event.payload).toMatchObject({ repair: BANK_ROW_LINK_REPAIR, reconciliation_method: 'auto_exact', user_id: b.userId })
    }

    // Run again: nothing more.
    const again = await repairBankRowLinks(b.supabase, { correlationId: randomUUID(), budget: UNLIMITED_RUN, log, companyIds: [b.companyId] })
    expect(again.linked).toBe(0)

    // Taken back through koppla bort; a second undo unlinks nothing more.
    const undone = await undoBankRowLinkRepair(b.supabase, { correlationIds: [correlationId], budget: UNLIMITED_RUN, log })
    expect(undone).toMatchObject({ recorded: 2, unlinked: 2, changed_since: 0, failed: 0 })
    expect(await rowState(exact)).toEqual(OPEN)
    expect(await rowState(unassigned)).toEqual(OPEN)
    const { rows: unmatched } = await getPool().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.payment_match_log WHERE transaction_id = ANY($1::uuid[]) AND action = 'unmatched'`,
      [[exact, unassigned]],
    )
    expect(unmatched[0]!.n).toBe(2)
    const twice = await undoBankRowLinkRepair(b.supabase, { correlationIds: [correlationId], budget: UNLIMITED_RUN, log })
    expect(twice).toMatchObject({ recorded: 2, unlinked: 0, changed_since: 2 })

    // And a later run leaves what was taken back to a person.
    const after = await repairBankRowLinks(b.supabase, { correlationId: randomUUID(), budget: UNLIMITED_RUN, log, companyIds: [b.companyId] })
    expect(after.linked).toBe(0)
    expect(await rowState(exact)).toEqual(OPEN)
  })
})
