/**
 * Every session report door that takes a fiscal period, against a company that
 * does not have the period and against a period read that failed. The routes
 * and the builders are real.
 *
 * Five of them used to go on without the period: the chosen from_date/to_date
 * were dropped and the answer was a 200, empty for a period of another company
 * and covering the whole year after a failed read. Others answered a failed
 * read as a period that does not exist.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createTableMockSupabase, parseJsonResponse } from '@/tests/helpers'

const { supabase, setTable, reset, findCalls, calls } = createTableMockSupabase({
  company_settings: { data: { company_name: 'Testbolaget', entity_type: 'aktiebolag' } },
  companies: { data: { entity_type: 'aktiebolag' } },
  chart_of_accounts: { data: [{ account_number: '1930', account_name: 'Bank', account_class: 1 }] },
})

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: vi.fn(async () => ({ user: { id: 'user-1' }, supabase, error: null })),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/import/sie-period-read', () => ({
  withSIEPeriodRead: (_s: unknown, _c: unknown, _op: unknown, read: () => Promise<unknown>) => read(),
}))

import { GET as arLedger } from '../ar-ledger/route'
import { GET as balanceSheet } from '../balance-sheet/route'
import { GET as balanceSheetPdf } from '../balance-sheet/pdf/route'
import { GET as balanceSheetXlsx } from '../balance-sheet/xlsx/route'
import { GET as balansrapport } from '../balansrapport/route'
import { GET as balansrapportPdf } from '../balansrapport/pdf/route'
import { GET as balansrapportXlsx } from '../balansrapport/xlsx/route'
import { GET as behandlingshistorik } from '../behandlingshistorik/route'
import { GET as dimensionCross } from '../dimension-cross/route'
import { GET as dimensionPnl } from '../dimension-pnl/route'
import { GET as dimensionPnlXlsx } from '../dimension-pnl/xlsx/route'
import { GET as ledgerAccounts } from '../general-ledger/accounts/route'
import { GET as ledgerLines } from '../general-ledger/lines/route'
import { GET as ledgerXlsx } from '../general-ledger/xlsx/route'
import { GET as incomeStatement } from '../income-statement/route'
import { GET as incomeStatementPdf } from '../income-statement/pdf/route'
import { GET as incomeStatementXlsx } from '../income-statement/xlsx/route'
import { GET as registerPage } from '../journal-register/page/route'
import { GET as registerXlsx } from '../journal-register/xlsx/route'
import { GET as kassaflodesanalysPdf } from '../kassaflodesanalys/pdf/route'
import { GET as kpi } from '../kpi/route'
import { GET as monthlyBreakdown } from '../monthly-breakdown/route'
import { GET as resultatrapport } from '../resultatrapport/route'
import { GET as resultatrapportMonths } from '../resultatrapport/months/route'
import { GET as resultatrapportPdf } from '../resultatrapport/pdf/route'
import { GET as resultatrapportXlsx } from '../resultatrapport/xlsx/route'
import { GET as supplierLedger } from '../supplier-ledger/route'
import { GET as trialBalance } from '../trial-balance/route'
import { GET as trialBalanceXlsx } from '../trial-balance/xlsx/route'
import { GET as trialBalanceSources } from '../trial-balance/account/[accountNumber]/sources/route'
import { GET as vacationLiability } from '../vacation-liability/route'
import { GET as rutaSources } from '../vat-declaration/ruta/[ruta]/sources/route'

const P = '11111111-1111-4111-8111-111111111111'
const NO_ROW = { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' }
const TIMEOUT = { code: '57014', message: 'canceling statement due to statement timeout' }

type Door = (request: Request, context: never) => Promise<Response>
const DOORS: [string, Door, { query?: Record<string, string>; params?: Record<string, string> }?][] = [
  ['ar-ledger', arLedger],
  ['balance-sheet', balanceSheet],
  ['balance-sheet/pdf', balanceSheetPdf],
  ['balance-sheet/xlsx', balanceSheetXlsx],
  ['balansrapport', balansrapport],
  ['balansrapport/pdf', balansrapportPdf],
  ['balansrapport/xlsx', balansrapportXlsx],
  ['behandlingshistorik', behandlingshistorik],
  ['dimension-cross', dimensionCross, { query: { dim_a: '1', dim_b: '6' } }],
  ['dimension-pnl', dimensionPnl],
  ['dimension-pnl/xlsx', dimensionPnlXlsx],
  ['general-ledger/accounts', ledgerAccounts],
  ['general-ledger/lines', ledgerLines, { query: { account: '1930' } }],
  ['general-ledger/xlsx', ledgerXlsx],
  ['income-statement', incomeStatement],
  ['income-statement/pdf', incomeStatementPdf],
  ['income-statement/xlsx', incomeStatementXlsx],
  ['journal-register/page', registerPage],
  ['journal-register/xlsx', registerXlsx],
  ['kassaflodesanalys/pdf', kassaflodesanalysPdf],
  ['kpi', kpi],
  ['monthly-breakdown', monthlyBreakdown],
  ['resultatrapport', resultatrapport],
  ['resultatrapport/months', resultatrapportMonths],
  ['resultatrapport/pdf', resultatrapportPdf],
  ['resultatrapport/xlsx', resultatrapportXlsx],
  ['supplier-ledger', supplierLedger],
  ['trial-balance', trialBalance],
  ['trial-balance/xlsx', trialBalanceXlsx],
  ['trial-balance/account/1930/sources', trialBalanceSources, { query: { fiscal_period_id: P }, params: { accountNumber: '1930' } }],
  ['vacation-liability', vacationLiability],
  ['vat-declaration/ruta/10/sources', rutaSources, { query: { fiscal_period_id: P }, params: { ruta: '10' } }],
]

beforeEach(() => {
  reset()
})

describe.each(DOORS)('GET /api/reports/%s with a range chosen', (path, get, { query, params } = {}) => {
  const call = () =>
    get(
      createMockRequest(`/api/reports/${path}`, {
        searchParams: { period_id: P, from_date: '2026-01-01', to_date: '2026-03-31', ...query },
      }),
      { params: Promise.resolve(params ?? {}) } as never,
    )

  it('404 when the active company has no such period', async () => {
    setTable('fiscal_periods', (chain) =>
      chain.some((c) => c.method === 'single') ? { data: null, error: NO_ROW } : { data: null },
    )
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await call())
    expect(status).toBe(404)
    expect(body.error.code).toMatch(/^(FISCAL_)?PERIOD_NOT_FOUND$/)
    expect(findCalls('fiscal_periods', 'eq')).toEqual(expect.arrayContaining([['id', P], ['company_id', 'company-1']]))
  })

  it('a failed period read is a server error: no report, and not "not found"', async () => {
    setTable('fiscal_periods', { data: null, error: TIMEOUT })
    expect((await call()).status).toBeGreaterThanOrEqual(500)
  })
})

// The doors that take a range and had no test of one: the year is read, and
// the chosen days are the ones the ledger is asked for.
describe.each<[string, Door]>([
  ['balance-sheet/pdf', balanceSheetPdf],
  ['balance-sheet/xlsx', balanceSheetXlsx],
  ['balansrapport/pdf', balansrapportPdf],
  ['income-statement/pdf', incomeStatementPdf],
  ['income-statement/xlsx', incomeStatementXlsx],
  ['resultatrapport/pdf', resultatrapportPdf],
])('GET /api/reports/%s for a year the company has', (path, get) => {
  const call = (toDate: string) => {
    setTable('fiscal_periods', (chain) =>
      chain.some((c) => c.method === 'eq' && c.args[0] === 'id')
        ? { data: { period_start: '2026-01-01', period_end: '2026-12-31', opening_balance_entry_id: null, previous_period_id: null } }
        : { data: [] },
    )
    return get(
      createMockRequest(`/api/reports/${path}`, { searchParams: { period_id: P, from_date: '2026-01-01', to_date: toDate } }),
      { params: Promise.resolve({}) } as never,
    )
  }

  it('makes the file of the chosen range', async () => {
    const res = await call('2026-03-31')
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toContain('2026')
    const asked = calls.filter((c) => c.table === 'rpc:get_trial_balance_aggregates').map((c) => c.args[0])
    expect(asked.length).toBeGreaterThan(0)
    expect(asked[0]).toMatchObject({ p_to_date: '2026-03-31' })
  })

  it('400 for a range outside the year', async () => {
    expect((await call('2027-01-31')).status).toBe(400)
  })
})
