/**
 * The firm's time register on the v1 door: /byra/time-entries,
 * /byra/time-weeks and /byra/work-without-time, company-less.
 *
 * The service role is a table mock answering what the database would; the
 * byrå membership and the names are mocked. Under test: auth, scopes,
 * validation, the key's allowlist, dry run and the wire format. What the
 * tables themselves refuse is tests/pg/byra-time-register.pg.test.ts, and
 * the same layer against a real database tests/tool-pg/byra-time.tool.test.ts.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

const mocks = vi.hoisted(() => ({ membership: vi.fn(), names: vi.fn() }))
vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: (...a: unknown[]) => mocks.membership(...a) }))
vi.mock('@/lib/attribution/person-names', () => ({ resolvePersonNames: (...a: unknown[]) => mocks.names(...a) }))

import { createServiceClientNoCookies, validateApiKey } from '@/lib/auth/api-keys'
import { GET as LIST, POST } from '../route'
import { DELETE, PATCH } from '../[id]/route'
import { GET as WEEKS } from '../../time-weeks/route'
import { PUT as LOCK } from '../../time-weeks/[week]/route'
import { GET as WITHOUT_TIME } from '../../work-without-time/route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const TEAM = '2a7a9e8c-4c2e-4a68-9a1a-4f0f6f3f2a10'
const ALFA = '8fd5b1f4-0000-4000-8000-000000000001'
const BETA = '8fd5b1f4-0000-4000-8000-000000000002'
const SARA = '0d1d0000-0000-4000-8000-000000000003'
const JOHAN = '0d1d0000-0000-4000-8000-000000000004'
const ENTRY = '5b2d7c1e-3f0a-4e7b-9c5d-1a2b3c4d5e6f'

const row = (extra: Record<string, unknown> = {}) => ({
  id: ENTRY,
  user_id: SARA,
  kind: 'client',
  company_id: ALFA,
  client_name: 'Alfa AB',
  activity: 'Lön',
  worked_on: '2026-12-16',
  hours: 1.5,
  billable_hours: 1.5,
  note: null,
  source: 'api',
  external_reference: 'p-1',
  created_at: '2026-12-16T14:00:00Z',
  updated_at: '2026-12-16T14:00:00Z',
  ...extra,
})
const key = (extra: Record<string, unknown> = {}) => ({
  userId: SARA,
  companyId: null,
  apiKeyId: 'ak_1',
  apiKeyName: 'Byråns planering',
  scopes: ['time:read', 'time:write'],
  mode: 'live',
  allowedCompanyIds: null,
  readOnlyCompanyIds: null,
  ...extra,
})

type Handler = (request: Request, ctx: never) => Promise<Response>
interface Body {
  data: Record<string, unknown> & { entries: Array<Record<string, unknown>>; weeks: unknown[]; days: unknown[]; preview: { entries: Array<Record<string, unknown>> } }
  error: { code: string; details?: Record<string, unknown> }
}
async function call(handler: unknown, method: string, path: string, options: { body?: unknown; params?: Record<string, string> } = {}) {
  const request = new Request(`https://x.test/api/v1/byra/${path}`, {
    method,
    headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Content-Type': 'application/json' },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
  const response = await (handler as Handler)(request, { params: options.params ? Promise.resolve(options.params) : undefined } as never)
  return parseJsonResponse<Body>(response)
}

let db: ReturnType<typeof createTableMockSupabase>
beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue(key())
  mocks.membership.mockResolvedValue({ teamId: TEAM, teamName: 'Byrån', role: 'member' })
  mocks.names.mockResolvedValue(new Map([[SARA, 'Sara Lind']]))
  db = createTableMockSupabase({
    'rpc:byra_task_clients_for': { data: [{ team_id: TEAM, company_id: ALFA }] },
    team_members: { data: [{ user_id: SARA }, { user_id: JOHAN }] },
    byra_time_entries: { data: [row()] },
  })
  ;(createServiceClientNoCookies as ReturnType<typeof vi.fn>).mockReturnValue(db.supabase)
})

describe('auth and scope', () => {
  it('answers 401 without a valid key and 403 without the scope', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await call(LIST, 'GET', 'time-entries')).status).toBe(401)
    mockValidate.mockResolvedValue(key({ scopes: ['companies:read', 'tasks:write'] }))
    expect((await call(LIST, 'GET', 'time-entries')).status).toBe(403)
    mockValidate.mockResolvedValue(key({ scopes: ['time:read'] }))
    expect((await call(POST, 'POST', 'time-entries', { body: { entries: [{ external_reference: 'a', company_id: ALFA, date: '2026-12-16', hours: 1 }] } })).status).toBe(403)
  })

  it('answers 404 when the key’s user is in no byrå team', async () => {
    mocks.membership.mockResolvedValue(null)
    const { status, body } = await call(LIST, 'GET', 'time-entries')
    expect([status, body.error.code]).toEqual([404, 'NOT_FOUND'])
  })
})

describe('GET /byra/time-entries', () => {
  it('lists the hours with names, a member their own only', async () => {
    const { status, body } = await call(LIST, 'GET', 'time-entries?from=2026-12-01&kind=client')
    expect(status).toBe(200)
    const [entry] = body.data as unknown as Array<Record<string, unknown>>
    expect(entry).toMatchObject({ time_entry_id: ENTRY, user_name: 'Sara Lind', date: '2026-12-16', hours: 1.5 })
    expect(entry).not.toHaveProperty('id')
    expect(db.findCalls('byra_time_entries', 'eq')).toEqual(expect.arrayContaining([['team_id', TEAM], ['user_id', SARA], ['kind', 'client']]))
    expect(db.findCall('byra_time_entries', 'gte')).toEqual(['worked_on', '2026-12-01'])
  })

  it('gives an owner the team’s client hours too, and never others’ internal hours or absence', async () => {
    mocks.membership.mockResolvedValue({ teamId: TEAM, teamName: 'Byrån', role: 'owner' })
    await call(LIST, 'GET', 'time-entries')
    expect(db.findCall('byra_time_entries', 'or')).toEqual([`user_id.eq.${SARA},kind.eq.client`])
  })

  it('keeps a key limited to some companies to the hours of those', async () => {
    mockValidate.mockResolvedValue(key({ allowedCompanyIds: [ALFA] }))
    await call(LIST, 'GET', 'time-entries')
    expect(db.findCall('byra_time_entries', 'in')).toEqual(['company_id', [ALFA]])
    const { body } = await call(LIST, 'GET', `time-entries?company_id=${BETA}`)
    expect(body.data).toEqual([])
  })

  it('answers 400 for a filter that is none', async () => {
    for (const query of ['from=igår', 'kind=lunch', 'company_id=x', 'updated_since=']) {
      expect((await call(LIST, 'GET', `time-entries?${query}`)).status, query).toBe(400)
    }
  })
})

describe('POST /byra/time-entries', () => {
  const entries = [{ external_reference: 'p-1', company_id: ALFA, activity: 'Lön', date: '2026-12-16', hours: 1.5 }]

  it('upserts on the reference, as the key’s user', async () => {
    const { status, body } = await call(POST, 'POST', 'time-entries', { body: { entries } })
    expect(status).toBe(200)
    expect(body.data.entries[0]).toMatchObject({ time_entry_id: ENTRY, external_reference: 'p-1' })
    const [rows, options] = db.findCall('byra_time_entries', 'upsert') as [Array<Record<string, unknown>>, unknown]
    expect(rows[0]).toMatchObject({ team_id: TEAM, user_id: SARA, created_by: SARA, source: 'api', billable_hours: 1.5 })
    expect(options).toEqual({ onConflict: 'team_id,external_reference' })
  })

  it('writes nothing in a dry run: a new entry has no id yet', async () => {
    db.setTable('byra_time_entries', { data: [] })
    const { status, body } = await call(POST, 'POST', 'time-entries?dry_run=true', { body: { entries } })
    expect(status).toBe(200)
    expect(body.data.preview.entries[0]).toMatchObject({ time_entry_id: null, external_reference: 'p-1' })
    expect(db.findCall('byra_time_entries', 'upsert')).toBeUndefined()
  })

  it('answers 400 without a reference, and 403 for a client outside the key or another person’s hours', async () => {
    expect((await call(POST, 'POST', 'time-entries', { body: { entries: [{ ...entries[0], external_reference: undefined }] } })).status).toBe(400)
    expect((await call(POST, 'POST', 'time-entries', { body: { entries: [{ ...entries[0], user_id: JOHAN }] } })).status).toBe(403)
    mockValidate.mockResolvedValue(key({ allowedCompanyIds: [BETA] }))
    expect((await call(POST, 'POST', 'time-entries', { body: { entries } })).status).toBe(403)
    expect(db.findCall('byra_time_entries', 'upsert')).toBeUndefined()
  })

  it('answers 409 for a reference another person’s hours carry', async () => {
    db.setTable('byra_time_entries', { data: [row({ user_id: JOHAN })] })
    const { status, body } = await call(POST, 'POST', 'time-entries', { body: { entries } })
    expect([status, body.error.details]).toEqual([409, { external_references: ['p-1'] }])
  })
})

describe('PATCH and DELETE /byra/time-entries/{id}', () => {
  beforeEach(() => db.setTable('byra_time_entries', (chain) => ({ data: chain.some((c) => c.method === 'delete') ? [{ id: ENTRY }] : row({ hours: 2, billable_hours: 2 }) })))

  it('changes and removes one entry', async () => {
    const changed = await call(PATCH, 'PATCH', `time-entries/${ENTRY}`, { body: { hours: 2 }, params: { id: ENTRY } })
    expect([changed.status, changed.body.data.time_entry_id]).toEqual([200, ENTRY])
    const removed = await call(DELETE, 'DELETE', `time-entries/${ENTRY}`, { params: { id: ENTRY } })
    expect([removed.status, removed.body.data]).toEqual([200, { time_entry_id: ENTRY, deleted: true }])
  })

  it('answers 404 for an entry on a client outside the key', async () => {
    mockValidate.mockResolvedValue(key({ allowedCompanyIds: [BETA] }))
    expect((await call(PATCH, 'PATCH', `time-entries/${ENTRY}`, { body: { hours: 2 }, params: { id: ENTRY } })).status).toBe(404)
    expect((await call(DELETE, 'DELETE', `time-entries/${ENTRY}`, { params: { id: ENTRY } })).status).toBe(404)
  })
})

describe('a client the key may only read', () => {
  beforeEach(() => mockValidate.mockResolvedValue(key({ allowedCompanyIds: [ALFA, BETA], readOnlyCompanyIds: [ALFA] })))

  it('has its hours read, and neither added to, changed, moved nor removed', async () => {
    expect((await call(LIST, 'GET', 'time-entries')).status).toBe(200)
    db.setTable('byra_time_entries', { data: row() })
    const at = { params: { id: ENTRY } }
    const refused = [
      await call(POST, 'POST', 'time-entries', { body: { entries: [{ external_reference: 'n-1', company_id: ALFA, date: '2026-12-16', hours: 1 }] } }),
      await call(PATCH, 'PATCH', `time-entries/${ENTRY}`, { ...at, body: { hours: 2 } }),
      await call(PATCH, 'PATCH', `time-entries/${ENTRY}`, { ...at, body: { company_id: BETA } }),
      await call(DELETE, 'DELETE', `time-entries/${ENTRY}`, at),
    ]
    for (const { status, body } of refused) expect([status, body.error.code, body.error.details?.code]).toEqual([403, 'FORBIDDEN', 'CONNECTION_READ_ONLY'])
  })

  it('keeps an entry a repeated reference would move to another client', async () => {
    db.setTable('rpc:byra_task_clients_for', { data: [{ team_id: TEAM, company_id: BETA }] })
    const { body } = await call(POST, 'POST', 'time-entries', { body: { entries: [{ external_reference: 'p-1', company_id: BETA, date: '2026-12-16', hours: 1 }] } })
    expect(body.error.details?.code).toBe('CONNECTION_READ_ONLY')
    expect(db.findCall('byra_time_entries', 'upsert')).toBeUndefined()
  })
})

describe('/byra/time-weeks', () => {
  it('sums per person and week, and refuses a key limited to some companies', async () => {
    const week = { user_id: SARA, week_start: '2026-12-14', worked_hours: 8, billable_hours: 6, internal_hours: 2, absence_hours: 0, locked_at: null }
    db.setTable('rpc:byra_time_week_totals_for', { data: [{ team_id: TEAM, ...week }] })
    const { status, body } = await call(WEEKS, 'GET', 'time-weeks?from=2026-12-14&to=2026-12-20')
    expect([status, body.data.weeks]).toEqual([200, [{ ...week, user_name: 'Sara Lind' }]])
    expect((await call(WEEKS, 'GET', 'time-weeks?from=2026-12-14')).status).toBe(400)
    mockValidate.mockResolvedValue(key({ allowedCompanyIds: [ALFA] }))
    expect((await call(WEEKS, 'GET', 'time-weeks?from=2026-12-14&to=2026-12-20')).status).toBe(403)
  })

  it('locks a week from any day of it', async () => {
    db.setTable('byra_time_weeks', { data: { locked_at: '2026-12-18T15:00:00Z' } })
    const { status, body } = await call(LOCK, 'PUT', 'time-weeks/2026-12-16', { body: { locked: true }, params: { week: '2026-12-16' } })
    expect([status, body.data]).toEqual([200, { user_id: SARA, week_start: '2026-12-14', locked_at: '2026-12-18T15:00:00Z' }])
    expect((await call(LOCK, 'PUT', 'time-weeks/vecka', { body: { locked: true }, params: { week: 'vecka' } })).status).toBe(400)
  })
})

describe('/byra/work-without-time', () => {
  const RANGE = 'work-without-time?from=2026-12-14&to=2026-12-20'
  beforeEach(() => {
    db.setTable('rpc:byra_task_clients_for', { data: [{ team_id: TEAM, company_id: ALFA }, { team_id: TEAM, company_id: BETA }] })
    db.setTable('companies', { data: [{ id: ALFA, name: 'Alfa' }, { id: BETA, name: 'Beta AB' }] })
    db.setTable('company_settings', { data: [{ company_id: ALFA, company_name: 'Alfa AB' }] })
    db.setTable('byra_time_weeks', { data: [] })
    db.setTable('journal_entries', {
      data: [
        { company_id: ALFA, source_type: 'manual', committed_at: '2026-12-16T09:00:00Z' },
        { company_id: ALFA, source_type: 'vat_settlement', committed_at: '2026-12-17T09:00:00Z' },
        { company_id: BETA, source_type: 'bank_transaction', committed_at: '2026-12-17T10:00:00Z' },
      ],
    })
  })

  it('answers 401 without a valid key, 403 without the scope and 400 without a range of at most 31 days', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await call(WITHOUT_TIME, 'GET', RANGE)).status).toBe(401)
    mockValidate.mockResolvedValue(key({ scopes: ['companies:read'] }))
    expect((await call(WITHOUT_TIME, 'GET', RANGE)).status).toBe(403)
    mockValidate.mockResolvedValue(key())
    for (const query of ['', '?from=2026-12-14', '?from=2026-12-14&to=2026-12-13', '?from=2026-12-01&to=2027-01-01']) {
      expect((await call(WITHOUT_TIME, 'GET', `work-without-time${query}`)).status).toBe(400)
    }
    expect((await call(WITHOUT_TIME, 'GET', 'work-without-time?from=2026-12-01&to=2026-12-31')).status).toBe(200)
  })

  it('answers 404 for a user in no firm', async () => {
    mocks.membership.mockResolvedValue(null)
    expect((await call(WITHOUT_TIME, 'GET', RANGE)).status).toBe(404)
  })

  it('lists the days without hours, by the name the app shows', async () => {
    // The register holds Sara's hours on Alfa for the 16th.
    const { status, body } = await call(WITHOUT_TIME, 'GET', RANGE)
    const at = (time: string) => ({ first_at: time, last_at: time })
    expect([status, body.data.days]).toEqual([
      200,
      [
        { company_id: ALFA, client_name: 'Alfa AB', date: '2026-12-17', ...at('2026-12-17T09:00:00.000Z'), work: [{ kind: 'vat', count: null }] },
        { company_id: BETA, client_name: 'Beta AB', date: '2026-12-17', ...at('2026-12-17T10:00:00.000Z'), work: [{ kind: 'vouchers', count: 1 }] },
      ],
    ])
  })

  it('reads the key’s own user alone, also for an owner', async () => {
    mocks.membership.mockResolvedValue({ teamId: TEAM, teamName: 'Byrån', role: 'owner' })
    await call(WITHOUT_TIME, 'GET', RANGE)
    expect(db.findCalls('journal_entries', 'eq')).toContainEqual(['committed_by', SARA])
    expect(db.findCalls('byra_time_entries', 'eq')).toContainEqual(['user_id', SARA])
    expect(db.findCalls('supplier_invoices', 'eq')).toEqual([['approved_by', SARA]])
  })

  it('reads only the companies of a limited key', async () => {
    mockValidate.mockResolvedValue(key({ allowedCompanyIds: [BETA] }))
    await call(WITHOUT_TIME, 'GET', RANGE)
    expect(db.findCall('journal_entries', 'in')).toEqual(['company_id', [BETA]])
    expect(db.findCall('salary_runs', 'in')).toEqual(['company_id', [BETA]])
  })

  it('leaves out a locked week', async () => {
    db.setTable('byra_time_weeks', { data: [{ week_start: '2026-12-14' }] })
    expect((await call(WITHOUT_TIME, 'GET', RANGE)).body.data.days).toEqual([])
  })
})
