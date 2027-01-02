import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import * as XLSX from 'xlsx'
import { createQueuedMockSupabase, createMockRequest } from '@/tests/helpers'
import type { GeneralLedgerReport } from '@/lib/reports/general-ledger'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

const requireAuthMock = vi.fn()
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
}))

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

// The export holds the SIE read lease; its own tests cover that boundary.
vi.mock('@/lib/import/sie-period-read', () => ({
  withSIEPeriodRead: (_s: unknown, _c: unknown, _op: unknown, read: () => Promise<unknown>) => read(),
}))

vi.mock('@/lib/reports/general-ledger', () => ({
  generateGeneralLedger: vi.fn(),
}))

import { MAX_DIMENSION_FILTER_CODES } from '@/lib/reports/dimension-filter'
import { generateGeneralLedger } from '@/lib/reports/general-ledger'
import { GET } from '../route'

const mockGenerate = vi.mocked(generateGeneralLedger)
const noParams = { params: Promise.resolve({}) }
const PERIOD = { period_start: '2026-01-01', period_end: '2026-12-31' }

function authed() {
  requireAuthMock.mockResolvedValue({ user: { id: 'user-1' }, supabase, error: null })
}

function ledger(dimensions?: Record<string, string>): GeneralLedgerReport {
  return {
    accounts: [
      {
        account_number: '3001',
        account_name: 'Försäljning',
        opening_balance: 0,
        lines: [
          {
            date: '2026-08-15',
            voucher_series: 'A',
            voucher_number: 12,
            journal_entry_id: 'je-12',
            description: 'Faktura 1001',
            source_type: 'manual',
            debit: 0,
            credit: 400,
            balance: -400,
            ...(dimensions ? { dimensions } : {}),
          },
        ],
        closing_balance: -400,
        total_debit: 0,
        total_credit: 400,
      },
    ],
    period: { start: '2026-01-01', end: '2026-12-31' },
  }
}

async function sheetRows(res: Response): Promise<unknown[][]> {
  const workbook = XLSX.read(new Uint8Array(await res.arrayBuffer()), { type: 'array' })
  const sheet = workbook.Sheets[workbook.SheetNames[0]]
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, blankrows: false })
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  authed()
})

describe('GET /api/reports/general-ledger/xlsx', () => {
  it('returns 401 when not authenticated', async () => {
    requireAuthMock.mockResolvedValue({
      user: null,
      supabase,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    const res = await GET(createMockRequest('/api/reports/general-ledger/xlsx'), noParams)
    expect(res.status).toBe(401)
  })

  it('returns 400 when period_id is missing or the dimension filter is half given', async () => {
    expect((await GET(createMockRequest('/api/reports/general-ledger/xlsx'), noParams)).status).toBe(400)

    enqueue({ data: { company_name: 'Test AB' } }) // company_settings
    const res = await GET(
      createMockRequest('/api/reports/general-ledger/xlsx', { searchParams: { period_id: 'period-1', dim_no: '6' } }),
      noParams,
    )
    expect(res.status).toBe(400)
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('adds a Dimensioner column naming each tag after its registry dimension', async () => {
    enqueue({ data: { company_name: 'Test AB' } }) // company_settings
    enqueue({ data: PERIOD }) // fiscal_periods
    enqueue({ data: [{ sie_dim_no: 1, name: 'Kostnadsställe' }, { sie_dim_no: 6, name: 'Projekt' }] }) // dimensions
    mockGenerate.mockResolvedValue(ledger({ '6': 'P100', '1': 'KS01', '20': 'X1' }))

    const res = await GET(
      createMockRequest('/api/reports/general-ledger/xlsx', { searchParams: { period_id: 'period-1' } }),
      noParams,
    )
    expect(res.status).toBe(200)

    const rows = await sheetRows(res)
    expect(rows[0]).toEqual([
      'Konto', 'Kontonamn', 'Datum', 'Verifikat', 'Beskrivning', 'Källa', 'Debet', 'Kredit', 'Saldo', 'Dimensioner',
    ])
    const line = rows.find((r) => r[3] === 'A12')!
    expect(line[9]).toBe('Kostnadsställe KS01, Projekt P100, 20: X1')
    // The registry is read for the company, and only because a line is tagged.
    expect(findCalls('dimensions', 'eq')).toContainEqual(['company_id', 'company-1'])
  })

  it.each([
    ['one value', 'dim_code=F1', { '1': 'F1' }, 'dimension 1: F1', 'objektets', '-dim1-f1-'],
    ['several values', 'dim_code=F1&dim_code=F2', { '1': ['F1', 'F2'] }, 'dimension 1: F1 eller F2', 'objektens', '-dim1-f1-f2-'],
  ])('says on its first row and in its name that it covers %s of a dimension', async (_label, codes, dimensions, named, whose, suffix) => {
    enqueue({ data: { company_name: 'Test AB' } }) // company_settings
    enqueue({ data: PERIOD }) // fiscal_periods
    mockGenerate.mockResolvedValue(ledger())

    const res = await GET(
      createMockRequest(`/api/reports/general-ledger/xlsx?period_id=period-1&dim_no=1&${codes}`),
      noParams,
    )
    expect(res.status).toBe(200)
    expect(mockGenerate).toHaveBeenCalledWith(supabase, 'company-1', 'period-1', undefined, undefined, expect.objectContaining({ dimensions }))
    expect(res.headers.get('Content-Disposition')).toContain(`huvudbok${suffix}`)

    const [, disclosure, opening] = await sheetRows(res)
    expect(disclosure[0]).toBe(`Filtrerad (${named}), inte en fullständig rapport`)
    expect(disclosure[4]).toBe(`Ingående balans avser endast ${whose} egna IB-rader`)
    expect(opening[4]).toBe('Ingående balans')
  })

  it('returns 400 for more dimension values than a report takes', async () => {
    enqueue({ data: { company_name: 'Test AB' } }) // company_settings
    const codes = Array.from({ length: MAX_DIMENSION_FILTER_CODES + 1 }, (_, i) => `dim_code=F${i}`).join('&')
    const res = await GET(
      createMockRequest(`/api/reports/general-ledger/xlsx?period_id=period-1&dim_no=1&${codes}`),
      noParams,
    )
    expect(res.status).toBe(400)
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it.each([undefined, 'false', 'true'])('passes include_inactive=%s on to the ledger, as the screen does', async includeInactive => {
    enqueue({ data: { company_name: 'Test AB' } })
    enqueue({ data: PERIOD })
    const report = ledger()
    report.accounts.push({
      ...report.accounts[0],
      account_number: '1910',
      opening_balance: 0,
      closing_balance: 0,
      lines: [],
      total_debit: 0,
      total_credit: 0,
    })
    mockGenerate.mockResolvedValue(report)

    const searchParams: Record<string, string> = { period_id: 'period-1' }
    if (includeInactive !== undefined) searchParams.include_inactive = includeInactive
    const response = await GET(createMockRequest('/api/reports/general-ledger/xlsx', { searchParams }), noParams)

    expect(response.status).toBe(200)
    expect(mockGenerate.mock.calls[0][5]?.includeInactive).toBe(includeInactive === 'true' ? true : undefined)
    // The file holds every account the ledger returned, the inactive one included.
    const rows = await sheetRows(response)
    expect(new Set(rows.slice(1).map(row => row[0]))).toEqual(new Set(['3001', '1910']))
  })

  it('leaves the file as it was for a ledger with no tagged line', async () => {
    enqueue({ data: { company_name: 'Test AB' } }) // company_settings
    enqueue({ data: PERIOD }) // fiscal_periods
    mockGenerate.mockResolvedValue(ledger())

    const res = await GET(
      createMockRequest('/api/reports/general-ledger/xlsx', { searchParams: { period_id: 'period-1' } }),
      noParams,
    )
    expect(res.status).toBe(200)

    const rows = await sheetRows(res)
    expect(rows[0]).toEqual(['Konto', 'Kontonamn', 'Datum', 'Verifikat', 'Beskrivning', 'Källa', 'Debet', 'Kredit', 'Saldo'])
    expect(findCalls('dimensions', 'select')).toEqual([])
  })
})
