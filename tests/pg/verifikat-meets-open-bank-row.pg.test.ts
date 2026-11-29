/**
 * A verifikat that comes to book a bank row the bank feed brought in already
 * links that row, through every door that gives it the bank movement, on
 * real Postgres:
 *
 *   - an inbox underlag booked on the person's own lines with no bank row
 *     named ("Bokför direkt", lib/operations/inbox-book-direct.ts);
 *   - the same door against a named bank row, for a line on another bank-fed
 *     account (one leg of a transfer between own accounts): that account's
 *     open row (linkOtherAccountRows), the named row claimed by the door;
 *   - an inline rättelse that adds the line on the bank account, from the
 *     voucher page (POST /api/bookkeeping/journal-entries/[id]/strike-lines)
 *     and from v1 or an approved agent proposal (journal-entries.strike-lines);
 *   - an inline rättelse that moves the date onto the row's
 *     (journal-entries.correct-metadata).
 *
 * A verifikat somebody once unlinked from a bank row (koppla bort) is left to
 * a person: a later rättelse does not link it again.
 *
 * The case behind the rättelse: a card purchase typed on the credit account,
 * then given its payment from 1930 by a line rättelse an hour later. The row
 * stayed under Att bokföra with Bokför beside the verifikat that books it.
 *
 * The rule is the bank matcher's own (lib/reconciliation/voucher-bank-link.ts):
 * the same amount on the same date links, and two rows that fit equally are
 * left for a person to pick.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts)
 * and the session door's cookie auth.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoiceInboxExtension } from '@/extensions/general/invoice-inbox'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import type { ExtensionContext } from '@/lib/extensions/types'
import { journalEntriesCorrectMetadata, journalEntriesStrikeLines } from '@/lib/operations/journal-entries'
import { unlinkReconciliation } from '@/lib/reconciliation/bank-reconciliation'
import type { OperationContext } from '@/lib/operations/types'
import { POST as createVoucherRoute } from '@/app/api/bookkeeping/journal-entries/route'
import { POST as strikeLinesRoute } from '@/app/api/bookkeeping/journal-entries/[id]/strike-lines/route'
import { testRoutes } from '../helpers'
import { insertCashAccount, insertTransaction, seedCompany } from './fixtures'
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
  session.userId = userId
  session.companyId = companyId
  return { userId, companyId, fiscalPeriodId, cash, supabase: createServiceClientNoCookies() }
}

const opContext = (s: Seed) => ({ supabase: s.supabase, companyId: s.companyId, userId: s.userId, log }) as OperationContext

/** A row the bank feed brought in, still under Att bokföra. */
function openRow(s: Seed, amount: number, date = BANK_DATE): Promise<string> {
  return insertTransaction({ companyId: s.companyId, userId: s.userId, cashAccountId: s.cash, amount, date, description: 'Kortköp' })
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

/** The behandlingshistorik row every link the matcher makes leaves. */
async function matchLogged(tx: string, entry: string): Promise<boolean> {
  const { rows } = await getPool().query(
    `SELECT 1 FROM public.payment_match_log WHERE transaction_id = $1 AND action = 'matched' AND new_state->>'journal_entry_id' = $2`,
    [tx, entry],
  )
  return rows.length === 1
}

function postRequest(pathname: string, body: unknown): Request {
  return new Request(`http://localhost${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function params<T extends Record<string, string>>(value: T): { params: Promise<T> } {
  return { params: Promise.resolve(value) }
}

async function expectOk(response: Response): Promise<string> {
  const text = await response.text()
  expect(response.status, text).toBe(200)
  return text
}

type Line = [account: string, debit: number, credit: number]
const lines = (rows: Line[]) => rows.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount }))

/** A verifikat typed in the voucher form (POST /api/bookkeeping/journal-entries). */
async function typedVoucher(s: Seed, entryDate: string, rows: Line[]): Promise<string> {
  const response = await runWithActor({ type: 'user' }, () =>
    createVoucherRoute(
      postRequest('/api/bookkeeping/journal-entries', {
        fiscal_period_id: s.fiscalPeriodId,
        entry_date: entryDate,
        description: 'Inköp företagskort',
        lines: lines(rows),
      }),
      params({}),
    ),
  )
  return (JSON.parse(await expectOk(response)) as { data: { id: string } }).data.id
}

// ---------------------------------------------------------------------------
// Bokför direkt from the inbox, no bank row named
// ---------------------------------------------------------------------------

const bookDirect = () => testRoutes(invoiceInboxExtension).find((r) => r.method === 'POST' && r.path === '/items/:id/book-direct')!

function extensionCtx(s: Seed): ExtensionContext {
  return {
    userId: s.userId,
    companyId: s.companyId,
    extensionId: 'invoice-inbox',
    supabase: s.supabase,
    emit: async () => {},
    settings: { get: async () => null, set: async () => {} },
    log,
    services: {},
  } as unknown as ExtensionContext
}

/** An underlag in the inbox, matched to no bank row. */
async function inboxReceipt(s: Seed, total: number): Promise<string> {
  const item = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoice_inbox_items (id, company_id, user_id, extracted_data) VALUES ($1, $2, $3, $4)`,
    [item, s.companyId, s.userId, JSON.stringify({ documentKind: 'receipt', totals: { total }, invoice: { currency: 'SEK' } })],
  )
  return item
}

async function bookReceiptDirectly(s: Seed, item: string): Promise<string> {
  const response = await runWithActor({ type: 'user' }, () =>
    bookDirect().handler(
      postRequest(`/items/${item}/book-direct?_id=${item}`, {
        fiscal_period_id: s.fiscalPeriodId,
        entry_date: BANK_DATE,
        description: 'Kontorsmaterial',
        lines: lines([
          ['6110', 1200, 0],
          ['2641', 300, 0],
          ['1930', 0, 1500],
        ]),
      }),
      extensionCtx(s),
    ),
  )
  return (JSON.parse(await expectOk(response)) as { data: { journal_entry: { id: string } } }).data.journal_entry.id
}

beforeEach(() => {
  vi.stubEnv('POSTING_EVENTS', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  expect(shim.rest?.unsupported.splice(0) ?? []).toEqual([])
})

describe('Bokför direkt with no bank row named links the open row its verifikat books', () => {
  it('the same amount on the same date', { timeout: 60_000 }, async () => {
    const s = await seed()
    const row = await openRow(s, -1500)
    const item = await inboxReceipt(s, 1500)

    const entry = await bookReceiptDirectly(s, item)

    expect(await rowState(row)).toMatchObject({ journal_entry_id: entry, reconciliation_method: 'auto_exact' })
    expect(await matchLogged(row, entry), 'the link is in the behandlingshistorik').toBe(true)
  })

  it('leaves two rows that fit equally for a person to pick', { timeout: 60_000 }, async () => {
    const s = await seed()
    const first = await openRow(s, -1500)
    const second = await openRow(s, -1500)
    const item = await inboxReceipt(s, 1500)

    await bookReceiptDirectly(s, item)

    for (const row of [first, second]) {
      expect(await rowState(row)).toEqual({ journal_entry_id: null, reconciliation_method: null, potential_journal_entry_id: null })
    }
  })
})

describe('Bokför direkt against a named bank row links the open row on the verifikat\'s other bank-fed account', () => {
  it('a transfer to the savings account booked from its 1930 row takes the open 1940 row too', { timeout: 60_000 }, async () => {
    const s = await seed()
    const savings = await insertCashAccount({ companyId: s.companyId, ledgerAccount: '1940', currency: 'SEK' })
    const row1930 = await openRow(s, -5000)
    const row1940 = await insertTransaction({
      companyId: s.companyId,
      userId: s.userId,
      cashAccountId: savings,
      amount: 5000,
      date: BANK_DATE,
      description: 'Överföring',
    })
    const item = await inboxReceipt(s, 5000)

    const response = await runWithActor({ type: 'user' }, () =>
      bookDirect().handler(
        postRequest(`/items/${item}/book-direct?_id=${item}`, {
          transaction_id: row1930,
          fiscal_period_id: s.fiscalPeriodId,
          entry_date: BANK_DATE,
          description: 'Överföring till sparkontot',
          lines: lines([
            ['1940', 5000, 0],
            ['1930', 0, 5000],
          ]),
        }),
        extensionCtx(s),
      ),
    )
    const entry = (JSON.parse(await expectOk(response)) as { data: { journal_entry: { id: string } } }).data.journal_entry.id

    expect(await rowState(row1930)).toMatchObject({ journal_entry_id: entry })
    expect(await rowState(row1940)).toMatchObject({ journal_entry_id: entry, reconciliation_method: 'auto_exact' })
    expect(await matchLogged(row1940, entry), 'the link is in the behandlingshistorik').toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Inline rättelse
// ---------------------------------------------------------------------------

/** The card purchase as typed: on the credit account, no line on the bank account yet. */
const CARD_PURCHASE: Line[] = [
  ['5410', 1000, 0],
  ['2640', 250, 0],
  ['2330', 0, 1250],
]
/** Its payment from the bank account, added by the rättelse. */
const PAYMENT_FROM_BANK: Line[] = [
  ['2330', 1250, 0],
  ['1930', 0, 1250],
]

const STRIKE_DOORS = {
  'the voucher page': async (s: Seed, entry: string) =>
    expectOk(
      await runWithActor({ type: 'user' }, () =>
        strikeLinesRoute(
          postRequest(`/api/bookkeeping/journal-entries/${entry}/strike-lines`, { strike_line_ids: [], lines: lines(PAYMENT_FROM_BANK) }),
          params({ id: entry }),
        ),
      ),
    ),
  'v1 and an approved agent proposal': async (s: Seed, entry: string) => {
    const outcome = await runWithActor({ type: 'user' }, () =>
      journalEntriesStrikeLines.run(
        opContext(s),
        { journal_entry_id: entry, strike_line_ids: [], lines: lines(PAYMENT_FROM_BANK) },
        { dryRun: false },
      ),
    )
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true)
  },
} as const

describe('a line rättelse that gives a verifikat its bank line links the open row it now books', () => {
  it.each(Object.keys(STRIKE_DOORS) as Array<keyof typeof STRIKE_DOORS>)('%s', { timeout: 60_000 }, async (door) => {
    const s = await seed()
    const row = await openRow(s, -1250)
    const entry = await typedVoucher(s, BANK_DATE, CARD_PURCHASE)
    // Posted with no line on the bank account: nothing for the row yet.
    expect((await rowState(row)).journal_entry_id).toBeNull()

    await STRIKE_DOORS[door](s, entry)

    expect(await rowState(row)).toMatchObject({ journal_entry_id: entry, reconciliation_method: 'auto_exact' })
    expect(await matchLogged(row, entry), 'the link is in the behandlingshistorik').toBe(true)
  })
})

describe('a date rättelse onto the row\'s date links the open row the verifikat books', () => {
  it('journal-entries.correct-metadata', { timeout: 60_000 }, async () => {
    const s = await seed()
    const row = await openRow(s, -500)
    // Typed nine days off: beyond the matcher's reach, so the row stays open.
    const entry = await typedVoucher(s, '2026-03-01', [
      ['6110', 400, 0],
      ['2641', 100, 0],
      ['1930', 0, 500],
    ])
    expect(await rowState(row)).toEqual({ journal_entry_id: null, reconciliation_method: null, potential_journal_entry_id: null })

    const outcome = await runWithActor({ type: 'user' }, () =>
      journalEntriesCorrectMetadata.run(opContext(s), { journal_entry_id: entry, entry_date: BANK_DATE }, { dryRun: false }),
    )
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true)

    expect(await rowState(row)).toMatchObject({ journal_entry_id: entry, reconciliation_method: 'auto_exact' })
  })
})

describe('a verifikat somebody once unlinked from a bank row is left to a person', () => {
  it('a later line rättelse does not link it again', { timeout: 60_000 }, async () => {
    const s = await seed()
    const row = await openRow(s, -500)
    const entry = await typedVoucher(s, BANK_DATE, [
      ['5410', 400, 0],
      ['2640', 100, 0],
      ['1930', 0, 500],
    ])
    // The voucher form's own meeting linked it; the person unlinked it.
    expect((await rowState(row)).journal_entry_id).toBe(entry)
    const unlinked = await unlinkReconciliation(s.supabase, s.companyId, row, s.userId)
    expect(unlinked.success, JSON.stringify(unlinked)).toBe(true)

    // A rättelse of the cost account only.
    const { rows: costLine } = await getPool().query<{ id: string }>(
      `SELECT id::text FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = '5410'`,
      [entry],
    )
    const outcome = await runWithActor({ type: 'user' }, () =>
      journalEntriesStrikeLines.run(
        opContext(s),
        { journal_entry_id: entry, strike_line_ids: [costLine[0]!.id], lines: lines([['5420', 400, 0]]) },
        { dryRun: false },
      ),
    )
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true)

    expect(await rowState(row)).toEqual({ journal_entry_id: null, reconciliation_method: null, potential_journal_entry_id: null })
  })
})
