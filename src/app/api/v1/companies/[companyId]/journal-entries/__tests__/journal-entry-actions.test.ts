/**
 * Journal-entry actions through the v1 door of the operation registry
 * (src/lib/operations/journal-entries.ts via lib/operations/v1.ts):
 *   POST   /journal-entries/:id/correct-metadata   inline rättelse, text/date
 *   POST   /journal-entries/:id/strike-lines       inline rättelse, lines
 *   POST   /journal-entries/:id/redate             storno + re-post on a new date
 *   PATCH  /journal-entries/:id                    edit a DRAFT
 *   PATCH  /journal-entries/:id/notes              the internal note
 *   POST   /journal-entries/:id/no-document-required (and DELETE)
 *   POST   /journal-entries/no-document-required   batch
 *   GET    /journal-entries/:id/rattelse-log
 *
 * The rules under test are the services' (journal-entry-corrections.ts,
 * journal-entry-edits.ts, no-doc-required.ts). The heart of it: a posted
 * verifikat only changes through the two RPCs or the storno flow, and a dry
 * run calls neither and writes nothing.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
const recordateEntryMock = vi.fn()
vi.mock('@/lib/core/bookkeeping/storno-service', () => ({
  recordateEntry: (...args: unknown[]) => recordateEntryMock(...args),
}))
const backfillMock = vi.fn().mockResolvedValue([])
vi.mock('@/lib/bookkeeping/account-backfill', () => ({
  backfillStandardBASAccounts: (...args: unknown[]) => backfillMock(...args),
}))
const updateDraftEntryMock = vi.fn()
vi.mock('@/lib/bookkeeping/engine', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/engine')>('@/lib/bookkeeping/engine')
  return { ...actual, updateDraftEntry: (...args: unknown[]) => updateDraftEntryMock(...args) }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { K3TransitionCorrectionOwnFlowError, TargetPeriodLockedError } from '@/lib/bookkeeping/errors'
import { POST as correctMetadata } from '../[id]/correct-metadata/route'
import { POST as strikeLines } from '../[id]/strike-lines/route'
import { POST as correctLines } from '../[id]/correct/route'
import { POST as redate } from '../[id]/redate/route'
import { PATCH as updateDraft } from '../[id]/route'
import { PATCH as setNote } from '../[id]/notes/route'
import { POST as setNoDoc, DELETE as clearNoDoc } from '../[id]/no-document-required/route'
import { POST as batchNoDoc } from '../no-document-required/route'
import { GET as rattelseLog } from '../[id]/rattelse-log/route'
import { isIdempotencyClaim } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

interface Resp {
  data?: unknown
  error?: unknown
}

/** Per-table queue mock (the last response repeats) that records every call; rpc has its own queue. */
function makeClient(byTable: Record<string, Resp | Resp[]>) {
  const queues = new Map<string, Resp[]>()
  for (const [t, val] of Object.entries(byTable)) queues.set(t, Array.isArray(val) ? [...val] : [val])
  const calls: Array<{ table: string; method: string; args: unknown[] }> = []
  const chain = (key: string): unknown =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => {
              const q = queues.get(key)
              resolve(q && q.length > 1 ? q.shift()! : (q?.[0] ?? { data: null, error: null }))
            }
          }
          return (...args: unknown[]) => {
            calls.push({ table: key, method: String(prop), args })
            return chain(key)
          }
        },
      },
    )
  const rpc = vi.fn((fn: string, args: unknown) => {
    calls.push({ table: 'rpc', method: fn, args: [args] })
    return chain(`rpc:${fn}`)
  })
  return { calls, from: vi.fn((table: string) => chain(table)), rpc }
}

const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])
/** Business tables only: withApiV1's own bookkeeping (idempotency, usage) is not the operation's. */
const BOOKS = new Set([
  'journal_entries',
  'journal_entry_lines',
  'journal_entry_rattelse_log',
  'journal_entry_no_doc_required',
  'chart_of_accounts',
])
const wrote = (client: ReturnType<typeof makeClient>) =>
  client.calls.some((c) => (BOOKS.has(c.table) && WRITES.has(c.method)) || (c.table === 'rpc' && !isIdempotencyClaim(c)))

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ENTRY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const PERIOD_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const LINE_A = '11111111-1111-4111-8111-111111111111'
const LINE_B = '22222222-2222-4222-8222-222222222222'
const LINE_C = '33333333-3333-4333-8333-333333333333'
const OTHER_ENTRY = '44444444-4444-4444-8444-444444444444'
const OWNER = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/journal-entries`

function request(url: string, init: RequestInit = {}): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
      ...((init.headers as Record<string, string>) ?? {}),
    },
  })
}

const entryParams = { params: Promise.resolve({ companyId: COMPANY_ID, id: ENTRY_ID }) }
const companyParams = { params: Promise.resolve({ companyId: COMPANY_ID }) }

const POSTED = {
  id: ENTRY_ID,
  status: 'posted',
  description: 'Programvara',
  entry_date: '2026-09-10',
  source_type: 'manual',
  fiscal_period_id: PERIOD_ID,
  voucher_series: 'A',
  voucher_number: 42,
}
const OPEN_PERIOD = {
  data: { is_closed: false, locked_at: null, period_start: '2026-01-01', period_end: '2026-12-31', opening_balance_entry_id: null },
  error: null,
}
const NO_LOCK = { data: { bookkeeping_locked_through: null }, error: null }
/** A 625 kr purchase booked on 5410 that should have been 5420. */
const LINES = [
  { id: LINE_A, account_number: '5410', debit_amount: 500, credit_amount: 0, line_description: null, currency: 'SEK', dimensions: {}, sort_order: 0 },
  { id: LINE_B, account_number: '2641', debit_amount: 125, credit_amount: 0, line_description: null, currency: 'SEK', dimensions: {}, sort_order: 1 },
  { id: LINE_C, account_number: '1930', debit_amount: 0, credit_amount: 625, line_description: null, currency: 'SEK', dimensions: {}, sort_order: 2 },
]

/** Tables the line-rättelse preview reads, all in the "allowed" state. */
function strikePreviewTables(overrides: Record<string, Resp | Resp[]> = {}) {
  return {
    company_members: OWNER,
    journal_entries: { data: POSTED, error: null },
    fiscal_periods: OPEN_PERIOD,
    company_settings: NO_LOCK,
    journal_entry_lines: { data: LINES, error: null },
    document_attachments: { data: [], error: null },
    chart_of_accounts: { data: [{ account_number: '5420' }], error: null },
    transactions: { data: [], error: null },
    transaction_voucher_links: { data: [], error: null },
    invoice_payments: { data: [], error: null },
    supplier_invoice_payments: { data: [], error: null },
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  backfillMock.mockResolvedValue([])
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['bookkeeping:write', 'reports:read'],
    mode: 'live',
  })
})

// ---------------------------------------------------------------------------
// correct-metadata
// ---------------------------------------------------------------------------

describe('POST /journal-entries/:id/correct-metadata', () => {
  const post = (body: unknown, query = '') =>
    correctMetadata(
      request(`${BASE}/${ENTRY_ID}/correct-metadata${query}`, { method: 'POST', body: JSON.stringify(body) }),
      entryParams,
    )

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await post({ description: 'Ny text' })).status).toBe(401)
  })

  it('403 without bookkeeping:write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['reports:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await post({ description: 'Ny text' })).status).toBe(403)
  })

  it('400 VALIDATION_ERROR for an empty body or a bad date', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    const empty = await post({})
    expect(empty.status).toBe(400)
    expect((await empty.json()).error.code).toBe('VALIDATION_ERROR')
    expect((await post({ entry_date: '10/09/2026' })).status).toBe(400)
  })

  it('404 JOURNAL_ENTRY_NOT_FOUND when the RPC does not find the entry in this company', async () => {
    const client = makeClient({
      company_members: OWNER,
      'rpc:correct_entry_metadata': { data: null, error: { code: 'P0001', message: 'Verifikationen hittades inte.' } },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ description: 'Ny text' })
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
  })

  it('commits through correct_entry_metadata only, with the API user as actor', async () => {
    const client = makeClient({
      company_members: OWNER,
      'rpc:correct_entry_metadata': {
        data: { changed: true, log_id: LINE_A, old_description: 'Programvara', new_description: 'Programvara Figma', old_entry_date: '2026-09-10', new_entry_date: '2026-09-10' },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ description: 'Programvara Figma' })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ changed: true, log_id: LINE_A, new_description: 'Programvara Figma' })
    expect(client.rpc).toHaveBeenCalledWith('correct_entry_metadata', {
      p_company_id: COMPANY_ID,
      p_entry_id: ENTRY_ID,
      p_description: 'Programvara Figma',
      p_entry_date: null,
      p_user_id: 'user-1',
      // WHO beside the user: the API key that relayed the rättelse.
      p_actor_type: 'api_key',
      p_actor_label: 'CI key',
    })
    // Never a direct write to the posted verifikat.
    expect(client.calls.some((c) => c.table === 'journal_entries' && WRITES.has(c.method))).toBe(false)
  })

  // A verifikat corrected by a storno in a later open period stays posted in
  // its own year; once that year is unlocked its lines must not change under
  // the storno that already reverses them.
  it('409 JOURNAL_RATTELSE_REFUSED before the RPC when a posted storno already reverses the verifikat', async () => {
    const client = makeClient({ company_members: OWNER, journal_entries: { data: [{ id: OTHER_ENTRY }], error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ description: 'Ny text' })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('JOURNAL_RATTELSE_REFUSED')
    expect(body.error.details).toMatchObject({ rule: 'stornoed_in_later_period', storno_id: OTHER_ENTRY })
    expect(client.rpc).not.toHaveBeenCalledWith('correct_entry_metadata', expect.anything())
  })

  it('409 JOURNAL_RATTELSE_PERIOD_LOCKED when the RPC refuses a locked period', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: OWNER,
        'rpc:correct_entry_metadata': {
          data: null,
          error: { code: 'P0001', message: 'Perioden är stängd eller låst: använd rättelseverifikat (storno).' },
        },
      }),
    )
    const res = await post({ description: 'Ny text' })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('JOURNAL_RATTELSE_PERIOD_LOCKED')
  })

  it('a dry run previews old and new values and writes nothing', async () => {
    const client = makeClient({
      company_members: OWNER,
      journal_entries: { data: POSTED, error: null },
      fiscal_periods: OPEN_PERIOD,
      company_settings: NO_LOCK,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ description: 'Programvara Figma', entry_date: '2026-09-12' }, '?dry_run=true')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview).toMatchObject({
      voucher: 'A42',
      changed: true,
      old_description: 'Programvara',
      new_description: 'Programvara Figma',
      old_entry_date: '2026-09-10',
      new_entry_date: '2026-09-12',
    })
    // The fields the filed-momsperiod note reads off the staged row
    // (lib/pending-operations/filed-vat-note.ts): renamed, the note drops
    // without a sound.
    expect(body.data.preview.journal_entry_id).toBe(ENTRY_ID)
    expect(wrote(client)).toBe(false)
  })

  it('dry run: a date outside the entry\'s own period is refused (use /redate)', async () => {
    const client = makeClient({
      company_members: OWNER,
      journal_entries: { data: POSTED, error: null },
      fiscal_periods: OPEN_PERIOD,
      company_settings: NO_LOCK,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ entry_date: '2025-12-31' }, '?dry_run=true')
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('JOURNAL_RATTELSE_REFUSED')
    expect(wrote(client)).toBe(false)
  })

  it('dry run: a locked period or a date behind the company lock date points to storno', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: OWNER,
        journal_entries: { data: POSTED, error: null },
        fiscal_periods: { data: { ...OPEN_PERIOD.data, locked_at: '2026-10-01T00:00:00Z' }, error: null },
      }),
    )
    expect((await (await post({ description: 'X' }, '?dry_run=true')).json()).error.code).toBe(
      'JOURNAL_RATTELSE_PERIOD_LOCKED',
    )
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: OWNER,
        journal_entries: { data: POSTED, error: null },
        fiscal_periods: OPEN_PERIOD,
        company_settings: { data: { bookkeeping_locked_through: '2026-09-30' }, error: null },
      }),
    )
    const res = await post({ description: 'X' }, '?dry_run=true')
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('JOURNAL_RATTELSE_PERIOD_LOCKED')
  })

  it('dry run: a draft is not corrected (400 CANNOT_CORRECT_NON_POSTED), a storno never', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: OWNER, journal_entries: { data: { ...POSTED, status: 'draft' }, error: null } }),
    )
    expect((await (await post({ description: 'X' }, '?dry_run=true')).json()).error.code).toBe('CANNOT_CORRECT_NON_POSTED')
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: OWNER, journal_entries: { data: { ...POSTED, source_type: 'storno' }, error: null } }),
    )
    expect((await (await post({ description: 'X' }, '?dry_run=true')).json()).error.code).toBe('JOURNAL_RATTELSE_REFUSED')
  })

  it('dry run: 404 for an entry outside the company', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, journal_entries: { data: null, error: null } }))
    const res = await post({ description: 'X' }, '?dry_run=true')
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
  })
})

// A booked salary run's verifikat keeps its date while Korrigera lönekörning
// can act: correct_entry_metadata refuses a new date of it (migration
// 20261128170000) and every door answers SALARY_RUN_CORRECTION_OWN_FLOW with
// the run, as the line rättelse does. Its text is still corrected.
describe('POST /journal-entries/:id/correct-metadata: a booked salary run\'s verifikat', () => {
  const post = (body: unknown, query = '') =>
    correctMetadata(
      request(`${BASE}/${ENTRY_ID}/correct-metadata${query}`, { method: 'POST', body: JSON.stringify(body) }),
      entryParams,
    )
  const RUN_ID = '66666666-6666-4666-8666-666666666666'
  const AVGIFTER_ID = '77777777-7777-4777-8777-777777777777'
  const SALARY_VOUCHER = { ...POSTED, source_type: 'salary_payment', source_id: RUN_ID }
  const NEW_DATE = '2026-09-12'
  const run = (status = 'booked') => ({
    data: {
      id: RUN_ID,
      status,
      salary_entry_id: ENTRY_ID,
      avgifter_entry_id: AVGIFTER_ID,
      vacation_entry_id: null,
      pension_entry_id: null,
    },
    error: null,
  })
  /** The run's verifikat: this one on its date, the avgifter on `avgifterDate`. */
  const runEntries = (avgifterDate = POSTED.entry_date) => ({
    data: [
      { id: ENTRY_ID, entry_date: POSTED.entry_date, status: 'posted' },
      { id: AVGIFTER_ID, entry_date: avgifterDate, status: 'posted' },
    ],
    error: null,
  })
  /** The verifikat, no storno of it, then the run's verifikat. */
  const salaryPreviewTables = (overrides: Record<string, Resp | Resp[]> = {}) => ({
    company_members: OWNER,
    journal_entries: [{ data: SALARY_VOUCHER, error: null }, { data: [], error: null }, runEntries()],
    fiscal_periods: OPEN_PERIOD,
    company_settings: NO_LOCK,
    salary_runs: run(),
    ...overrides,
  })
  const readRun = (client: ReturnType<typeof makeClient>) => client.calls.some((c) => c.table === 'salary_runs')

  it('409 SALARY_RUN_CORRECTION_OWN_FLOW naming the run when the RPC refuses a new date', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: OWNER,
        'rpc:correct_entry_metadata': {
          data: null,
          error: {
            code: 'P0001',
            message: 'Verifikatet hör till en bokförd lönekörning och rättas med Korrigera lönekörning på lönekörningen.',
            hint: 'salary_run_correction_own_flow',
            details: RUN_ID,
          },
        },
      }),
    )
    const res = await post({ entry_date: NEW_DATE })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SALARY_RUN_CORRECTION_OWN_FLOW')
    expect(body.error.details).toEqual({ salaryRunId: RUN_ID })
    expect(body.error.message).toMatch(/Korrigera lönekörning/)
    expect(body.error.recovery_hint).toMatch(/gnubok_correct_salary_run/)
  })

  it('dry run: a new date is refused the same way, writing nothing', async () => {
    const client = makeClient(salaryPreviewTables())
    mockServiceClient.mockReturnValue(client)
    const res = await post({ description: 'Lön september', entry_date: NEW_DATE }, '?dry_run=true')
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SALARY_RUN_CORRECTION_OWN_FLOW')
    expect(body.error.details).toEqual({ salaryRunId: RUN_ID })
    expect(wrote(client)).toBe(false)
  })

  it.each([
    ['the text alone', { description: 'Lön september' }],
    ['the text with the date it already has', { description: 'Lön september', entry_date: POSTED.entry_date }],
  ])('dry run: %s is previewed as before, without reading the run', async (_label, change) => {
    const client = makeClient(salaryPreviewTables())
    mockServiceClient.mockReturnValue(client)
    const res = await post(change, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview).toMatchObject({
      changed: true,
      new_description: 'Lön september',
      new_entry_date: POSTED.entry_date,
    })
    expect(readRun(client)).toBe(false)
  })

  it.each(['paid', 'approved', 'corrected'])('dry run: a new date on a %s run\'s verifikat is previewed as before', async (status) => {
    mockServiceClient.mockReturnValue(makeClient(salaryPreviewTables({ salary_runs: run(status) })))
    const res = await post({ entry_date: NEW_DATE }, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview).toMatchObject({ changed: true, new_entry_date: NEW_DATE })
  })

  it('dry run: a new date is previewed when another verifikat of the run lies in a locked year (Korrigera lönekörning could not act)', async () => {
    mockServiceClient.mockReturnValue(
      makeClient(
        salaryPreviewTables({
          journal_entries: [{ data: SALARY_VOUCHER, error: null }, { data: [], error: null }, runEntries('2025-12-31')],
          fiscal_periods: [
            OPEN_PERIOD,
            {
              data: [{ id: 'fp-2025', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false, locked_at: '2026-02-01T00:00:00Z' }],
              error: null,
            },
          ],
        }),
      ),
    )
    const res = await post({ entry_date: NEW_DATE }, '?dry_run=true')
    expect(res.status).toBe(200)
  })

  it('dry run: a new date outside its own period keeps the same-period refusal, before the run is read', async () => {
    const client = makeClient(salaryPreviewTables())
    mockServiceClient.mockReturnValue(client)
    const res = await post({ entry_date: '2025-12-31' }, '?dry_run=true')
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('JOURNAL_RATTELSE_REFUSED')
    expect(readRun(client)).toBe(false)
  })

  it('dry run: reads the run of this company that the verifikat names', async () => {
    const client = makeClient(salaryPreviewTables())
    mockServiceClient.mockReturnValue(client)
    await post({ entry_date: NEW_DATE }, '?dry_run=true')
    expect(client.calls.filter((c) => c.table === 'salary_runs' && c.method === 'eq').map((c) => c.args)).toEqual([
      ['company_id', COMPANY_ID],
      ['id', RUN_ID],
    ])
  })
})

// ---------------------------------------------------------------------------
// strike-lines
// ---------------------------------------------------------------------------

describe('POST /journal-entries/:id/strike-lines', () => {
  const post = (body: unknown, query = '') =>
    strikeLines(
      request(`${BASE}/${ENTRY_ID}/strike-lines${query}`, { method: 'POST', body: JSON.stringify(body) }),
      entryParams,
    )
  const SWAP = { strike_line_ids: [LINE_A], lines: [{ account_number: '5420', debit_amount: 500, credit_amount: 0 }] }

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await post(SWAP)).status).toBe(401)
  })

  it('403 without bookkeeping:write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['reports:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await post(SWAP)).status).toBe(403)
  })

  it('400 for an empty rättelse, a numeric account number or a two-sided line', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await post({})).status).toBe(400)
    expect((await post({ lines: [{ account_number: 5420, debit_amount: 1 }] })).status).toBe(400)
    expect((await post({ lines: [{ account_number: '5420', debit_amount: 1, credit_amount: 1 }] })).status).toBe(400)
  })

  it('commits through backfill + correct_entry_lines_inline, account numbers as strings', async () => {
    const client = makeClient({
      company_members: OWNER,
      'rpc:correct_entry_lines_inline': {
        data: { log_id: LINE_C, struck_count: 1, added_count: 1, total_debit: 625, total_credit: 625 },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post(SWAP)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ log_id: LINE_C, struck_count: 1, added_count: 1, total_debit: 625, total_credit: 625 })
    expect(backfillMock).toHaveBeenCalledWith(client, COMPANY_ID, 'user-1', ['5420'])
    expect(client.rpc).toHaveBeenCalledWith('correct_entry_lines_inline', {
      p_company_id: COMPANY_ID,
      p_entry_id: ENTRY_ID,
      p_strike_line_ids: [LINE_A],
      p_new_lines: [{ account_number: '5420', debit_amount: 500, credit_amount: 0, line_description: null, dimensions: {} }],
      p_user_id: 'user-1',
      p_actor_type: 'api_key',
      p_actor_label: 'CI key',
    })
    expect(client.calls.some((c) => c.table === 'journal_entry_lines' && WRITES.has(c.method))).toBe(false)
  })

  it('409 JOURNAL_RATTELSE_REFUSED before backfill and RPC when a posted storno already reverses the verifikat', async () => {
    const client = makeClient({ company_members: OWNER, journal_entries: { data: [{ id: OTHER_ENTRY }], error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post(SWAP)
    expect(res.status).toBe(409)
    expect((await res.json()).error.details).toMatchObject({ rule: 'stornoed_in_later_period' })
    expect(backfillMock).not.toHaveBeenCalled()
    expect(client.rpc).not.toHaveBeenCalledWith('correct_entry_lines_inline', expect.anything())
  })

  it('409 JOURNAL_RATTELSE_REFUSED carries the RPC\'s Swedish rule', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: OWNER,
        'rpc:correct_entry_lines_inline': {
          data: null,
          error: {
            code: 'P0001',
            message:
              'Rättelsen stryker en rad i utländsk valuta. Ange valuta på varje ny rad (valutakod med belopp i valutan och kurs, eller SEK för en rad i kronor), eller använd rättelseverifikat (storno).',
          },
        },
      }),
    )
    const res = await post(SWAP)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('JOURNAL_RATTELSE_REFUSED')
    expect(body.error.details.reason).toContain('Ange valuta på varje ny rad')
  })

  it('commits a currency rättelse: the replacement line\'s currency, amount in currency and rate reach the RPC as stated', async () => {
    const client = makeClient({
      company_members: OWNER,
      'rpc:correct_entry_lines_inline': {
        data: { log_id: LINE_C, struck_count: 1, added_count: 1, total_debit: 625, total_credit: 625 },
        error: null,
      },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({
      strike_line_ids: [LINE_C],
      lines: [{ account_number: '1930', credit_amount: 625, currency: 'EUR', amount_in_currency: 56.25, exchange_rate: 11.1111 }],
    })
    expect(res.status).toBe(200)
    expect(client.rpc).toHaveBeenCalledWith(
      'correct_entry_lines_inline',
      expect.objectContaining({
        p_new_lines: [
          {
            account_number: '1930',
            debit_amount: 0,
            credit_amount: 625,
            line_description: null,
            dimensions: {},
            currency: 'EUR',
            amount_in_currency: 56.25,
            exchange_rate: 11.1111,
          },
        ],
      }),
    )
  })

  it('dry run: a kronor line given its currency is a change, and the preview shows both sides\' currency facts', async () => {
    const client = makeClient(strikePreviewTables())
    mockServiceClient.mockReturnValue(client)
    const res = await post(
      {
        strike_line_ids: [LINE_C],
        lines: [{ account_number: '1930', credit_amount: 625, currency: 'eur', amount_in_currency: 56.254, exchange_rate: 11.1111 }],
      },
      '?dry_run=true',
    )
    expect(res.status).toBe(200)
    const { preview } = (await res.json()).data
    expect(preview.struck_lines).toEqual([
      expect.objectContaining({ id: LINE_C, account_number: '1930', currency: 'SEK', amount_in_currency: null, exchange_rate: null }),
    ])
    // Stored as the RPC stores it: the code in upper case, the amount to the öre.
    expect(preview.added_lines).toEqual([
      expect.objectContaining({ account_number: '1930', credit_amount: 625, currency: 'EUR', amount_in_currency: 56.25, exchange_rate: 11.1111 }),
    ])
    expect(preview).toMatchObject({ total_debit: 625, total_credit: 625 })
    expect(wrote(client)).toBe(false)

    // The same facts again change nothing.
    const eurLines = LINES.map((l) =>
      l.id === LINE_C ? { ...l, currency: 'EUR', amount_in_currency: '56.25', exchange_rate: '11.11110' } : l,
    )
    mockServiceClient.mockReturnValue(makeClient(strikePreviewTables({ journal_entry_lines: { data: eurLines, error: null } })))
    const same = await post(
      {
        strike_line_ids: [LINE_C],
        lines: [{ account_number: '1930', credit_amount: 625, currency: 'EUR', amount_in_currency: 56.25, exchange_rate: 11.1111 }],
      },
      '?dry_run=true',
    )
    expect((await same.json()).error.code).toBe('MEANINGLESS_CORRECTION')
  })

  it('dry run: a foreign line is struck only when every added line names its currency', async () => {
    const eurLines = LINES.map((l) =>
      l.id === LINE_A ? { ...l, currency: 'EUR', amount_in_currency: 45, exchange_rate: 11.1111 } : l,
    )
    const tables = () => strikePreviewTables({ journal_entry_lines: { data: eurLines, error: null } })

    mockServiceClient.mockReturnValue(makeClient(tables()))
    const unnamed = await post(SWAP, '?dry_run=true')
    expect(unnamed.status).toBe(409)
    const body = await unnamed.json()
    expect(body.error.code).toBe('JOURNAL_RATTELSE_REFUSED')
    expect(body.error.details.reason).toContain('Ange valuta på varje ny rad')

    mockServiceClient.mockReturnValue(makeClient(tables()))
    const named = await post(
      {
        strike_line_ids: [LINE_A],
        lines: [{ account_number: '5420', debit_amount: 500, currency: 'EUR', amount_in_currency: 45, exchange_rate: 11.1111 }],
      },
      '?dry_run=true',
    )
    expect(named.status).toBe(200)

    mockServiceClient.mockReturnValue(makeClient(tables()))
    const kronor = await post(
      { strike_line_ids: [LINE_A], lines: [{ account_number: '5420', debit_amount: 500, currency: 'SEK', amount_in_currency: 45 }] },
      '?dry_run=true',
    )
    expect(kronor.status).toBe(200)
    expect((await kronor.json()).data.preview.added_lines).toEqual([
      expect.objectContaining({ currency: 'SEK', amount_in_currency: null, exchange_rate: null }),
    ])
  })

  it.each([
    ['a code that is not three letters', { currency: 'EURO', amount_in_currency: 45, exchange_rate: 11 }, 'Valutakoden "EURO" är ogiltig'],
    ['no amount in the currency', { currency: 'EUR', exchange_rate: 11 }, 'En rad i EUR måste ha belopp i valutan och kurs'],
    ['an amount in the currency of zero', { currency: 'EUR', amount_in_currency: 0, exchange_rate: 11 }, 'måste ha belopp i valutan och kurs'],
    ['no rate', { currency: 'EUR', amount_in_currency: 45 }, 'måste ha belopp i valutan och kurs'],
  ])('dry run: a foreign added line with %s is refused as the RPC refuses it', async (_name, facts, reason) => {
    mockServiceClient.mockReturnValue(makeClient(strikePreviewTables()))
    const res = await post(
      { strike_line_ids: [LINE_A], lines: [{ account_number: '5420', debit_amount: 500, ...facts }] },
      '?dry_run=true',
    )
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('JOURNAL_RATTELSE_REFUSED')
    expect(body.error.details.reason).toContain(reason)
  })

  it('a dry run previews the struck, added and resulting lines, prices the change, and calls neither RPC nor backfill', async () => {
    const client = makeClient(strikePreviewTables())
    mockServiceClient.mockReturnValue(client)
    const res = await post(SWAP, '?dry_run=true')
    expect(res.status).toBe(200)
    const { preview } = (await res.json()).data
    expect(preview.voucher).toBe('A42')
    expect(preview.struck_lines).toEqual([expect.objectContaining({ id: LINE_A, account_number: '5410', debit_amount: 500 })])
    expect(preview.added_lines).toEqual([expect.objectContaining({ account_number: '5420', debit_amount: 500 })])
    expect(preview.resulting_lines.map((l: { account_number: string }) => l.account_number)).toEqual(['2641', '1930', '5420'])
    expect(preview).toMatchObject({ total_debit: 625, total_credit: 625, changed_amount_sek: 500, would_seed_accounts: [] })
    // The fields the filed-momsperiod note reads off the staged row
    // (lib/pending-operations/filed-vat-note.ts): renamed, the note drops
    // without a sound.
    expect(preview).toMatchObject({ journal_entry_id: ENTRY_ID, entry_date: '2026-09-10' })
    expect(wrote(client)).toBe(false)
    expect(backfillMock).not.toHaveBeenCalled()
  })

  it('dry run: an unbalanced result is 400 JOURNAL_ENTRY_NOT_BALANCED with the totals', async () => {
    const client = makeClient(strikePreviewTables())
    mockServiceClient.mockReturnValue(client)
    const res = await post({ strike_line_ids: [LINE_A], lines: [{ account_number: '5420', debit_amount: 400 }] }, '?dry_run=true')
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('JOURNAL_ENTRY_NOT_BALANCED')
    expect(body.error.details).toEqual({ total_debit: 525, total_credit: 625 })
    expect(wrote(client)).toBe(false)
  })

  it('dry run: a line of another verifikat, a line with an underlag, and an identical re-add are refused', async () => {
    mockServiceClient.mockReturnValue(makeClient(strikePreviewTables()))
    expect((await (await post({ strike_line_ids: [OTHER_ENTRY], lines: [] }, '?dry_run=true')).json()).error.code).toBe(
      'JOURNAL_RATTELSE_REFUSED',
    )
    mockServiceClient.mockReturnValue(makeClient(strikePreviewTables({ document_attachments: { data: [{ id: 'doc' }], error: null } })))
    expect((await (await post(SWAP, '?dry_run=true')).json()).error.code).toBe('JOURNAL_RATTELSE_REFUSED')
    mockServiceClient.mockReturnValue(makeClient(strikePreviewTables()))
    const same = await post(
      { strike_line_ids: [LINE_A], lines: [{ account_number: '5410', debit_amount: 500 }] },
      '?dry_run=true',
    )
    expect((await same.json()).error.code).toBe('MEANINGLESS_CORRECTION')
  })

  it.each([
    ['the underlag of a struck line', 'document_attachments'],
    ['a payment the verifikat books', 'invoice_payments'],
  ])('dry run: a failed read of %s fails the preview instead of passing it', async (_name, table) => {
    const failed = { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }
    mockServiceClient.mockReturnValue(makeClient(strikePreviewTables({ [table]: failed })))
    const res = await post(SWAP, '?dry_run=true')
    expect(res.status).not.toBe(200)
    expect((await res.json()).error.code).toBe('JOURNAL_RATTELSE_FAILED')
  })

  it('dry run: a non-BAS account missing from the chart is ACCOUNTS_NOT_IN_CHART; a BAS one would be seeded', async () => {
    mockServiceClient.mockReturnValue(makeClient(strikePreviewTables({ chart_of_accounts: { data: [], error: null } })))
    const unknown = await post(
      { strike_line_ids: [LINE_A], lines: [{ account_number: '5499', debit_amount: 500 }] },
      '?dry_run=true',
    )
    expect(unknown.status).toBe(400)
    expect((await unknown.json()).error.code).toBe('ACCOUNTS_NOT_IN_CHART')
    mockServiceClient.mockReturnValue(makeClient(strikePreviewTables({ chart_of_accounts: { data: [], error: null } })))
    const seeded = await post(SWAP, '?dry_run=true')
    expect((await seeded.json()).data.preview.would_seed_accounts).toEqual(['5420'])
  })

  it('dry run: a customer-payment verifikat keeps its 15xx net, a bank-linked one its bank account on the bank amount', async () => {
    const payment = [
      { id: LINE_A, account_number: '1930', debit_amount: 1000, credit_amount: 0, line_description: null, currency: 'SEK', dimensions: {}, sort_order: 0 },
      { id: LINE_B, account_number: '1510', debit_amount: 0, credit_amount: 1000, line_description: null, currency: 'SEK', dimensions: {}, sort_order: 1 },
    ]
    mockServiceClient.mockReturnValue(
      makeClient(
        strikePreviewTables({
          journal_entry_lines: { data: payment, error: null },
          invoice_payments: { data: [{ id: 'p' }], error: null },
          chart_of_accounts: { data: [{ account_number: '1511' }], error: null },
        }),
      ),
    )
    const reskontra = await post(
      { strike_line_ids: [LINE_B], lines: [{ account_number: '1511', credit_amount: 1000 }] },
      '?dry_run=true',
    )
    expect((await reskontra.json()).error.code).toBe('JOURNAL_RATTELSE_REFUSED')

    const bankPaid = (amount: number) =>
      mockServiceClient.mockReturnValue(
        makeClient(
          strikePreviewTables({
            journal_entry_lines: { data: payment, error: null },
            transactions: { data: [{ id: 't', amount, cash_account_id: 'ca' }], error: null },
            cash_accounts: { data: [{ id: 'ca', ledger_account: '1930', is_primary: true, created_at: '2026-01-01' }], error: null },
            chart_of_accounts: { data: [{ account_number: '1930' }, { account_number: '6570' }], error: null },
          }),
        ),
      )
    const takeFee = () => post(
      {
        strike_line_ids: [LINE_A],
        lines: [
          { account_number: '1930', debit_amount: 990 },
          { account_number: '6570', debit_amount: 10 },
        ],
      },
      '?dry_run=true',
    )
    // The bank paid 990: the rättelse makes the verifikat agree with it.
    bankPaid(990)
    const agrees = await takeFee()
    expect(agrees.status).toBe(200)
    expect((await agrees.json()).data.preview.anchored_to.bank_transaction).toBe(true)
    // The bank paid 1000: the commit would refuse it, so the dry run does.
    bankPaid(1000)
    const differs = await takeFee()
    expect(differs.status).toBe(409)
    expect((await differs.json()).error).toMatchObject({ code: 'JOURNAL_RATTELSE_REFUSED' })
  })
})

// A booked salary run's verifikat is corrected with Korrigera lönekörning while
// that flow can act: correct_entry_lines_inline refuses it (migration
// 20261128150000) and every door answers SALARY_RUN_CORRECTION_OWN_FLOW with
// the run, as the storno track does (own-correction-flow.ts).
describe('POST /journal-entries/:id/strike-lines: a booked salary run\'s verifikat', () => {
  const post = (body: unknown, query = '') =>
    strikeLines(
      request(`${BASE}/${ENTRY_ID}/strike-lines${query}`, { method: 'POST', body: JSON.stringify(body) }),
      entryParams,
    )
  const SWAP = { strike_line_ids: [LINE_A], lines: [{ account_number: '5420', debit_amount: 500, credit_amount: 0 }] }
  const RUN_ID = '66666666-6666-4666-8666-666666666666'
  const AVGIFTER_ID = '77777777-7777-4777-8777-777777777777'
  const SALARY_VOUCHER = { ...POSTED, source_type: 'salary_payment', source_id: RUN_ID }
  const run = (status = 'booked') => ({
    data: {
      id: RUN_ID,
      status,
      salary_entry_id: ENTRY_ID,
      avgifter_entry_id: AVGIFTER_ID,
      vacation_entry_id: null,
      pension_entry_id: null,
    },
    error: null,
  })
  /** The run's verifikat: this one on its date, the avgifter on `avgifterDate`. */
  const runEntries = (avgifterDate = POSTED.entry_date) => ({
    data: [
      { id: ENTRY_ID, entry_date: POSTED.entry_date, status: 'posted' },
      { id: AVGIFTER_ID, entry_date: avgifterDate, status: 'posted' },
    ],
    error: null,
  })
  /** The verifikat, no storno of it, then the run's verifikat. */
  const salaryPreviewTables = (overrides: Record<string, Resp | Resp[]> = {}) =>
    strikePreviewTables({
      journal_entries: [{ data: SALARY_VOUCHER, error: null }, { data: [], error: null }, runEntries()],
      salary_runs: run(),
      ...overrides,
    })

  it('409 SALARY_RUN_CORRECTION_OWN_FLOW naming the run when the RPC refuses it', async () => {
    const client = makeClient({
      company_members: OWNER,
      'rpc:correct_entry_lines_inline': {
        data: null,
        error: {
          code: 'P0001',
          message: 'Verifikatet hör till en bokförd lönekörning och rättas med Korrigera lönekörning på lönekörningen.',
          hint: 'salary_run_correction_own_flow',
          details: RUN_ID,
        },
      },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post(SWAP)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SALARY_RUN_CORRECTION_OWN_FLOW')
    expect(body.error.details).toEqual({ salaryRunId: RUN_ID })
    expect(body.error.message).toMatch(/Korrigera lönekörning/)
    expect(body.error.recovery_hint).toMatch(/gnubok_correct_salary_run/)
  })

  it('another P0001 refusal stays JOURNAL_RATTELSE_REFUSED with the RPC\'s rule', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: OWNER,
        'rpc:correct_entry_lines_inline': {
          data: null,
          error: { code: 'P0001', message: 'Rättelsen ändrar ingenting.', hint: '', details: '' },
        },
      }),
    )
    const body = await (await post(SWAP)).json()
    expect(body.error.code).toBe('JOURNAL_RATTELSE_REFUSED')
    expect(body.error.details.reason).toContain('ändrar ingenting')
  })

  it('dry run: refused the same way, before any line is read, writing nothing', async () => {
    const client = makeClient(salaryPreviewTables())
    mockServiceClient.mockReturnValue(client)
    const res = await post(SWAP, '?dry_run=true')
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SALARY_RUN_CORRECTION_OWN_FLOW')
    expect(body.error.details).toEqual({ salaryRunId: RUN_ID })
    expect(client.calls.some((c) => c.table === 'journal_entry_lines')).toBe(false)
    expect(wrote(client)).toBe(false)
  })

  it.each(['paid', 'approved', 'corrected'])('dry run: a %s run\'s verifikat is previewed as before', async (status) => {
    mockServiceClient.mockReturnValue(makeClient(salaryPreviewTables({ salary_runs: run(status) })))
    const res = await post(SWAP, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview.struck_lines).toEqual([expect.objectContaining({ id: LINE_A })])
  })

  it('dry run: previewed when another verifikat of the run lies in a locked year (Korrigera lönekörning could not act)', async () => {
    mockServiceClient.mockReturnValue(
      makeClient(
        salaryPreviewTables({
          journal_entries: [{ data: SALARY_VOUCHER, error: null }, { data: [], error: null }, runEntries('2025-12-31')],
          fiscal_periods: [
            OPEN_PERIOD,
            {
              data: [{ id: 'fp-2025', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false, locked_at: '2026-02-01T00:00:00Z' }],
              error: null,
            },
          ],
        }),
      ),
    )
    const res = await post(SWAP, '?dry_run=true')
    expect(res.status).toBe(200)
  })

  it('dry run: reads the run of this company that the verifikat names', async () => {
    const client = makeClient(salaryPreviewTables())
    mockServiceClient.mockReturnValue(client)
    await post(SWAP, '?dry_run=true')
    expect(client.calls.filter((c) => c.table === 'salary_runs' && c.method === 'eq').map((c) => c.args)).toEqual([
      ['company_id', COMPANY_ID],
      ['id', RUN_ID],
    ])
  })
})

// Importmoms keeps its ruta 50 base through an inline rättelse (#94), judged
// on the kept and the added lines together: the RPC knows no momsrutor.
describe('POST /journal-entries/:id/strike-lines: importmoms without its base', () => {
  const post = (body: unknown, query = '') =>
    strikeLines(
      request(`${BASE}/${ENTRY_ID}/strike-lines${query}`, { method: 'POST', body: JSON.stringify(body) }),
      entryParams,
    )
  const line = (id: string, account_number: string, debit_amount: number, credit_amount: number, sort_order: number) => ({
    id, account_number, debit_amount, credit_amount, line_description: null, currency: 'SEK', dimensions: {}, sort_order,
  })
  const LINE_D = '55555555-5555-4555-8555-555555555555'
  /** An EU purchase whose fiktiv moms sits on the pre-2015 2615 (ruta 60, no ruta 50). */
  const EU_ON_2615 = [
    line(LINE_A, '4515', 1000, 0, 0),
    line(LINE_B, '2645', 250, 0, 1),
    line(LINE_C, '2615', 0, 250, 2),
    line(LINE_D, '1930', 0, 1000, 3),
  ]
  const committed = {
    data: { log_id: LINE_C, struck_count: 1, added_count: 1, total_debit: 1250, total_credit: 1250 },
    error: null,
  }

  it('400 IMPORT_VAT_WITHOUT_BASE when the rättelse keeps 2615 without a base, before the RPC', async () => {
    const client = makeClient({
      company_members: OWNER,
      journal_entries: { data: { source_type: 'bank_transaction', lines: EU_ON_2615 }, error: null },
      chart_of_accounts: { data: [], error: null },
      'rpc:correct_entry_lines_inline': committed,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ strike_line_ids: [LINE_A], lines: [{ account_number: '5460', debit_amount: 1000 }] })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('IMPORT_VAT_WITHOUT_BASE')
    expect(body.error.details).toMatchObject({ import_vat_accounts: ['2615'] })
    expect(client.rpc).not.toHaveBeenCalledWith('correct_entry_lines_inline', expect.anything())
    expect(backfillMock).not.toHaveBeenCalled()
  })

  it('commits a rättelse that moves the fiktiv moms from 2615 to 2614', async () => {
    const client = makeClient({
      company_members: OWNER,
      journal_entries: { data: { source_type: 'bank_transaction', lines: EU_ON_2615 }, error: null },
      'rpc:correct_entry_lines_inline': committed,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ strike_line_ids: [LINE_C], lines: [{ account_number: '2614', credit_amount: 250 }] })
    expect(res.status).toBe(200)
    expect(client.rpc).toHaveBeenCalledWith('correct_entry_lines_inline', expect.anything())
  })

  it('dry run: striking the base of a correct import leaves its importmoms without one, and is refused', async () => {
    const IMPORT = [
      line(LINE_A, '4545', 1000, 0, 0),
      line(LINE_B, '4549', 0, 1000, 1),
      line(LINE_C, '2645', 250, 0, 2),
      line(LINE_D, '2615', 0, 250, 3),
    ]
    const client = makeClient(
      strikePreviewTables({
        journal_entry_lines: { data: IMPORT, error: null },
        chart_of_accounts: [{ data: [{ account_number: '4010' }, { account_number: '2440' }], error: null }, { data: [], error: null }],
      }),
    )
    mockServiceClient.mockReturnValue(client)
    const res = await post(
      { strike_line_ids: [LINE_A, LINE_B], lines: [{ account_number: '4010', debit_amount: 1000 }, { account_number: '2440', credit_amount: 1000 }] },
      '?dry_run=true',
    )
    const body = await res.json()
    expect(res.status).toBe(400)
    expect(body.error.code).toBe('IMPORT_VAT_WITHOUT_BASE')
    expect(wrote(client)).toBe(false)
  })
})

// The storno + rättelse door gives the dry run the verdict correctEntry gives
// at commit (#94): importmoms needs its ruta 50 base in the corrected lines.
describe('POST /journal-entries/:id/correct: importmoms without its base', () => {
  const post = (body: unknown, query = '') =>
    correctLines(
      request(`${BASE}/${ENTRY_ID}/correct${query}`, { method: 'POST', body: JSON.stringify(body) }),
      entryParams,
    )
  const tables = () =>
    makeClient({
      company_members: OWNER,
      journal_entries: { data: { ...POSTED, source_type: 'bank_transaction', correction_of_id: null, reverses_id: null }, error: null },
      fiscal_periods: OPEN_PERIOD,
      company_settings: NO_LOCK,
      chart_of_accounts: { data: [], error: null },
    })
  const withVatOn = (account: string) => ({
    lines: [
      { account_number: '5460', debit_amount: 1000, credit_amount: 0 },
      { account_number: '2645', debit_amount: 250, credit_amount: 0 },
      { account_number: account, debit_amount: 0, credit_amount: 250 },
      { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
    ],
  })

  it('dry run: 400 IMPORT_VAT_WITHOUT_BASE for 2615 credited with no 4545-4547 line', async () => {
    const client = tables()
    mockServiceClient.mockReturnValue(client)
    const res = await post(withVatOn('2615'), '?dry_run=true')
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('IMPORT_VAT_WITHOUT_BASE')
    expect(body.error.details).toMatchObject({ import_vat_accounts: ['2615'] })
    expect(wrote(client)).toBe(false)
  })

  it('dry run: the same purchase with its fiktiv moms on 2614 passes', async () => {
    mockServiceClient.mockReturnValue(tables())
    const res = await post(withVatOn('2614'), '?dry_run=true')
    expect(res.status).toBe(200)
  })
})

describe('POST /journal-entries/:id/correct: a reverse-charge purchase counted twice', () => {
  const post = (body: unknown, query = '') =>
    correctLines(
      request(`${BASE}/${ENTRY_ID}/correct${query}`, { method: 'POST', body: JSON.stringify(body) }),
      entryParams,
    )
  // 6541 reports ruta 21 itself in this company's kontoplan.
  const tables = () =>
    makeClient({
      company_members: OWNER,
      journal_entries: { data: { ...POSTED, correction_of_id: null, reverses_id: null }, error: null },
      fiscal_periods: OPEN_PERIOD,
      company_settings: NO_LOCK,
      chart_of_accounts: {
        data: [
          { account_number: '6541', account_name: 'Molntjänster EU', account_class: 6, default_vat_treatment: 'reverse_charge_eu_services', default_vat_rate: 0.25, vat_box: null },
        ],
        error: null,
      },
    })
  const purchase = (pair: boolean) => ({
    lines: [
      { account_number: '6541', debit_amount: 1000, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 1000 },
      ...(pair
        ? [
            { account_number: '4535', debit_amount: 1000, credit_amount: 0 },
            { account_number: '4598', debit_amount: 0, credit_amount: 1000 },
          ]
        : []),
      { account_number: '2645', debit_amount: 250, credit_amount: 0 },
      { account_number: '2614', debit_amount: 0, credit_amount: 250 },
    ],
  })

  it('dry run: 200 with warnings[] REVERSE_CHARGE_BASIS_TWICE for a 4535/4598 pair beside 6541', async () => {
    const client = tables()
    mockServiceClient.mockReturnValue(client)
    const res = await post(purchase(true), '?dry_run=true')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview.warnings).toEqual([
      expect.objectContaining({
        code: 'REVERSE_CHARGE_BASIS_TWICE',
        message_sv: expect.stringMatching(/^Rättelsen skulle räkna samma inköp två gånger/),
        message_en: expect.stringMatching(/^The correction would count the purchase twice/),
      }),
    ])
    expect(wrote(client)).toBe(false)
  })

  it('dry run: no warning for the same purchase on 6541 without the pair', async () => {
    mockServiceClient.mockReturnValue(tables())
    const res = await post(purchase(false), '?dry_run=true')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview.warnings).toBeUndefined()
  })

  it.each([
    ['more than half', 250, ['PERSONBIL_VAT_ABOVE_HALF']],
    ['half', 125, undefined],
  ])('dry run: a rättelse to the leasing of a personbil that deducts %s of its moms', async (_share, vat, codes) => {
    mockServiceClient.mockReturnValue(tables())
    const lines = [
      { account_number: '5615', debit_amount: 1250 - vat, credit_amount: 0 },
      { account_number: '2641', debit_amount: vat, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 1250 },
    ]
    const res = await post({ lines }, '?dry_run=true')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview.warnings?.map((w: { code: string }) => w.code)).toEqual(codes)
  })
})

// ---------------------------------------------------------------------------
// redate
// ---------------------------------------------------------------------------

describe('POST /journal-entries/:id/redate', () => {
  const post = (body: unknown, query = '') =>
    redate(request(`${BASE}/${ENTRY_ID}/redate${query}`, { method: 'POST', body: JSON.stringify(body) }), entryParams)
  const ORIGINAL = {
    ...POSTED,
    correction_of_id: null,
    reverses_id: null,
    lines: LINES.map(({ id: _id, ...l }) => ({ ...l, amount_in_currency: null })),
  }

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await post({ new_entry_date: '2025-09-10' })).status).toBe(401)
  })

  it('403 without bookkeeping:write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['reports:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await post({ new_entry_date: '2025-09-10' })).status).toBe(403)
  })

  it('400 without a valid new_entry_date', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await post({})).status).toBe(400)
    expect((await post({ new_entry_date: '2025-9-10' })).status).toBe(400)
  })

  it('commits through recordateEntry (storno + re-post) and answers both voucher numbers', async () => {
    const client = makeClient({ company_members: OWNER })
    mockServiceClient.mockReturnValue(client)
    recordateEntryMock.mockResolvedValue({
      reversal: { id: LINE_A, voucher_series: 'A', voucher_number: 88, entry_date: '2026-09-10' },
      corrected: { id: LINE_B, voucher_series: 'A', voucher_number: 12, entry_date: '2025-09-10' },
    })
    const res = await post({ new_entry_date: '2025-09-10' })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({
      original_id: ENTRY_ID,
      reversal_id: LINE_A,
      corrected_id: LINE_B,
      voucher_series: 'A',
      reversal_voucher_number: 88,
      corrected_voucher_number: 12,
      new_entry_date: '2025-09-10',
    })
    expect(recordateEntryMock).toHaveBeenCalledWith(client, COMPANY_ID, 'user-1', ENTRY_ID, '2025-09-10', {
      allowDeepChain: undefined,
    })
  })

  it('maps the storno flow\'s typed refusals (409 TARGET_PERIOD_LOCKED)', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    recordateEntryMock.mockRejectedValue(new TargetPeriodLockedError('2025-09-10', '2025-12-31'))
    const res = await post({ new_entry_date: '2025-09-10' })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('TARGET_PERIOD_LOCKED')
  })

  it('a dry run shows the storno and the re-posted copy, prices the entry, and posts nothing', async () => {
    const client = makeClient({
      company_members: OWNER,
      journal_entries: { data: ORIGINAL, error: null },
      company_settings: NO_LOCK,
      fiscal_periods: { data: { id: PERIOD_ID, is_closed: false, locked_at: null }, error: null },
      chart_of_accounts: { data: [{ account_number: '5410' }, { account_number: '2641' }, { account_number: '1930' }], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ new_entry_date: '2025-09-10' }, '?dry_run=true')
    expect(res.status).toBe(200)
    const { preview } = (await res.json()).data
    expect(preview).toMatchObject({ voucher: 'A42', old_entry_date: '2026-09-10', new_entry_date: '2025-09-10', total_debit: 625 })
    expect(preview.storno.lines[0]).toMatchObject({ account_number: '5410', debit_amount: 0, credit_amount: 500 })
    expect(preview.corrected.lines[0]).toMatchObject({ account_number: '5410', debit_amount: 500, credit_amount: 0 })
    // The fields the filed-momsperiod note reads off the staged row
    // (lib/pending-operations/filed-vat-note.ts): renamed, the note drops
    // without a sound.
    expect(preview).toMatchObject({
      journal_entry_id: ENTRY_ID,
      storno: { entry_date: '2026-09-10' },
      corrected: { entry_date: '2025-09-10' },
    })
    expect(recordateEntryMock).not.toHaveBeenCalled()
    expect(wrote(client)).toBe(false)
  })

  it('dry run: the same date, a closed target year and a missing entry are refused like the commit', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, journal_entries: { data: ORIGINAL, error: null } }))
    expect((await (await post({ new_entry_date: '2026-09-10' }, '?dry_run=true')).json()).error.code).toBe(
      'MEANINGLESS_CORRECTION',
    )
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: OWNER,
        journal_entries: { data: ORIGINAL, error: null },
        company_settings: NO_LOCK,
        fiscal_periods: { data: { id: PERIOD_ID, is_closed: true, locked_at: null }, error: null },
      }),
    )
    const closed = await post({ new_entry_date: '2024-09-10' }, '?dry_run=true')
    expect(closed.status).toBe(409)
    expect((await closed.json()).error.code).toBe('TARGET_PERIOD_CLOSED')
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, journal_entries: { data: null, error: null } }))
    expect((await post({ new_entry_date: '2025-09-10' }, '?dry_run=true')).status).toBe(404)
  })
})

// ---------------------------------------------------------------------------
// update-draft
// ---------------------------------------------------------------------------

describe('PATCH /journal-entries/:id (draft edit)', () => {
  const patch = (body: unknown, query = '') =>
    updateDraft(request(`${BASE}/${ENTRY_ID}${query}`, { method: 'PATCH', body: JSON.stringify(body) }), entryParams)
  const BODY = {
    fiscal_period_id: PERIOD_ID,
    entry_date: '2026-05-12',
    description: 'Bankavgift maj',
    lines: [
      { account_number: '6570', debit_amount: 60, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 60 },
    ],
  }

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await patch(BODY)).status).toBe(401)
  })

  it('403 without bookkeeping:write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['reports:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await patch(BODY)).status).toBe(403)
  })

  it('400 for a single line', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await patch({ ...BODY, lines: [BODY.lines[0]] })).status).toBe(400)
  })

  it('updates the draft through the engine', async () => {
    const client = makeClient({ company_members: OWNER })
    mockServiceClient.mockReturnValue(client)
    updateDraftEntryMock.mockResolvedValue({
      id: ENTRY_ID,
      status: 'draft',
      fiscal_period_id: PERIOD_ID,
      entry_date: '2026-05-12',
      description: 'Bankavgift maj',
      voucher_series: 'A',
      voucher_number: 0,
      notes: null,
      lines: [
        { account_number: '6570', debit_amount: '60.00', credit_amount: '0.00', line_description: null },
        { account_number: '1930', debit_amount: '0.00', credit_amount: '60.00', line_description: null },
      ],
    })
    const res = await patch(BODY)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({ id: ENTRY_ID, status: 'draft', voucher_number: 0 })
    expect(body.data.lines[0]).toEqual({ account_number: '6570', debit_amount: 60, credit_amount: 0, line_description: null, dimensions: {} })
    expect(updateDraftEntryMock).toHaveBeenCalledWith(client, COMPANY_ID, 'user-1', ENTRY_ID, expect.objectContaining({ description: 'Bankavgift maj' }))
  })

  it('answers every line\'s stored dimensions bag, custom dimensions included', async () => {
    // The edit accepts lines[].dimensions; the answer used to drop the whole
    // bag, so a caller could not see what the draft kept (rules applied).
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    updateDraftEntryMock.mockResolvedValue({
      id: ENTRY_ID,
      status: 'draft',
      fiscal_period_id: PERIOD_ID,
      entry_date: '2026-05-12',
      description: 'Bankavgift maj',
      voucher_series: 'A',
      voucher_number: 0,
      notes: null,
      lines: [
        { account_number: '6570', debit_amount: 60, credit_amount: 0, line_description: null, dimensions: { '1': 'KS01', '6': 'P001', '20': 'SYD' } },
        { account_number: '1930', debit_amount: 0, credit_amount: 60, line_description: null, dimensions: {} },
      ],
    })
    const res = await patch({
      ...BODY,
      lines: [{ ...BODY.lines[0], dimensions: { '1': 'KS01', '6': 'P001', '20': 'SYD' } }, BODY.lines[1]],
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.lines.map((l: { dimensions: unknown }) => l.dimensions)).toEqual([
      { '1': 'KS01', '6': 'P001', '20': 'SYD' },
      {},
    ])
  })

  it('dry run: a posted entry is 409 CANNOT_EDIT_NON_DRAFT and nothing is written', async () => {
    const client = makeClient({ company_members: OWNER, journal_entries: { data: { id: ENTRY_ID, status: 'posted', voucher_series: 'A' }, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await patch(BODY, '?dry_run=true')
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('CANNOT_EDIT_NON_DRAFT')
    expect(updateDraftEntryMock).not.toHaveBeenCalled()
    expect(wrote(client)).toBe(false)
  })

  it('dry run: 404 for an unknown entry, balance and period checks, then the preview', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, journal_entries: { data: null, error: null } }))
    expect((await patch(BODY, '?dry_run=true')).status).toBe(404)

    const draft = { data: { id: ENTRY_ID, status: 'draft', voucher_series: 'A' }, error: null }
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, journal_entries: draft }))
    const unbalanced = await patch(
      { ...BODY, lines: [BODY.lines[0], { account_number: '1930', debit_amount: 0, credit_amount: 50 }] },
      '?dry_run=true',
    )
    expect((await unbalanced.json()).error.code).toBe('JOURNAL_ENTRY_NOT_BALANCED')

    const client = makeClient({
      company_members: OWNER,
      journal_entries: draft,
      fiscal_periods: [
        { data: { name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }, error: null },
        { data: { id: PERIOD_ID, is_closed: false, locked_at: null }, error: null },
      ],
      company_settings: NO_LOCK,
      chart_of_accounts: { data: [{ account_number: '6570' }, { account_number: '1930' }], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await patch(BODY, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview).toMatchObject({ status: 'draft', total_debit: 60, voucher_series: 'A' })
    expect(wrote(client)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// notes
// ---------------------------------------------------------------------------

describe('PATCH /journal-entries/:id/notes', () => {
  const patch = (body: unknown, query = '') =>
    setNote(request(`${BASE}/${ENTRY_ID}/notes${query}`, { method: 'PATCH', body: JSON.stringify(body) }), entryParams)

  it('401, 403 and 400', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await patch({ notes: 'x' })).status).toBe(401)
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['reports:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await patch({ notes: 'x' })).status).toBe(403)
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['bookkeeping:write'], mode: 'live' })
    expect((await patch({ notes: 'x'.repeat(2001) })).status).toBe(400)
  })

  it('404 when no entry of this company matched', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, journal_entries: { data: null, error: null } }))
    const res = await patch({ notes: 'x' })
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
  })

  it('updates only the notes column, a blank note clears it', async () => {
    const client = makeClient({
      company_members: OWNER,
      journal_entries: { data: { id: ENTRY_ID, voucher_series: 'A', voucher_number: 42 }, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await patch({ notes: '   ' })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ journal_entry_id: ENTRY_ID, voucher_series: 'A', voucher_number: 42, notes: null })
    const update = client.calls.find((c) => c.table === 'journal_entries' && c.method === 'update')
    expect(update?.args[0]).toEqual({ notes: null })
  })

  it('a dry run shows old and new note and writes nothing', async () => {
    const client = makeClient({
      company_members: OWNER,
      journal_entries: { data: { id: ENTRY_ID, voucher_series: 'A', voucher_number: 42, status: 'posted', notes: 'Gammal' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await patch({ notes: 'Ny' }, '?dry_run=true')
    expect((await res.json()).data.preview).toMatchObject({ old_notes: 'Gammal', new_notes: 'Ny' })
    expect(wrote(client)).toBe(false)
  })

  it('409 JOURNAL_ENTRY_NOTE_PERIOD_LOCKED on a dry run in a closed period, nothing written (crm#1234)', async () => {
    const client = makeClient({
      company_members: OWNER,
      journal_entries: {
        data: { id: ENTRY_ID, voucher_series: 'A', voucher_number: 42, status: 'posted', notes: null, entry_date: '2024-11-29', fiscal_period_id: PERIOD_ID },
        error: null,
      },
      fiscal_periods: { data: { id: PERIOD_ID, is_closed: true, locked_at: '2025-02-01T00:00:00Z' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await patch({ notes: 'Ny' }, '?dry_run=true')
    expect(res.status).toBe(409)
    const { error } = await res.json()
    expect(error.code).toBe('JOURNAL_ENTRY_NOTE_PERIOD_LOCKED')
    expect(error.message).toBe('Perioden är stängd eller låst, anteckningen kan inte ändras.')
    expect(error.details).toMatchObject({
      period_status: 'closed',
      fiscal_period_id: PERIOD_ID,
      reason: 'Perioden är stängd, anteckningen kan inte ändras.',
    })
    expect(wrote(client)).toBe(false)
  })

  it('409 JOURNAL_ENTRY_NOTE_PERIOD_LOCKED when the period lock trigger refuses the write', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({
        company_members: OWNER,
        journal_entries: {
          data: null,
          error: { code: 'P0001', message: 'Cannot write to locked/closed fiscal period "Räkenskapsår 2024" (is_closed=t, locked_at=<NULL>)' },
        },
      }),
    )
    const res = await patch({ notes: 'Ny' })
    expect(res.status).toBe(409)
    const { error } = await res.json()
    expect(error.code).toBe('JOURNAL_ENTRY_NOTE_PERIOD_LOCKED')
    expect(error.message).toBe('Perioden är stängd eller låst, anteckningen kan inte ändras.')
  })
})

// ---------------------------------------------------------------------------
// no-document-required
// ---------------------------------------------------------------------------

describe('POST and DELETE /journal-entries/:id/no-document-required', () => {
  const post = (body: unknown, query = '') =>
    setNoDoc(request(`${BASE}/${ENTRY_ID}/no-document-required${query}`, { method: 'POST', body: JSON.stringify(body) }), entryParams)
  const del = (query = '') =>
    clearNoDoc(request(`${BASE}/${ENTRY_ID}/no-document-required${query}`, { method: 'DELETE' }), entryParams)

  it('401, 403 and 400', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await post({})).status).toBe(401)
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['reports:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await post({})).status).toBe(403)
    expect((await del()).status).toBe(403)
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['bookkeeping:write'], mode: 'live' })
    expect((await post({ reason: 'x'.repeat(201) })).status).toBe(400)
  })

  it('404 for an entry outside the company, writing nothing', async () => {
    const client = makeClient({ company_members: OWNER, journal_entries: { data: null, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ reason: 'Avskrivning' })
    expect(res.status).toBe(404)
    expect(wrote(client)).toBe(false)
  })

  it('upserts the sidecar flag, never the verifikat', async () => {
    const client = makeClient({ company_members: OWNER, journal_entries: { data: { ...POSTED }, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ reason: 'Avskrivning enligt plan' })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ journal_entry_id: ENTRY_ID, exempted: true, reason: 'Avskrivning enligt plan' })
    const upsert = client.calls.find((c) => c.table === 'journal_entry_no_doc_required' && c.method === 'upsert')
    expect(upsert?.args[0]).toEqual({ journal_entry_id: ENTRY_ID, company_id: COMPANY_ID, user_id: 'user-1', reason: 'Avskrivning enligt plan' })
    expect(client.calls.some((c) => c.table === 'journal_entries' && WRITES.has(c.method))).toBe(false)
  })

  it('a dry run writes nothing', async () => {
    const client = makeClient({ company_members: OWNER, journal_entries: { data: { ...POSTED }, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post({}, '?dry_run=true')
    expect((await res.json()).data.preview).toMatchObject({ journal_entry_id: ENTRY_ID, voucher_number: 42 })
    expect(wrote(client)).toBe(false)
  })

  it('DELETE clears the flag idempotently and reports whether one was removed', async () => {
    const client = makeClient({ company_members: OWNER, journal_entry_no_doc_required: { data: [], error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ journal_entry_id: ENTRY_ID, exempted: false, removed: false })
    expect(client.calls).toContainEqual({ table: 'journal_entry_no_doc_required', method: 'eq', args: ['company_id', COMPANY_ID] })

    const dry = makeClient({ company_members: OWNER, journal_entry_no_doc_required: { data: { journal_entry_id: ENTRY_ID }, error: null } })
    mockServiceClient.mockReturnValue(dry)
    expect((await (await del('?dry_run=true')).json()).data.preview).toEqual({ journal_entry_id: ENTRY_ID, currently_exempt: true })
    expect(wrote(dry)).toBe(false)
  })
})

describe('POST /journal-entries/no-document-required (batch)', () => {
  const post = (body: unknown, query = '') =>
    batchNoDoc(request(`${BASE}/no-document-required${query}`, { method: 'POST', body: JSON.stringify(body) }), companyParams)

  it('401, 403 and 400 (empty list, non-uuid, over 500)', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await post({ journal_entry_ids: [ENTRY_ID] })).status).toBe(401)
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['reports:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await post({ journal_entry_ids: [ENTRY_ID] })).status).toBe(403)
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['bookkeeping:write'], mode: 'live' })
    expect((await post({ journal_entry_ids: [] })).status).toBe(400)
    expect((await post({ journal_entry_ids: ['nope'] })).status).toBe(400)
    expect((await post({ journal_entry_ids: Array.from({ length: 501 }, () => crypto.randomUUID()) })).status).toBe(400)
  })

  it('marks only posted, document-requiring entries of this company and reports the rest as skipped', async () => {
    const client = makeClient({ company_members: OWNER, journal_entries: { data: [{ id: ENTRY_ID }], error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ journal_entry_ids: [ENTRY_ID, OTHER_ENTRY], reason: 'Bokslutspost' })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ exempted: 1, journal_entry_ids: [ENTRY_ID], skipped_ids: [OTHER_ENTRY] })
    expect(client.calls).toContainEqual({ table: 'journal_entries', method: 'eq', args: ['status', 'posted'] })
    const upsert = client.calls.find((c) => c.table === 'journal_entry_no_doc_required' && c.method === 'upsert')
    expect(upsert?.args[0]).toEqual([{ journal_entry_id: ENTRY_ID, company_id: COMPANY_ID, user_id: 'user-1', reason: 'Bokslutspost' }])
  })

  it('a dry run lists what would be marked and writes nothing', async () => {
    const client = makeClient({ company_members: OWNER, journal_entries: { data: [{ id: ENTRY_ID }], error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ journal_entry_ids: [ENTRY_ID, OTHER_ENTRY] }, '?dry_run=true')
    expect((await res.json()).data.preview).toMatchObject({ would_exempt: 1, journal_entry_ids: [ENTRY_ID], skipped_ids: [OTHER_ENTRY] })
    expect(wrote(client)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// rattelse-log
// ---------------------------------------------------------------------------

describe('GET /journal-entries/:id/rattelse-log', () => {
  const get = () => rattelseLog(request(`${BASE}/${ENTRY_ID}/rattelse-log`, { method: 'GET' }), entryParams)

  it('401 and 403 (needs reports:read)', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await get()).status).toBe(401)
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['transactions:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await get()).status).toBe(403)
  })

  it('400 for a path id that is not a UUID', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    const res = await rattelseLog(request(`${BASE}/nope/rattelse-log`, { method: 'GET' }), {
      params: Promise.resolve({ companyId: COMPANY_ID, id: 'nope' }),
    })
    expect(res.status).toBe(400)
  })

  it('404 for an entry outside the company', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, journal_entries: { data: null, error: null } }))
    const res = await get()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('JOURNAL_ENTRY_NOT_FOUND')
  })

  it('answers the log newest first with the actor label', async () => {
    const client = makeClient({
      company_members: OWNER,
      journal_entries: { data: { id: ENTRY_ID }, error: null },
      journal_entry_rattelse_log: {
        data: [
          {
            id: LINE_A,
            rattelse_type: 'lines',
            old_description: null,
            new_description: null,
            old_entry_date: null,
            new_entry_date: null,
            struck_lines: [{ account_number: '5410', debit_amount: 500, credit_amount: 0 }],
            added_lines: [{ account_number: '5420', debit_amount: 500, credit_amount: 0 }],
            actor: LINE_B,
            created_at: '2026-09-12T08:14:00Z',
            source: null,
            external_signature: null,
          },
        ],
        error: null,
      },
      profiles: { data: [{ id: LINE_B, full_name: 'Anna Svensson', email: 'anna@example.se' }], error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await get()
    expect(res.status).toBe(200)
    const body = await res.json()
    // Machine doors answer an object with qualified ids (rattelse_id).
    expect(body.data.entries).toHaveLength(1)
    expect(body.data.entries[0]).toMatchObject({ rattelse_id: LINE_A, rattelse_type: 'lines', actor: LINE_B })
    expect(body.data.entries[0].actor_label).toEqual(expect.any(String))
    expect(client.calls).toContainEqual({ table: 'journal_entry_rattelse_log', method: 'eq', args: ['company_id', COMPANY_ID] })
  })
})

// Half of a month end's currency revaluation pair is undone only whole: the
// inline rättelse functions refuse its lines and a new date of it (migration
// 20261210021600) and every door answers FX_MONTHLY_REVALUATION_CORRECTION_REFUSED
// naming the verifikat, as correctEntry does. Its text is still corrected.
describe("inline rättelse of half of a month end's currency revaluation pair", () => {
  const metadata = (body: unknown, query = '') =>
    correctMetadata(
      request(`${BASE}/${ENTRY_ID}/correct-metadata${query}`, { method: 'POST', body: JSON.stringify(body) }),
      entryParams,
    )
  const strike = (body: unknown, query = '') =>
    strikeLines(
      request(`${BASE}/${ENTRY_ID}/strike-lines${query}`, { method: 'POST', body: JSON.stringify(body) }),
      entryParams,
    )
  const SWAP = { strike_line_ids: [LINE_A], lines: [{ account_number: '5420', debit_amount: 500, credit_amount: 0 }] }
  const REVALUATION = {
    ...POSTED,
    description: 'Omvärdering utländsk valuta 2026-06-30 (månadsskifte)',
    entry_date: '2026-06-30',
    source_type: 'currency_revaluation',
    source_id: null,
  }
  const TURN_BACK = {
    ...REVALUATION,
    description: 'Återföring omvärdering utländsk valuta 2026-06-30 (månadsskifte)',
    entry_date: '2026-07-01',
    source_id: OTHER_ENTRY,
  }
  const PAIR_REFUSAL = {
    code: 'P0001',
    message:
      'Valutaomvärderingen per månadsskifte och dess återföring rättas inte var för sig. Makulera verifikatet på sitt eget datum och omvärdera per månadsskiftet igen.',
    hint: 'fx_monthly_revaluation_pair',
    details: ENTRY_ID,
  }
  /** The verifikat, no storno of it, then the återföring that turns a revaluation back. */
  const previewTables = (entry: Record<string, unknown>, turnBack: unknown[] = [{ id: OTHER_ENTRY }]) =>
    strikePreviewTables({
      journal_entries: [{ data: entry, error: null }, { data: [], error: null }, { data: turnBack, error: null }],
    })

  it.each([
    ['correct-metadata', 'correct_entry_metadata', () => metadata({ entry_date: '2026-06-29' })],
    ['strike-lines', 'correct_entry_lines_inline', () => strike(SWAP)],
  ])('%s: 409 FX_MONTHLY_REVALUATION_CORRECTION_REFUSED naming the verifikat when the RPC refuses it', async (_door, rpc, send) => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, [`rpc:${rpc}`]: { data: null, error: PAIR_REFUSAL } }))
    const res = await send()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('FX_MONTHLY_REVALUATION_CORRECTION_REFUSED')
    expect(body.error.details).toEqual({ journal_entry_id: ENTRY_ID })
    expect(body.error.message).toMatch(/omvärdera per månadsskiftet igen/)
  })

  it.each([
    ['its revaluation', REVALUATION, '2026-06-29'],
    ['its återföring', TURN_BACK, '2026-07-02'],
  ])('correct-metadata dry run: a new date of %s is refused the same way, writing nothing', async (_half, entry, newDate) => {
    const client = makeClient(previewTables(entry))
    mockServiceClient.mockReturnValue(client)
    const res = await metadata({ entry_date: newDate }, '?dry_run=true')
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('FX_MONTHLY_REVALUATION_CORRECTION_REFUSED')
    expect(body.error.details).toEqual({ journal_entry_id: ENTRY_ID })
    expect(wrote(client)).toBe(false)
  })

  it('correct-metadata dry run: its text alone is previewed', async () => {
    mockServiceClient.mockReturnValue(makeClient(previewTables(REVALUATION)))
    const res = await metadata({ description: 'Omvärdering kundfordringar i euro 2026-06-30' }, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview).toMatchObject({ changed: true, new_entry_date: '2026-06-30' })
  })

  it.each([
    ['its revaluation', REVALUATION],
    ['its återföring', TURN_BACK],
  ])('strike-lines dry run: %s is refused before any line is read, writing nothing', async (_half, entry) => {
    const client = makeClient(previewTables(entry))
    mockServiceClient.mockReturnValue(client)
    const res = await strike(SWAP, '?dry_run=true')
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('FX_MONTHLY_REVALUATION_CORRECTION_REFUSED')
    expect(body.error.details).toEqual({ journal_entry_id: ENTRY_ID })
    expect(client.calls.some((c) => c.table === 'journal_entry_lines')).toBe(false)
    expect(wrote(client)).toBe(false)
  })

  it("both dry runs: a revaluation on a month end that no återföring turns back is previewed as before (the year's revaluation run on a mid-year date)", async () => {
    mockServiceClient.mockReturnValue(makeClient(previewTables(REVALUATION, [])))
    const moved = await metadata({ entry_date: '2026-06-29' }, '?dry_run=true')
    expect(moved.status).toBe(200)
    expect((await moved.json()).data.preview).toMatchObject({ changed: true, new_entry_date: '2026-06-29' })

    mockServiceClient.mockReturnValue(makeClient(previewTables(REVALUATION, [])))
    const struck = await strike(SWAP, '?dry_run=true')
    expect(struck.status).toBe(200)
    expect((await struck.json()).data.preview.struck_lines).toEqual([expect.objectContaining({ id: LINE_A })])
  })

  it("both dry runs: the year-end close's återföring, moved by a date rättelse to 1 February, is previewed as before", async () => {
    // It names the balansdag revaluation of the year before: no revaluation of
    // its own year dated the day before turns back, so it is no half.
    const MOVED = { ...TURN_BACK, description: 'Återföring omvärdering utländsk valuta 2025-12-31', entry_date: '2026-02-01' }
    mockServiceClient.mockReturnValue(makeClient(previewTables(MOVED, [])))
    const moved = await metadata({ entry_date: '2026-02-02' }, '?dry_run=true')
    expect(moved.status).toBe(200)
    expect((await moved.json()).data.preview).toMatchObject({ changed: true, new_entry_date: '2026-02-02' })

    mockServiceClient.mockReturnValue(makeClient(previewTables(MOVED, [])))
    const struck = await strike(SWAP, '?dry_run=true')
    expect(struck.status).toBe(200)
    expect((await struck.json()).data.preview.struck_lines).toEqual([expect.objectContaining({ id: LINE_A })])
  })

  it('both dry runs fail closed when the återföring cannot be read', async () => {
    const failing = () =>
      makeClient(
        strikePreviewTables({
          journal_entries: [
            { data: REVALUATION, error: null },
            { data: [], error: null },
            { data: null, error: { code: '08006', message: 'connection reset' } },
          ],
        }),
      )
    mockServiceClient.mockReturnValue(failing())
    expect((await (await metadata({ entry_date: '2026-06-29' }, '?dry_run=true')).json()).error.code).toBe('JOURNAL_RATTELSE_FAILED')
    mockServiceClient.mockReturnValue(failing())
    expect((await (await strike(SWAP, '?dry_run=true')).json()).error.code).toBe('JOURNAL_RATTELSE_FAILED')
  })

  it('strike-lines dry run: a currency revaluation of another shape is previewed as before', async () => {
    mockServiceClient.mockReturnValue(makeClient(previewTables({ ...REVALUATION, entry_date: '2026-06-15' })))
    const res = await strike(SWAP, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview.struck_lines).toEqual([expect.objectContaining({ id: LINE_A })])
  })
})

// The verifikat a K3 transition was booked with keeps its lines and its date:
// the inline rättelse functions refuse them by a registered name (migration
// 20261210142317), every door answers it as a 409 naming the verifikat, and
// the dry runs read the same pointer, so a staged rättelse is refused before
// it is approved. Its text is still corrected.
describe("inline rättelse of the K3 transition's verifikat", () => {
  const metadata = (body: unknown, query = '') =>
    correctMetadata(
      request(`${BASE}/${ENTRY_ID}/correct-metadata${query}`, { method: 'POST', body: JSON.stringify(body) }),
      entryParams,
    )
  const strike = (body: unknown, query = '') =>
    strikeLines(
      request(`${BASE}/${ENTRY_ID}/strike-lines${query}`, { method: 'POST', body: JSON.stringify(body) }),
      entryParams,
    )
  const SWAP = { strike_line_ids: [LINE_A], lines: [{ account_number: '5420', debit_amount: 500, credit_amount: 0 }] }
  const TRANSITION = {
    ...POSTED,
    description: 'Övergång till K3 (BFNAR 2012:1 kap. 35)',
    entry_date: '2026-01-01',
    source_type: 'system',
    source_id: null,
  }
  const NAMED = { data: { id: 'k3t-1' }, error: null }
  /** The verifikat, no storno of it, and the transition naming it (or not). */
  const previewTables = (pointer: Resp = NAMED) =>
    strikePreviewTables({
      journal_entries: [{ data: TRANSITION, error: null }, { data: [], error: null }],
      k3_transitions: pointer,
    })

  it.each([
    ['correct-metadata', 'correct_entry_metadata', 'JOURNAL_RATTELSE_K3_TRANSITION_DATE', () => metadata({ entry_date: '2026-06-30' })],
    ['strike-lines', 'correct_entry_lines_inline', 'JOURNAL_RATTELSE_K3_TRANSITION_LINES', () => strike(SWAP)],
  ])('%s: 409 naming the verifikat when the RPC refuses it', async (_door, rpc, code, send) => {
    const refusal = { code: 'PT409', message: code, hint: 'reverse it (storno)', details: ENTRY_ID }
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, [`rpc:${rpc}`]: { data: null, error: refusal } }))
    const res = await send()
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe(code)
    expect(body.error.details).toEqual({ journal_entry_id: ENTRY_ID })
    expect(body.error.message).toMatch(/övergången till K3/)
  })

  it('correct-metadata dry run: a new date of it is refused the same way, writing nothing', async () => {
    const client = makeClient(previewTables())
    mockServiceClient.mockReturnValue(client)
    const res = await metadata({ entry_date: '2026-06-30' }, '?dry_run=true')
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('JOURNAL_RATTELSE_K3_TRANSITION_DATE')
    expect(body.error.details).toEqual({ journal_entry_id: ENTRY_ID })
    expect(client.calls).toContainEqual({ table: 'k3_transitions', method: 'eq', args: ['journal_entry_id', ENTRY_ID] })
    expect(wrote(client)).toBe(false)
  })

  it('correct-metadata dry run: its text alone is previewed, without reading the transition', async () => {
    const client = makeClient(previewTables())
    mockServiceClient.mockReturnValue(client)
    const res = await metadata({ description: 'Övergång till K3 per 2026-01-01' }, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview).toMatchObject({ changed: true, new_entry_date: '2026-01-01' })
    expect(client.calls.some((c) => c.table === 'k3_transitions')).toBe(false)
  })

  it('strike-lines dry run: it is refused before any line is read, writing nothing', async () => {
    const client = makeClient(previewTables())
    mockServiceClient.mockReturnValue(client)
    const res = await strike(SWAP, '?dry_run=true')
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('JOURNAL_RATTELSE_K3_TRANSITION_LINES')
    expect(body.error.details).toEqual({ journal_entry_id: ENTRY_ID })
    expect(client.calls.some((c) => c.table === 'journal_entry_lines')).toBe(false)
    expect(wrote(client)).toBe(false)
  })

  it('both dry runs: a system verifikat no transition names is previewed as before', async () => {
    const free = { data: null, error: null }
    mockServiceClient.mockReturnValue(makeClient(previewTables(free)))
    const moved = await metadata({ entry_date: '2026-06-30' }, '?dry_run=true')
    expect(moved.status).toBe(200)
    expect((await moved.json()).data.preview).toMatchObject({ changed: true, new_entry_date: '2026-06-30' })

    mockServiceClient.mockReturnValue(makeClient(previewTables(free)))
    const struck = await strike(SWAP, '?dry_run=true')
    expect(struck.status).toBe(200)
    expect((await struck.json()).data.preview.struck_lines).toEqual([expect.objectContaining({ id: LINE_A })])
  })

  it('both dry runs fail closed when the transition cannot be read', async () => {
    const failing = { data: null, error: { code: '08006', message: 'connection reset' } }
    mockServiceClient.mockReturnValue(makeClient(previewTables(failing)))
    expect((await (await metadata({ entry_date: '2026-06-30' }, '?dry_run=true')).json()).error.code).toBe('JOURNAL_RATTELSE_FAILED')
    mockServiceClient.mockReturnValue(makeClient(previewTables(failing)))
    expect((await (await strike(SWAP, '?dry_run=true')).json()).error.code).toBe('JOURNAL_RATTELSE_FAILED')
  })

  it('both dry runs: an ordinary verifikat never reads the transition', async () => {
    const client = makeClient(strikePreviewTables())
    mockServiceClient.mockReturnValue(client)
    expect((await metadata({ entry_date: '2026-09-11' }, '?dry_run=true')).status).toBe(200)
    expect((await strike(SWAP, '?dry_run=true')).status).toBe(200)
    expect(client.calls.some((c) => c.table === 'k3_transitions')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The storno track of the K3 transition's verifikat
// ---------------------------------------------------------------------------

// A move to another date is a storno and a copy: on the verifikat a booked
// K3 transition was posted with, the storno would open the transition again
// and the copy book its adjustment beside it once it is booked again
// (lib/core/bookkeeping/own-correction-flow.ts). recordateEntry refuses it
// before anything is written, and the dry run (v1 ?dry_run=true and the MCP
// staging of gnubok_redate_entry) reads the same pointer, so nothing that
// could only fail is staged. Återför stays the way.
describe("POST /journal-entries/:id/redate: the K3 transition's verifikat", () => {
  const post = (body: unknown, query = '') =>
    redate(request(`${BASE}/${ENTRY_ID}/redate${query}`, { method: 'POST', body: JSON.stringify(body) }), entryParams)
  const TRANSITION = {
    ...POSTED,
    description: 'Övergång till K3 (BFNAR 2012:1 kap. 35)',
    entry_date: '2026-01-01',
    source_type: 'system',
    source_id: null,
    correction_of_id: null,
    reverses_id: null,
    lines: [
      { account_number: '2091', debit_amount: 20600, credit_amount: 0, line_description: null, currency: 'SEK', amount_in_currency: null, dimensions: {}, sort_order: 0 },
      { account_number: '2240', debit_amount: 0, credit_amount: 20600, line_description: null, currency: 'SEK', amount_in_currency: null, dimensions: {}, sort_order: 1 },
    ],
  }
  const NAMED = { data: { id: 'k3t-1' }, error: null }
  /** The tables the redate preview reads, the transition naming the verifikat (or not). */
  const previewTables = (pointer: Resp = NAMED) => ({
    company_members: OWNER,
    journal_entries: { data: TRANSITION, error: null },
    company_settings: NO_LOCK,
    fiscal_periods: { data: { id: PERIOD_ID, is_closed: false, locked_at: null }, error: null },
    k3_transitions: pointer,
    chart_of_accounts: { data: [{ account_number: '2091' }, { account_number: '2240' }], error: null },
  })

  it('a dry run refuses it with 409 naming the verifikat, and writes nothing', async () => {
    const client = makeClient(previewTables())
    mockServiceClient.mockReturnValue(client)
    const res = await post({ new_entry_date: '2026-06-30' }, '?dry_run=true')
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('K3_TRANSITION_CORRECTION_OWN_FLOW')
    expect(body.error.details).toEqual({ journal_entry_id: ENTRY_ID })
    expect(body.error.message).toMatch(/övergången till K3.*Återför det med storno/)
    expect(client.calls).toContainEqual({ table: 'k3_transitions', method: 'eq', args: ['journal_entry_id', ENTRY_ID] })
    expect(recordateEntryMock).not.toHaveBeenCalled()
    expect(wrote(client)).toBe(false)
  })

  it("the commit answers recordateEntry's refusal as the same 409", async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    recordateEntryMock.mockRejectedValue(new K3TransitionCorrectionOwnFlowError(ENTRY_ID))
    const res = await post({ new_entry_date: '2026-06-30' })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('K3_TRANSITION_CORRECTION_OWN_FLOW')
    expect(body.error.details).toEqual({ journal_entry_id: ENTRY_ID })
  })

  it('a dry run previews a system verifikat no transition names as before', async () => {
    const client = makeClient(previewTables({ data: null, error: null }))
    mockServiceClient.mockReturnValue(client)
    const res = await post({ new_entry_date: '2026-06-30' }, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview).toMatchObject({ old_entry_date: '2026-01-01', new_entry_date: '2026-06-30' })
    expect(wrote(client)).toBe(false)
  })

  it('a dry run fails closed when the transition cannot be read', async () => {
    mockServiceClient.mockReturnValue(makeClient(previewTables({ data: null, error: { code: '08006', message: 'connection reset' } })))
    const res = await post({ new_entry_date: '2026-06-30' }, '?dry_run=true')
    expect(res.status).toBe(500)
    expect((await res.json()).error.code).toBe('BOOKKEEPING_DATABASE_ERROR')
  })

  it('a dry run of an ordinary verifikat never reads the transition', async () => {
    const client = makeClient({ ...previewTables(), journal_entries: { data: { ...TRANSITION, source_type: 'manual' }, error: null } })
    mockServiceClient.mockReturnValue(client)
    expect((await post({ new_entry_date: '2026-06-30' }, '?dry_run=true')).status).toBe(200)
    expect(client.calls.some((c) => c.table === 'k3_transitions')).toBe(false)
  })
})
