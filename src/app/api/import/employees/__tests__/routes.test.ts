import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createQueuedMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase: mockSupabase, reset } = createQueuedMockSupabase()

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

const mockLoadIndex = vi.fn()
vi.mock('@/lib/import/employees/existing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/employees/existing')>()),
  loadExistingEmployeeIndex: (...a: unknown[]) => mockLoadIndex(...a),
}))

const mockFetchKommun = vi.fn()
vi.mock('@/lib/salary/tax-tables', () => ({
  fetchKommunTaxRates: (...a: unknown[]) => mockFetchKommun(...a),
}))

const mockCreate = vi.fn()
const mockUpdate = vi.fn()
vi.mock('@/lib/salary/employee-commands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/salary/employee-commands')>()),
  createEmployee: (...a: unknown[]) => mockCreate(...a),
  updateEmployee: (...a: unknown[]) => mockUpdate(...a),
  // Sealing needs the production key; the route only passes the pair on.
  sealPersonnummer: (raw: string) => ({
    ok: true,
    identity: { personnummer_encrypted: `sealed:${raw.slice(0, 8)}`, personnummer_last4: raw.slice(-4) },
  }),
}))

const mockGetOpening = vi.fn()
const mockSetOpening = vi.fn()
vi.mock('@/lib/salary/opening-balances', () => ({
  getOpeningBalances: (...a: unknown[]) => mockGetOpening(...a),
  setOpeningBalancesBulk: (...a: unknown[]) => mockSetOpening(...a),
}))

import { requireWritePermission } from '@/lib/auth/require-write'
import { POST as parsePOST } from '../parse/route'
import { POST as executePOST } from '../execute/route'
import type { AnnotatedEmployeeRow, EmployeeImportExecuteResult } from '@/lib/import/employees/types'

// Skatteverket's published test personnummer (scripts/checks/identity-in-tests.mjs).
const ANNA = '199001012385'
const BO = '198406012388'
const ANNA_ID = '00000000-0000-4000-8000-0000000000a1'
const OTHER_ID = '00000000-0000-4000-8000-0000000000b2'

const mockUser = { id: 'user-1', email: 'test@test.se' }

function index(people: { pnr?: string; number?: string; id: string; name: string }[] = []) {
  const byPersonnummer = new Map<string, { employee_id: string; existing_name: string }>()
  const byNumber = new Map<string, { employee_id: string; existing_name: string }>()
  for (const p of people) {
    const ref = { employee_id: p.id, existing_name: p.name }
    if (p.pnr) byPersonnummer.set(p.pnr, ref)
    if (p.number) byNumber.set(p.number.toLowerCase(), ref)
  }
  return { byPersonnummer, byNumber }
}

function csvFile(lines: string[]): File {
  return new File([lines.join('\n')], 'personal.csv', { type: 'text/csv' })
}

function parse(file?: File) {
  const formData = new FormData()
  if (file) formData.append('file', file)
  return parsePOST(new Request('http://localhost/api/import/employees/parse', { method: 'POST', body: formData }), {
    params: Promise.resolve({}),
  })
}

function execute(body: unknown) {
  return executePOST(createMockRequest('/api/import/employees/execute', { method: 'POST', body }), {
    params: Promise.resolve({}),
  })
}

function employee(overrides: Record<string, unknown> = {}) {
  return {
    first_name: 'Anna',
    last_name: 'Andersson',
    personnummer: ANNA,
    employee_number: 'A12',
    employment_type: 'employee',
    personnel_category: 'tjansteman',
    employment_start: '2024-03-01',
    employment_degree: 100,
    hours_per_week: 40,
    workdays_per_week: 5,
    salary_type: 'monthly',
    monthly_salary: 35000,
    tax_table_number: 33,
    tax_column: 1,
    tax_municipality: 'Uppsala',
    vacation_days_per_year: 25,
    ...overrides,
  }
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    row_index: 2,
    name: 'Anna Andersson',
    employee: employee(),
    stated: ['first_name', 'last_name', 'employee_number', 'employment_start', 'salary_type', 'monthly_salary', 'tax_table_number', 'tax_municipality'],
    opening_balances: null,
    ...overrides,
  }
}

const created = (id: string) => ({ ok: true, data: { employee_id: id, row: { id } } })

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  vi.useRealTimers()
  mockSupabase.auth.getUser.mockResolvedValue({ data: { user: mockUser } })
  mockLoadIndex.mockResolvedValue(index())
  mockFetchKommun.mockResolvedValue([{ kommun: 'Uppsala', totalRate: 32.85, tableNumber: 33 }])
  mockCreate.mockResolvedValue(created(ANNA_ID))
  mockUpdate.mockResolvedValue({ ok: true, data: { employee_id: ANNA_ID } })
  mockGetOpening.mockResolvedValue({ ok: true, data: null })
  mockSetOpening.mockResolvedValue({ ok: true, data: { count: 1, rows: [] } })
})

describe('POST /api/import/employees/parse', () => {
  it('returns 401 for unauthenticated requests', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const { status } = await parseJsonResponse(await parse(csvFile(['Namn;Personnummer', `Anna Andersson;${ANNA}`])))
    expect(status).toBe(401)
  })

  it('refuses a member who may not write: matching decrypts the roster', async () => {
    vi.mocked(requireWritePermission).mockResolvedValueOnce({
      ok: false,
      response: Response.json({ error: 'Läsbehörighet' }, { status: 403 }),
    } as never)
    const { status } = await parseJsonResponse(await parse(csvFile(['Namn;Personnummer', `Anna Andersson;${ANNA}`])))
    expect(status).toBe(403)
    expect(mockLoadIndex).not.toHaveBeenCalled()
  })

  it('returns 400 without a file', async () => {
    const { status } = await parseJsonResponse(await parse())
    expect(status).toBe(400)
  })

  it('marks the employee the company has, a number someone else holds and a person twice in the file', async () => {
    mockLoadIndex.mockResolvedValue(index([
      { pnr: ANNA, number: 'A12', id: ANNA_ID, name: 'Anna Andersson' },
      { number: 'B7', id: OTHER_ID, name: 'Cecilia Ek' },
    ]))
    const { status, body } = await parseJsonResponse<{ data: { rows: AnnotatedEmployeeRow[]; duplicate_count: number } }>(
      await parse(csvFile([
        'Anställningsnummer;Förnamn;Efternamn;Personnummer;Anställningsdatum;Månadslön;Skattetabell;Kommun',
        `A12;Anna;Andersson;${ANNA};2024-03-01;35000;33;Uppsala`,
        `B7;Bo;Berg;${BO};2025-01-15;30000;33;Uppsala`,
        `C1;Bo;Berg;${BO};2025-01-15;30000;33;Uppsala`,
      ])),
    )
    expect(status).toBe(200)
    const [anna, bo, boAgain] = body.data.rows
    expect(anna.duplicate_match).toEqual({ employee_id: ANNA_ID, matched_by: 'personnummer', existing_name: 'Anna Andersson' })
    expect(anna.is_valid).toBe(true)
    expect(body.data.duplicate_count).toBe(1)
    expect(bo.duplicate_match).toBeNull()
    expect(bo.validation_errors).toEqual(['Anställningsnummer B7 har redan Cecilia Ek'])
    expect(boAgain.validation_errors).toEqual(['Personnumret står redan på rad 3'])
    // The table is in the file: no kommun lookup.
    expect(mockFetchKommun).not.toHaveBeenCalled()
  })

  it('looks the table up from the kommun only when the file gives a kommun without one', async () => {
    const { body } = await parseJsonResponse<{ data: { rows: AnnotatedEmployeeRow[] } }>(
      await parse(csvFile([
        'Förnamn;Efternamn;Personnummer;Anställningsdatum;Månadslön;Kommun',
        `Anna;Andersson;${ANNA};2024-03-01;35000;Uppsala kommun`,
      ])),
    )
    expect(mockFetchKommun).toHaveBeenCalledTimes(1)
    expect(body.data.rows[0].employee.tax_table_number).toBe(33)
    expect(body.data.rows[0].is_valid).toBe(true)
  })

  it("reads Fortnox Lön's PAXml personnel file, and still refuses a file type no register reads", async () => {
    mockLoadIndex.mockResolvedValue(index([{ pnr: ANNA, id: ANNA_ID, name: 'Anna Andersson' }]))
    const pax = `<?xml version="1.0" encoding="iso-8859-1"?><paxml><header><version>2.0</version></header><personal>
      <person anstid="12" persnr="${ANNA}"><fornamn>Anna</fornamn><efternamn>Andersson</efternamn><personaltyp>TJM</personaltyp>
      <anstdatum>2021-04-01</anstdatum><lonform>MÅN</lonform><manlon>34500.00</manlon><skattetabell>34.00</skattetabell></person>
    </personal></paxml>`
    const latin1 = Uint8Array.from(pax, (ch) => ch.charCodeAt(0))
    const { status, body } = await parseJsonResponse<{ data: { sheet_name: string; rows: AnnotatedEmployeeRow[]; duplicate_count: number } }>(
      await parse(new File([latin1], 'LONIN (1).pax', { type: 'application/octet-stream' })),
    )
    expect(status).toBe(200)
    expect(body.data.sheet_name).toBe('PAXml')
    expect(body.data.duplicate_count).toBe(1)
    expect(body.data.rows[0].employee).toMatchObject({ employee_number: '12', monthly_salary: 34500, tax_table_number: 34 })
    expect(body.data.rows[0].tax_place_errors).toEqual([expect.stringMatching(/^Kommun: /)])

    const refused = await parseJsonResponse(await parse(new File(['%PDF-1.4'], 'personal.pdf', { type: 'application/pdf' })))
    expect(refused.status).toBe(400)
  })
})

describe('a file that names no tax column', () => {
  // Skatteverket's published test personnummer, born 1950 and 1932.
  const NEW_SENIOR = '195001182046'
  const KNOWN_SENIOR = '193204029064'

  it('saves column 3 on a new senior and leaves the column of one the company has', async () => {
    mockLoadIndex.mockResolvedValue(index([{ pnr: KNOWN_SENIOR, id: OTHER_ID, name: 'Cecilia Ek' }]))
    const parsed = await parseJsonResponse<{ data: { rows: AnnotatedEmployeeRow[]; notices: { code: string }[] } }>(
      await parse(csvFile([
        'Förnamn;Efternamn;Personnummer;Anställningsdatum;Månadslön;Skattetabell;Kommun',
        `Anna;Andersson;${NEW_SENIOR};2024-03-01;35000;33;Uppsala`,
        `Cecilia;Ek;${KNOWN_SENIOR};2024-03-01;35000;33;Uppsala`,
      ])),
    )
    expect(parsed.body.data.notices.map((n) => n.code)).toEqual(['employees_tax_column_senior'])

    const rows = parsed.body.data.rows.map(({ row_index, name, employee, stated, opening_balances }) => ({
      row_index, name, employee, stated, opening_balances,
    }))
    const { status } = await parseJsonResponse(await execute({ rows, update_duplicates: true }))
    expect(status).toBe(200)
    expect(mockCreate.mock.calls[0][1].input.tax_column).toBe(3)
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(mockUpdate.mock.calls[0][1].patch).not.toHaveProperty('tax_column')
  })
})

describe('POST /api/import/employees/execute', () => {
  it('returns 401 for unauthenticated requests', async () => {
    mockSupabase.auth.getUser.mockResolvedValue({ data: { user: null } })
    const { status } = await parseJsonResponse(await execute({ rows: [row()], update_duplicates: false }))
    expect(status).toBe(401)
  })

  it('returns 400 for a body without rows', async () => {
    const { status } = await parseJsonResponse(await execute({ rows: [], update_duplicates: false }))
    expect(status).toBe(400)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('creates a new employee with the sealed personnummer, never the plaintext', async () => {
    const { status, body } = await parseJsonResponse<{ data: EmployeeImportExecuteResult }>(
      await execute({ rows: [row()], update_duplicates: false }),
    )
    expect(status).toBe(200)
    expect(body.data).toMatchObject({ success: true, created: 1, updated: 0, skipped: 0, failed: 0 })
    const input = mockCreate.mock.calls[0][1].input as Record<string, unknown>
    expect(input.personnummer).toBeUndefined()
    expect(input).toMatchObject({
      personnummer_encrypted: `sealed:${ANNA.slice(0, 8)}`,
      personnummer_last4: ANNA.slice(-4),
      employee_number: 'A12',
      monthly_salary: 35000,
    })
  })

  it('skips an employee the company has unless asked to update', async () => {
    mockLoadIndex.mockResolvedValue(index([{ pnr: ANNA, number: 'A12', id: ANNA_ID, name: 'Anna Andersson' }]))
    const { body } = await parseJsonResponse<{ data: EmployeeImportExecuteResult }>(
      await execute({ rows: [row()], update_duplicates: false }),
    )
    expect(body.data).toMatchObject({ created: 0, updated: 0, skipped: 1 })
    expect(mockCreate).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('updates an existing employee with only the fields the file states', async () => {
    mockLoadIndex.mockResolvedValue(index([{ pnr: ANNA, id: ANNA_ID, name: 'Anna Andersson' }]))
    const { body } = await parseJsonResponse<{ data: EmployeeImportExecuteResult }>(
      await execute({
        rows: [row({ stated: ['employee_number', 'monthly_salary', 'salary_type'] })],
        update_duplicates: true,
      }),
    )
    expect(body.data).toMatchObject({ created: 0, updated: 1, skipped: 0 })
    const args = mockUpdate.mock.calls[0][1]
    expect(args.employeeId).toBe(ANNA_ID)
    // Not the defaults the parser filled in: degree, hours, vacation days, column.
    expect(args.patch).toEqual({ employee_number: 'A12', salary_type: 'monthly', monthly_salary: 35000 })
  })

  it('refuses a number another employee holds before it writes', async () => {
    mockLoadIndex.mockResolvedValue(index([{ number: 'A12', id: OTHER_ID, name: 'Cecilia Ek' }]))
    const { body } = await parseJsonResponse<{ data: EmployeeImportExecuteResult }>(
      await execute({ rows: [row()], update_duplicates: false }),
    )
    expect(body.data.errors).toEqual([{ row_index: 2, name: 'Anna Andersson', reason: 'Anställningsnummer A12 har redan Cecilia Ek' }])
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('gives a refused row its reason and goes on with the next', async () => {
    mockCreate
      .mockResolvedValueOnce({ ok: false, code: 'VALIDATION_ERROR', details: { message: 'Ogiltigt clearingnummer' } })
      .mockResolvedValueOnce(created(OTHER_ID))
    const { body } = await parseJsonResponse<{ data: EmployeeImportExecuteResult }>(
      await execute({
        rows: [
          row(),
          row({ row_index: 3, name: 'Bo Berg', employee: employee({ first_name: 'Bo', last_name: 'Berg', personnummer: BO, employee_number: 'B7' }) }),
        ],
        update_duplicates: false,
      }),
    )
    expect(body.data).toMatchObject({ success: false, created: 1, failed: 1 })
    expect(body.data.errors).toEqual([{ row_index: 2, name: 'Anna Andersson', reason: 'Ogiltigt clearingnummer' }])
  })

  it("saves a new employee's saldon over zeros, and an existing one's over what it has", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-13T12:00:00Z'))
    mockLoadIndex.mockResolvedValue(index([{ pnr: BO, id: OTHER_ID, name: 'Bo Berg' }]))
    mockGetOpening.mockResolvedValue({
      ok: true,
      data: {
        employee_opening_balances_id: 'ob-1',
        employee_id: OTHER_ID,
        locked: false,
        locked_by_run_id: null,
        created_at: '2026-11-01T00:00:00Z',
        updated_at: '2026-11-01T00:00:00Z',
        cutover_date: '2026-11-01',
        ytd_gross: 300000,
        ytd_tax: 90000,
        ytd_net: 210000,
        vacation_paid_days_remaining: 20,
        vacation_days_taken_this_year: 5,
        vacation_saved_days_by_year: { '2024': 3 },
        opening_semester_liability: 0,
        opening_semester_liability_avgifter: 0,
        karens_periods_adjustment: 0,
      },
    })
    const { body } = await parseJsonResponse<{ data: EmployeeImportExecuteResult }>(
      await execute({
        rows: [
          row({ opening_balances: { cutover_date: '2026-12-01', ytd_gross: 120000 } }),
          row({
            row_index: 3,
            name: 'Bo Berg',
            employee: employee({ first_name: 'Bo', last_name: 'Berg', personnummer: BO, employee_number: 'B7' }),
            stated: [],
            opening_balances: { cutover_date: '2026-12-01', vacation_paid_days_remaining: 12 },
          }),
        ],
        update_duplicates: true,
      }),
    )
    expect(body.data).toMatchObject({ created: 1, updated: 1, opening_balances_set: 2, failed: 0 })
    const newItem = mockSetOpening.mock.calls[0][1].items[0]
    expect(newItem).toMatchObject({ employee_id: ANNA_ID, cutover_date: '2026-12-01', ytd_gross: 120000, ytd_tax: 0, vacation_paid_days_remaining: 0 })
    const existingItem = mockSetOpening.mock.calls[1][1].items[0]
    expect(existingItem).toMatchObject({
      employee_id: OTHER_ID,
      cutover_date: '2026-12-01',
      ytd_gross: 300000,
      ytd_tax: 90000,
      vacation_paid_days_remaining: 12,
      vacation_saved_days_by_year: { '2024': 3 },
    })
    // The existing employee's own fields were not touched: the file stated none.
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('says why the saldon were not saved once a booked run has used them', async () => {
    mockSetOpening.mockResolvedValue({ ok: false, code: 'VALIDATION_ERROR', itemErrors: [{ code: 'OPENING_BALANCES_LOCKED' }] })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-13T12:00:00Z'))
    const { body } = await parseJsonResponse<{ data: EmployeeImportExecuteResult }>(
      await execute({ rows: [row({ opening_balances: { cutover_date: '2026-12-01', ytd_gross: 1000 } })], update_duplicates: false }),
    )
    expect(body.data.created).toBe(1)
    expect(body.data.errors[0].reason).toBe('Skapad, men de ingående saldona sparades inte: en bokförd lönekörning har redan räknat med dem')
  })
})
