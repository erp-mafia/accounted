/**
 * A storno rättelse or a move to another date posts a new, corrected
 * verifikat; when that verifikat books a bank row the bank feed brought in
 * already (its amount corrected to the row's, its date moved onto the row's),
 * it links that row, through every door that posts one, on real Postgres:
 *
 *   - the storno rättelse from the voucher page
 *     (POST /api/bookkeeping/journal-entries/[id]/correct), from v1 on an API
 *     key, and as an approved agent proposal (correct_entry);
 *   - "Flytta till annat datum" from the voucher page
 *     (POST /api/bookkeeping/journal-entries/[id]/recordate), and from v1 or
 *     an approved agent proposal (journal-entries.redate).
 *
 * The corrected verifikat of one somebody once unlinked from a bank row
 * (koppla bort) is left to a person, however far down the rättelse chain. A
 * locked year's verifikat corrected in the first open period meets nothing:
 * its original keeps its own row. Nor does a later rättelse of that rättelse.
 *
 * The rule is the bank matcher's own (lib/reconciliation/voucher-bank-link.ts):
 * the same amount on the same date links, nothing rivalling it.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts)
 * and the session doors' cookie auth.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies, generateApiKey } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { journalEntriesRedate } from '@/lib/operations/journal-entries'
import type { OperationContext } from '@/lib/operations/types'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { unlinkReconciliation } from '@/lib/reconciliation/bank-reconciliation'
import { linkOpenBankRowsToVoucher } from '@/lib/reconciliation/voucher-bank-link'
import type { PendingOperation } from '@/types'
import { POST as correctRoute } from '@/app/api/bookkeeping/journal-entries/[id]/correct/route'
import { POST as recordateRoute } from '@/app/api/bookkeeping/journal-entries/[id]/recordate/route'
import { POST as v1CorrectRoute } from '@/app/api/v1/companies/[companyId]/journal-entries/[id]/correct/route'
import { insertCashAccount, insertFiscalPeriod, insertTransaction, seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))
const session = vi.hoisted(() => ({ userId: '', companyId: '' }))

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
// The session doors: the signed-in owner on the service-role client.
vi.mock('@/lib/auth/require-auth', async () => {
  const { createServiceClientNoCookies: client } = await import('@/lib/auth/api-keys')
  return { requireAuth: async () => ({ user: { id: session.userId }, supabase: client(), error: null }) }
})
vi.mock('@/lib/company/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/context')>()),
  getActiveCompanyId: async () => session.companyId,
  requireCompanyId: async () => session.companyId,
}))
vi.mock('@/lib/auth/require-write', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/require-write')>()),
  requireWritePermission: async () => ({ ok: true }),
}))

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never
const BANK_DATE = '2026-03-10'

interface Seed {
  userId: string
  companyId: string
  fiscalPeriodId: string
  cash: string
  apiKey: string
  supabase: ReturnType<typeof createServiceClientNoCookies>
}

async function seed(): Promise<Seed> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const cash = await insertCashAccount({ companyId, ledgerAccount: '1930', currency: 'SEK', isPrimary: true })
  const key = generateApiKey('live')
  await getPool().query(
    `INSERT INTO public.api_keys (user_id, company_id, key_hash, key_prefix, name, scopes) VALUES ($1, $2, $3, $4, 'Bokföringsnyckel', $5)`,
    [userId, companyId, key.hash, key.prefix, ['bookkeeping:read', 'bookkeeping:write']],
  )
  session.userId = userId
  session.companyId = companyId
  return { userId, companyId, fiscalPeriodId, cash, apiKey: key.key, supabase: createServiceClientNoCookies() }
}

type Line = [account: string, debit: number, credit: number]
const lines = (rows: Line[]) => rows.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount }))

/** A purchase paid from 1930, typed before any door met a row: posted through the engine alone. */
async function typed(s: Seed, entryDate: string, bank: number, cost = '5410', fiscalPeriodId = s.fiscalPeriodId): Promise<string> {
  const entry = await createJournalEntry(s.supabase, s.companyId, s.userId, {
    fiscal_period_id: fiscalPeriodId,
    entry_date: entryDate,
    description: 'Kortköp',
    source_type: 'manual',
    lines: lines(purchase(bank, cost)),
  })
  return entry.id
}

function purchase(bank: number, cost = '5410'): Line[] {
  return [
    [cost, bank * 0.8, 0],
    ['2640', bank * 0.2, 0],
    ['1930', 0, bank],
  ]
}

/** A row the bank feed brought in, still under Att bokföra. */
function openRow(s: Seed, amount: number, date = BANK_DATE): Promise<string> {
  return insertTransaction({ companyId: s.companyId, userId: s.userId, cashAccountId: s.cash, amount, date, description: 'Kortköp' })
}

interface RowState {
  journal_entry_id: string | null
  reconciliation_method: string | null
}

async function rowState(tx: string): Promise<RowState> {
  const { rows } = await getPool().query<RowState>(
    `SELECT journal_entry_id::text, reconciliation_method FROM public.transactions WHERE id = $1`,
    [tx],
  )
  return rows[0]!
}

/** The verifikat that corrects `original` (its storno rättelse or its move). */
async function correctionOf(original: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id::text FROM public.journal_entries WHERE correction_of_id = $1 AND status = 'posted'`,
    [original],
  )
  expect(rows, 'one corrected verifikat').toHaveLength(1)
  return rows[0]!.id
}

function postRequest(pathname: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

function params<T extends Record<string, string>>(value: T): { params: Promise<T> } {
  return { params: Promise.resolve(value) }
}

let idempotency = 0
const v1Headers = (s: Seed) => ({ Authorization: `Bearer ${s.apiKey}`, 'Idempotency-Key': `pg-correction-bank-${Date.now()}-${++idempotency}` })

async function expectOk(response: Response): Promise<void> {
  const text = await response.text()
  expect(response.status, text).toBe(200)
}

async function stage(s: Seed, type: string, opParams: Record<string, unknown>): Promise<PendingOperation> {
  const { rows } = await getPool().query(
    `INSERT INTO public.pending_operations (user_id, company_id, operation_type, title, params) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [s.userId, s.companyId, type, type, JSON.stringify(opParams)],
  )
  return rows[0] as PendingOperation
}

/** Each door asked to correct `entry` to a purchase of `bank` kr from 1930. */
const CORRECT_DOORS = {
  'the voucher page': async (s: Seed, entry: string, bank: number, cost?: string) =>
    expectOk(
      await runWithActor({ type: 'user' }, () =>
        correctRoute(postRequest(`/api/bookkeeping/journal-entries/${entry}/correct`, { lines: lines(purchase(bank, cost)) }), params({ id: entry })),
      ),
    ),
  'v1 on an API key': async (s: Seed, entry: string, bank: number, cost?: string) =>
    expectOk(
      await v1CorrectRoute(
        postRequest(`/api/v1/companies/${s.companyId}/journal-entries/${entry}/correct`, { lines: lines(purchase(bank, cost)) }, v1Headers(s)),
        params({ companyId: s.companyId, id: entry }),
      ),
    ),
  'an approved agent proposal': async (s: Seed, entry: string, bank: number, cost?: string) => {
    const op = await stage(s, 'correct_entry', { entry_id: entry, lines: lines(purchase(bank, cost)) })
    const result = await runWithActor({ type: 'user' }, () =>
      commitPendingOperation(s.supabase, s.userId, s.companyId, op, { commitMethod: 'user_accept', actor: { type: 'user' } }),
    )
    expect(result.status, JSON.stringify(result)).toBe('committed')
  },
} as const

/** Each door asked to move `entry` to `date`. */
const MOVE_DOORS = {
  'the voucher page': async (s: Seed, entry: string, date: string) =>
    expectOk(
      await runWithActor({ type: 'user' }, () =>
        recordateRoute(postRequest(`/api/bookkeeping/journal-entries/${entry}/recordate`, { new_entry_date: date }), params({ id: entry })),
      ),
    ),
  'v1 and an approved agent proposal': async (s: Seed, entry: string, date: string) => {
    const outcome = await runWithActor({ type: 'user' }, () =>
      journalEntriesRedate.run(
        { supabase: s.supabase, companyId: s.companyId, userId: s.userId, log } as OperationContext,
        { journal_entry_id: entry, new_entry_date: date },
        { dryRun: false },
      ),
    )
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true)
  },
} as const

beforeEach(() => {
  vi.stubEnv('POSTING_EVENTS', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  expect(shim.rest?.unsupported.splice(0) ?? []).toEqual([])
})

describe('a storno rättelse whose corrected verifikat books an open row links it', () => {
  it.each(Object.keys(CORRECT_DOORS) as Array<keyof typeof CORRECT_DOORS>)('%s', { timeout: 60_000 }, async (door) => {
    const s = await seed()
    const row = await openRow(s, -500)
    // Typed for the wrong amount: nothing for the row.
    const entry = await typed(s, BANK_DATE, 480)
    expect((await rowState(row)).journal_entry_id).toBeNull()

    await CORRECT_DOORS[door](s, entry, 500)

    const corrected = await correctionOf(entry)
    expect(await rowState(row)).toEqual({ journal_entry_id: corrected, reconciliation_method: 'auto_exact' })
  })
})

describe('a move to another date whose verifikat then books an open row links it', () => {
  it.each(Object.keys(MOVE_DOORS) as Array<keyof typeof MOVE_DOORS>)('%s', { timeout: 60_000 }, async (door) => {
    const s = await seed()
    const row = await openRow(s, -500)
    // Typed nine days off: beyond the matcher's reach.
    const entry = await typed(s, '2026-03-01', 500)
    expect((await rowState(row)).journal_entry_id).toBeNull()

    await MOVE_DOORS[door](s, entry, BANK_DATE)

    const moved = await correctionOf(entry)
    expect(await rowState(row)).toEqual({ journal_entry_id: moved, reconciliation_method: 'auto_exact' })
  })
})

describe('the corrected verifikat of one somebody once unlinked from a bank row is left to a person', () => {
  it('a storno rättelse of the cost account only', { timeout: 60_000 }, async () => {
    const s = await seed()
    const row = await openRow(s, -500)
    const entry = await typed(s, BANK_DATE, 500)
    const linked = await linkOpenBankRowsToVoucher(
      s.supabase,
      s.companyId,
      s.userId,
      { journalEntryId: entry, entryDate: BANK_DATE, lines: [{ account_number: '1930' }] },
      log,
    )
    expect(linked.linked).toBe(1)
    expect((await unlinkReconciliation(s.supabase, s.companyId, row, s.userId)).success).toBe(true)

    await CORRECT_DOORS['the voucher page'](s, entry, 500, '5420')

    await correctionOf(entry)
    expect(await rowState(row)).toEqual({ journal_entry_id: null, reconciliation_method: null })
  })
})

describe('a rättelse chain and a moved rättelse', () => {
  it('leaves a rättelse of a rättelse of a verifikat somebody unlinked to a person', { timeout: 90_000 }, async () => {
    const s = await seed()
    const row = await openRow(s, -500)
    const first = await typed(s, BANK_DATE, 500)
    const linked = await linkOpenBankRowsToVoucher(
      s.supabase,
      s.companyId,
      s.userId,
      { journalEntryId: first, entryDate: BANK_DATE, lines: [{ account_number: '1930' }] },
      log,
    )
    expect(linked.linked).toBe(1)
    expect((await unlinkReconciliation(s.supabase, s.companyId, row, s.userId)).success).toBe(true)

    // Corrected twice, the bank line the same each time.
    await CORRECT_DOORS['the voucher page'](s, first, 500, '5420')
    const second = await correctionOf(first)
    await CORRECT_DOORS['the voucher page'](s, second, 500, '5460')
    await correctionOf(second)

    expect(await rowState(row)).toEqual({ journal_entry_id: null, reconciliation_method: null })
  })

  it('a locked year\'s verifikat corrected in the first open period links no row of the open year', { timeout: 90_000 }, async () => {
    const s = await seed()
    const year2025 = await insertFiscalPeriod({
      userId: s.userId,
      companyId: s.companyId,
      name: '2025',
      periodStart: '2025-01-01',
      periodEnd: '2025-12-31',
    })
    // The original, linked to its own row in 2025.
    const ownRow = await openRow(s, -500, '2025-12-20')
    const original = await typed(s, '2025-12-20', 500, '5410', year2025)
    const linked = await linkOpenBankRowsToVoucher(
      s.supabase,
      s.companyId,
      s.userId,
      { journalEntryId: original, entryDate: '2025-12-20', lines: [{ account_number: '1930' }] },
      log,
    )
    expect(linked.linked).toBe(1)
    await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2025-12-31' WHERE company_id = $1`, [s.companyId])
    // An unrelated row of the open year with the same amount on the date the rättelse is given.
    const unrelated = await openRow(s, -500)

    await expectOk(
      await runWithActor({ type: 'user' }, () =>
        correctRoute(
          postRequest(`/api/bookkeeping/journal-entries/${original}/correct`, { lines: lines(purchase(500, '5420')), entry_date: BANK_DATE }),
          params({ id: original }),
        ),
      ),
    )

    // The original still stands with its own row; the rättelse took no row of the open year.
    await correctionOf(original)
    expect(await rowState(ownRow)).toEqual({ journal_entry_id: original, reconciliation_method: 'auto_exact' })
    expect(await rowState(unrelated)).toEqual({ journal_entry_id: null, reconciliation_method: null })
  })

  it('a later rättelse of that rättelse links no row of the open year either', { timeout: 90_000 }, async () => {
    const s = await seed()
    const year2025 = await insertFiscalPeriod({
      userId: s.userId,
      companyId: s.companyId,
      name: '2025',
      periodStart: '2025-01-01',
      periodEnd: '2025-12-31',
    })
    const ownRow = await openRow(s, -500, '2025-12-20')
    const original = await typed(s, '2025-12-20', 500, '5410', year2025)
    const linked = await linkOpenBankRowsToVoucher(
      s.supabase,
      s.companyId,
      s.userId,
      { journalEntryId: original, entryDate: '2025-12-20', lines: [{ account_number: '1930' }] },
      log,
    )
    expect(linked.linked).toBe(1)
    await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2025-12-31' WHERE company_id = $1`, [s.companyId])
    await expectOk(
      await runWithActor({ type: 'user' }, () =>
        correctRoute(
          postRequest(`/api/bookkeeping/journal-entries/${original}/correct`, { lines: lines(purchase(500, '5420')), entry_date: BANK_DATE }),
          params({ id: original }),
        ),
      ),
    )
    const moved = await correctionOf(original)
    // An unrelated row of the open year with the amount the next rättelse gives.
    // The candidate read keeps that rättelse: it drops one only while its direct
    // original is posted, and the moved rättelse is reversed by then.
    const unrelated = await openRow(s, -600)

    // The moved rättelse corrected again in the open year: it is reversed, the original still stands.
    await CORRECT_DOORS['the voucher page'](s, moved, 600, '5460')
    await correctionOf(moved)

    expect(await rowState(ownRow)).toEqual({ journal_entry_id: original, reconciliation_method: 'auto_exact' })
    expect(await rowState(unrelated)).toEqual({ journal_entry_id: null, reconciliation_method: null })
  })
})
