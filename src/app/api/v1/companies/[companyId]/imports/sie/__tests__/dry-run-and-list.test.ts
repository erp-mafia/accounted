/**
 * POST /api/v1/companies/:companyId/imports/sie?dry_run=true and
 * GET /api/v1/companies/:companyId/imports/sie, through the real wrapper and
 * the real preview (src/lib/import/sie-job-preview.ts, whose own cases are in
 * its test). Only auth, the client and what would write are doubles.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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

const { submitSIEJobMock, afterMock } = vi.hoisted(() => ({ submitSIEJobMock: vi.fn(), afterMock: vi.fn() }))

vi.mock('@/lib/import/sie-jobs', async (load) => ({
  ...await load<typeof import('@/lib/import/sie-jobs')>(), submitSIEJob: submitSIEJobMock,
}))
vi.mock('next/server', async (load) => ({ ...await load<typeof import('next/server')>(), after: afterMock }))
vi.mock('@/lib/import/sie-job-worker', () => ({ runSIEWorker: vi.fn() }))
vi.mock('@/lib/vat/filing-record-store', () => ({ listVatFilings: vi.fn(async () => []) }))
vi.mock('@/lib/import/sie-continuity', async (load) => ({
  ...await load<typeof import('@/lib/import/sie-continuity')>(), diagnoseOpeningBalanceContinuity: vi.fn(async () => null),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { GET, POST } from '../route'
import { createTableMockSupabase } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const URL_BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/imports/sie`
const params = { params: Promise.resolve({ companyId: COMPANY_ID }) }
const AUTH = { Authorization: 'Bearer test-fixture-not-a-real-key' }

const SIE = [
  '#FLAGGA 0',
  '#SIETYP 4',
  '#FNAMN "Exempelbolaget AB"',
  '#ORGNR 556677-8899',
  '#RAR 0 20260101 20261231',
  '#KONTO 1930 "Bank"',
  '#KONTO 3001 "Försäljning"',
  '#VER A 1 20260304 "Dagskassa"',
  '{',
  '#TRANS 1930 {} 100.00',
  '#TRANS 3001 {} -100.00',
  '}',
].join('\n')

const importRow = (id: string, over: Record<string, unknown> = {}) => ({
  id, filename: 'kassa.se', status: 'completed', job_state: 'completed', job_kind: 'import',
  fiscal_period_id: 'fp-1', fiscal_year_start: '2026-01-01', fiscal_year_end: '2026-12-31',
  transactions_count: 12, base_import_id: null, error_message: null,
  created_at: '2026-12-01T08:00:00.000Z', imported_at: '2026-12-01T08:01:00.000Z', undone_at: null, ...over,
})

function books(config: { orgNumber?: string; admission?: unknown; imports?: unknown[] } = {}) {
  const mock = createTableMockSupabase({
    company_members: { data: { company_id: COMPANY_ID, role: 'owner' } },
    companies: { data: { org_number: config.orgNumber ?? '5566778899', entity_type: 'aktiebolag' } },
    company_settings: { data: { org_number: config.orgNumber ?? '5566778899' } },
    sie_account_mappings: { data: [] },
    sie_imports: { data: config.imports ?? [] },
    fiscal_periods: {
      data: {
        id: 'fp-1', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31',
        is_closed: false, locked_at: null, closed_externally: null, closing_entry_id: null,
      },
    },
    'rpc:sie_import_admission_refusal': { data: config.admission ?? null },
  })
  mockServiceClient.mockReturnValue(mock.supabase)
  return mock
}

function submit(query: string, options?: Record<string, unknown>, headers: Record<string, string> = {}) {
  const fd = new FormData()
  fd.append('file', new File([SIE], 'kassa.se', { type: 'application/octet-stream' }))
  if (options) fd.append('options', JSON.stringify(options))
  return POST(new Request(`${URL_BASE}${query}`, { method: 'POST', headers: { ...AUTH, ...headers }, body: fd }), params)
}

function key(over: Record<string, unknown> = {}) {
  mockValidate.mockResolvedValue({
    userId: 'user-1', companyId: COMPANY_ID, apiKeyId: 'ak_1',
    scopes: ['bookkeeping:write', 'reports:read'], mode: 'live', ...over,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SIE_IMPORT_JOBS', 'true')
  key()
  books()
  submitSIEJobMock.mockResolvedValue({ id: 'op-1', job_state: 'queued', fiscal_period_id: 'fp-1' })
})
afterEach(() => vi.unstubAllEnvs())

function expectNothingStarted() {
  expect(submitSIEJobMock).not.toHaveBeenCalled()
  expect(afterMock).not.toHaveBeenCalled()
}

describe('POST /imports/sie?dry_run=true', () => {
  it('answers what the import would do and starts nothing', async () => {
    const { calls } = books()
    const res = await submit('?dry_run=true')

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const { data } = await res.json()
    expect(data.dry_run).toBe(true)
    expect(data.preview).toMatchObject({
      mode: 'import',
      file: { filename: 'kassa.se', voucher_count: 1, transaction_line_count: 2, fiscal_year: { start: '2026-01-01', end: '2026-12-31' } },
      fiscal_period_id: 'fp-1',
      org_number_match: true,
      validation: { valid: true, errors: [] },
      append: null,
    })
    expectNothingStarted()
    expect(calls.filter((c) => c.table === 'sie_imports' && c.method !== 'select')).toEqual([])
    expect(calls.filter((c) => ['fiscal_periods', 'sie_account_mappings'].includes(c.table) &&
      ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
  })

  it('previews on the X-Dry-Run header too', async () => {
    const res = await submit('', undefined, { 'X-Dry-Run': 'true' })
    expect(res.status).toBe(200)
    expectNothingStarted()
  })

  it('imports without the flag', async () => {
    const res = await submit('')
    expect(res.status).toBe(202)
    expect(submitSIEJobMock).toHaveBeenCalledTimes(1)
  })

  it('previews for a test key, which the import used to refuse', async () => {
    key({ mode: 'test' })
    const res = await submit('')
    expect(res.status).toBe(200)
    expect((await res.json()).data.dry_run).toBe(true)
    expectNothingStarted()
  })

  it('refuses a year that is already imported as the import does', async () => {
    books({ admission: { reason: 'existing_import', import_id: 'imp-1' } })
    const res = await submit('?dry_run=true')
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SIE_IMPORT_PERIOD_ALREADY_IMPORTED')
    expectNothingStarted()
  })

  it('refuses while another import is not finished', async () => {
    books({ admission: { reason: 'unfinished_import', import_id: 'imp-1' } })
    const res = await submit('?dry_run=true')
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SIE_IMPORT_UNFINISHED')
  })

  it('refuses another organisation\'s file with both numbers', async () => {
    books({ orgNumber: '5599887766' })
    const res = await submit('?dry_run=true')
    expect(res.status).toBe(409)
    const { error } = await res.json()
    expect(error.code).toBe('SIE_IMPORT_ORG_NUMBER_MISMATCH')
    expect(error.details).toMatchObject({ file_org_number: '556677-8899', company_org_number: '5599887766' })
  })

  it('says that a replacement cannot be previewed instead of previewing something else', async () => {
    const res = await submit('?dry_run=true', { onExistingPeriod: 'replace', supersedesImportId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })
    expect(res.status).toBe(400)
    const { error } = await res.json()
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.details.field).toBe('options.onExistingPeriod')
    expectNothingStarted()
  })

  describe('include=lines', () => {
    const appendBooks = () => {
      const mock = books()
      mock.setTable('sie_imports', (calls: Array<{ method: string; args: unknown[] }>) =>
        calls.some((c) => c.method === 'eq' && c.args[0] === 'file_hash') ? { data: [] } : { data: { id: 'base-import' } })
      mock.setTable('chart_of_accounts', { data: [{ id: 'acc-1930', account_number: '1930' }, { id: 'acc-3001', account_number: '3001' }] })
      mock.setTable('voucher_sequences', { data: [] })
      mock.setTable('rpc:sie_append_plan', { data: [{ sourceOrdinal: 0, verdict: 'new', entryId: null, voucher: null }] })
      return mock
    }
    const APPEND = { onExistingPeriod: 'append' }

    it('answers the lines each voucher would be booked with', async () => {
      appendBooks()
      const res = await submit('?dry_run=true&include=lines', APPEND)
      expect(res.status).toBe(200)
      const { append } = (await res.json()).data.preview
      expect(append.vouchers[0]).toMatchObject({
        source_voucher: 'A1', would_add: true,
        lines: [
          { account_number: '1930', debit_amount: 100, credit_amount: 0, line_description: null, dimensions: {} },
          { account_number: '3001', debit_amount: 0, credit_amount: 100, line_description: null, dimensions: {} },
        ],
      })
      expect(append.lines_truncated).toBe(false)
      expectNothingStarted()
    })

    it('answers no lines without it', async () => {
      appendBooks()
      const { append } = (await (await submit('?dry_run=true', APPEND)).json()).data.preview
      expect(append.vouchers).toHaveLength(1)
      expect(append.vouchers[0]).not.toHaveProperty('lines')
      expect(append).not.toHaveProperty('lines_truncated')
    })

    it('refuses any other value', async () => {
      const res = await submit('?dry_run=true&include=line')
      expect(res.status).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
      expectNothingStarted()
    })

    // The documented commit is the same request without dry_run.
    it('leaves the import itself as it is', async () => {
      expect((await submit('?include=lines', APPEND)).status).toBe(202)
      expect(submitSIEJobMock).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(submitSIEJobMock.mock.calls[0][5])).not.toContain('includeLines')
    })
  })

  it('rejects unknown options as the import does', async () => {
    expect((await submit('?dry_run=true', { updateAccountNamez: true })).status).toBe(400)
  })

  it('needs the import\'s own scope', async () => {
    key({ scopes: ['reports:read'] })
    expect((await submit('?dry_run=true')).status).toBe(403)
  })
})

describe('GET /imports/sie', () => {
  const list = (query = '') => GET(new Request(`${URL_BASE}${query}`, { headers: AUTH }), params)

  it('lists the company\'s imports and which of them stand in the books', async () => {
    const { findCalls } = books({ imports: [importRow('imp-2', { status: 'undone', job_state: 'undone' }), importRow('imp-1')] })
    const res = await list()

    expect(res.status).toBe(200)
    const { data, meta } = await res.json()
    expect(data.map((i: { import_id: string; in_place: boolean }) => [i.import_id, i.in_place]))
      .toEqual([['imp-2', false], ['imp-1', true]])
    expect(data[1]).toMatchObject({
      filename: 'kassa.se', status: 'completed', fiscal_year_start: '2026-01-01', fiscal_year_end: '2026-12-31', vouchers_written: 12,
    })
    expect(meta.next_cursor).toBeUndefined()
    expect(findCalls('sie_imports', 'eq')).toContainEqual(['company_id', COMPANY_ID])
  })

  it('answers an empty list for a company without imports', async () => {
    const res = await list()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual([])
  })

  it('pages by cursor', async () => {
    const [newer, older] = ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2']
    const { findCall } = books({ imports: [importRow(newer), importRow(older)] })
    const first = await (await list('?limit=1')).json()
    expect(first.data.map((i: { import_id: string }) => i.import_id)).toEqual([newer])
    expect(findCall('sie_imports', 'limit')).toEqual([2])

    const next = books({ imports: [importRow(older)] })
    const second = await (await list(`?limit=1&cursor=${encodeURIComponent(first.meta.next_cursor)}`)).json()
    expect(second.data.map((i: { import_id: string }) => i.import_id)).toEqual([older])
    // Older than the last row of the page before.
    expect(next.findCall('sie_imports', 'or')?.[0]).toContain(newer)
  })

  it('needs reports:read', async () => {
    key({ scopes: ['bookkeeping:write'] })
    expect((await list()).status).toBe(403)
  })

  it('refuses a request without a valid key', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await list()).status).toBe(401)
  })

  it('answers a failed read as a server error, not an empty list', async () => {
    const mock = books()
    mock.setTable('sie_imports', { data: null, error: { message: 'boom' } })
    expect((await list()).status).toBe(500)
  })
})
