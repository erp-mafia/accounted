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
import { diagnoseOpeningBalanceContinuity } from '@/lib/import/sie-continuity'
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
    'rpc:sie_import_prior_activity': { data: false },
  })
  mockServiceClient.mockReturnValue(mock.supabase)
  return mock
}

function submit(query: string, options?: Record<string, unknown>, headers: Record<string, string> = {}, content = SIE) {
  const fd = new FormData()
  fd.append('file', new File([content], 'kassa.se', { type: 'application/octet-stream' }))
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

  // The one rule every door reads (sie-amounts-without-target.ts). This route
  // had a check of its own that refused a file for any such account on a voucher.
  describe('an account without a target', () => {
    const FORTNOX = SIE.replace('#KONTO 3001 "Försäljning"', '#KONTO 3001 "Försäljning"\n#KONTO 0099 "Systemkonto"')
    const NETS_TO_ZERO = '\n#VER A 2 20260305 "Systemverifikat"\n{\n#TRANS 0099 {} 50.00\n#TRANS 0099 {} -50.00\n}'
    const CARRIES_AN_AMOUNT = '\n#VER A 2 20260305 "Kostnad"\n{\n#TRANS 0099 {} 50.00\n#TRANS 1930 {} -50.00\n}'

    it('does not stop the import when it nets to zero in its verifikat', async () => {
      const content = FORTNOX + NETS_TO_ZERO
      const dryRun = await submit('?dry_run=true', undefined, {}, content)
      expect(dryRun.status).toBe(200)
      expect((await dryRun.json()).data.preview.validation.warnings)
        .toContain('Verifikation A2 bokförs inte: den är på ett konto utan målkonto och ändrar inget saldo.')
      expectNothingStarted()

      expect((await submit('', undefined, {}, content)).status).toBe(202)
      expect(submitSIEJobMock).toHaveBeenCalledTimes(1)
      const mappings = submitSIEJobMock.mock.calls[0][4] as Array<{ sourceAccount: string; targetAccount: string }>
      expect(mappings.map((m) => [m.sourceAccount, m.targetAccount]).sort()).toEqual([['0099', ''], ['1930', '1930'], ['3001', '3001']])
    })

    it('shows the verifikat it leaves out, and why, and adds no adjustment for it', async () => {
      const res = await submit('?dry_run=true&include=lines', undefined, {}, FORTNOX + '\n#UB 0 1930 100.00\n#RES 0 3001 -100.00' + NETS_TO_ZERO)
      const { preview } = (await res.json()).data
      expect(preview.voucher_counts).toEqual({ to_add: 1, skipped: 1, generated: 0 })
      expect(preview.vouchers.map((v: Record<string, unknown>) => [v.source_voucher, v.would_add, v.skip_reason]))
        .toEqual([['A1', true, null], ['A2', false, 'unmapped']])
    })

    it('stops it when the account carries an amount, and names the account and the verifikat', async () => {
      const res = await submit('?dry_run=true', undefined, {}, FORTNOX + CARRIES_AN_AMOUNT)
      expect(res.status).toBe(400)
      const { error } = await res.json()
      expect(error.code).toBe('SIE_IMPORT_UNMAPPED_ACCOUNTS')
      expect(error.message).toContain('0099 Systemkonto (1 verifikation, till exempel A2)')
      expect(error.details).toMatchObject({
        accounts_without_target: [{ account: '0099', name: 'Systemkonto', vouchers: 1, first_voucher: 'A2', opening_balance: 0 }],
        accounts_without_target_count: 1,
      })
      expectNothingStarted()
    })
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

  describe('include=lines on a plain import', () => {
    const year = (vouchers: number) => [SIE.split('#VER')[0], ...Array.from({ length: vouchers }, (_, i) =>
      `#VER A ${i + 1} 20260304 "Dagskassa"\n{\n#TRANS 1930 {} ${i + 1}.00\n#TRANS 3001 {} -${i + 1}.00\n}`)].join('\n')
    const page = async (query: string, content = year(5)) => {
      const res = await submit(`?dry_run=true&include=lines${query}`, undefined, {}, content)
      return { status: res.status, ...(await res.json()) }
    }
    const refs = (answer: { data: { preview: { vouchers: Array<{ source_voucher: string }> } } }) =>
      answer.data.preview.vouchers.map((v) => v.source_voucher)

    it('answers the year a page at a time and starts nothing', async () => {
      const { calls } = books()
      const first = await page('&limit=2')
      expect(first.status).toBe(200)
      expect(first.data.preview).toMatchObject({ mode: 'import', append: null, voucher_counts: { to_add: 5, skipped: 0, generated: 0 } })
      expect(first.data.preview.vouchers[0]).toEqual({
        source_voucher: 'A1', source_voucher_series: 'A', source_voucher_number: 1, source_type: 'import', series: 'A',
        date: '2026-03-04', description: 'Dagskassa', amount: 1, would_add: true, skip_reason: null,
        lines: [
          { account_number: '1930', debit_amount: 1, credit_amount: 0, line_description: null, dimensions: {} },
          { account_number: '3001', debit_amount: 0, credit_amount: 1, line_description: null, dimensions: {} },
        ],
      })
      const second = await page(`&limit=2&cursor=${first.meta.next_cursor}`)
      const last = await page(`&limit=2&cursor=${second.meta.next_cursor}`)
      expect([first, second, last].map(refs)).toEqual([['A1', 'A2'], ['A3', 'A4'], ['A5']])
      expect(last.meta).not.toHaveProperty('next_cursor')
      // The cursor is where every other list answers it, not inside the preview.
      expect(first.data.preview).not.toHaveProperty('nextCursor')

      expectNothingStarted()
      expect(calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
    })

    it('clamps limit to 2000, over the 100 of the lists', async () => {
      const { data, meta } = await page('&limit=5000', year(2001))
      expect(data.preview.vouchers).toHaveLength(2000)
      expect(meta.next_cursor).toEqual(expect.any(String))
    })

    it('refuses the cursor of another file and one that is none, naming the field', async () => {
      const { meta } = await page('&limit=2')
      for (const [cursor, content] of [[meta.next_cursor, year(6)], ['x', year(5)]]) {
        const { status, error } = await page(`&cursor=${cursor}`, content)
        expect(status).toBe(400)
        expect(error.code).toBe('VALIDATION_ERROR')
        expect(error.details).toMatchObject({ field: 'cursor' })
      }
    })

    it('refuses a file the import refuses: a verifikat that does not balance', async () => {
      const { status, error } = await page('', year(5).replace('#TRANS 1930 {} 3.00', '#TRANS 1930 {} 4.00'))
      expect(status).toBe(400)
      expect(JSON.stringify(error)).toContain('A3 balanserar inte')
      expectNothingStarted()
    })

    it('answers no vouchers without it', async () => {
      const { data } = await (await submit('?dry_run=true')).json()
      expect(data.preview).not.toHaveProperty('vouchers')
      expect(data.preview).not.toHaveProperty('voucher_counts')
    })
  })

  describe('an opening balance that differs from the file', () => {
    const accounts = [
      { account: '2350', file: -600, books: -1000, difference: -400 },
      { account: '2390', file: -400, books: 0, difference: 400 },
    ]
    const preview = (booking: 'offered' | 'finished_year', options?: Record<string, unknown>) => {
      vi.mocked(diagnoseOpeningBalanceContinuity).mockResolvedValueOnce(
        { carriedForward: true, differences: accounts, booking, sourceEdits: [], missingYears: [], noVouchers: false })
      return submit('?dry_run=true', options)
    }

    it('answers every account it differs on, and takes those rows back as the approved list', async () => {
      const shown = (await (await preview('offered')).json()).data.preview
      expect(shown.opening_balance_difference).toEqual({ accounts, can_book: true, reason: null })

      const told = await (await preview('offered', { bookOpeningBalanceDifference: shown.opening_balance_difference.accounts })).json()
      expect(told.data.preview.validation.warnings).toContain('Skillnaden bokförs med en egen verifikation den 2026-01-01.')

      const other = await preview('offered', { bookOpeningBalanceDifference: accounts.slice(0, 1) })
      expect(other.status).toBe(400)
      expect((await other.json()).error.message).toMatch(/har ändrats sedan den visades/)
    })

    it('leaves a finished year as it is: can_book is false with a reason of its own, and a list from an older answer is refused', async () => {
      const { opening_balance_difference: difference } = (await (await preview('finished_year')).json()).data.preview
      expect(difference).toEqual({ accounts, can_book: false, reason: expect.stringContaining('ett räkenskapsår som är avslutat') })

      const refused = await preview('finished_year', { bookOpeningBalanceDifference: accounts })
      expect(refused.status).toBe(400)
      expect((await refused.json()).error.message).toBe(`${difference.reason} Ingenting från filen är bokfört.`)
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
