/**
 * A run paid in a year without payroll rates answers a named failure instead
 * of throwing into the route's 500 (and the MCP tool's UNKNOWN_ERROR). The
 * same for the year's tax tables, where an outage (try again) and a year
 * Skatteverket has not published yet (wait) are two different answers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { errorResponseFromCode, getStructuredError } from '@/lib/errors/get-structured-error'

vi.mock('../payroll-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../payroll-config')>()
  return { ...actual, loadPayrollConfig: vi.fn() }
})

import { loadPayrollConfig, PayrollConfigMissingError, type PayrollConfig } from '../payroll-config'
import { runSalaryCalculation } from '../run-calculation'
import { clearTaxTableCache } from '../tax-tables'
import { employee, rosterRow } from './payroll-fixtures'

const RUN_ID = '11111111-1111-4111-8111-111111111111'
const COMPANY_ID = '22222222-2222-4222-8222-222222222222'

/** Answers the salary_runs precondition read with one draft run. */
function draftRunClient(paymentDate: string): SupabaseClient {
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: async () => ({
      data: { id: RUN_ID, company_id: COMPANY_ID, status: 'draft', payment_date: paymentDate },
      error: null,
    }),
  }
  return { from: () => chain } as unknown as SupabaseClient
}

function calculate(paymentDate: string) {
  return runSalaryCalculation({
    supabase: draftRunClient(paymentDate),
    companyId: COMPANY_ID,
    salaryRunId: RUN_ID,
    log: createLogger('test/run-calculation-missing-rates'),
    requestId: 'req_test',
  })
}

describe('runSalaryCalculation without the payment year\'s rates', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('answers SALARY_PAYROLL_CONFIG_MISSING with the payment year', async () => {
    vi.mocked(loadPayrollConfig).mockRejectedValue(new PayrollConfigMissingError(2027))
    const result = await calculate('2027-01-25')
    expect(result).toEqual({
      ok: false,
      code: 'SALARY_PAYROLL_CONFIG_MISSING',
      details: { paymentYear: 2027 },
    })
    expect(loadPayrollConfig).toHaveBeenCalledWith(expect.anything(), 2027)
  })

  it('lets any other failure propagate', async () => {
    const dbError = new Error('connection terminated unexpectedly')
    vi.mocked(loadPayrollConfig).mockRejectedValue(dbError)
    await expect(calculate('2026-09-25')).rejects.toBe(dbError)
  })
})

describe('runSalaryCalculation without the payment year\'s tax tables', () => {
  const log = createLogger('test/run-calculation-missing-rates')

  beforeEach(() => {
    vi.mocked(loadPayrollConfig).mockResolvedValue({ configYear: 2099 } as PayrollConfig)
    clearTaxTableCache()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** One A-skatt employee on table 33, paid in 2099: a year outside the bundled tables. */
  async function calculateWith(skatteverket: () => Promise<Response>) {
    vi.stubGlobal('fetch', vi.fn(skatteverket))
    const emp = employee(COMPANY_ID, 'emp-1')
    const { supabase } = createTableMockSupabase({
      salary_runs: { data: { id: RUN_ID, company_id: COMPANY_ID, status: 'draft', payment_date: '2099-01-25' } },
      company_settings: { data: null },
      salary_run_employees: { data: [{ ...rosterRow(COMPANY_ID, RUN_ID, emp), employee: emp, line_items: [] }] },
    })
    const result = await runSalaryCalculation({
      supabase: supabase as unknown as SupabaseClient,
      companyId: COMPANY_ID,
      salaryRunId: RUN_ID,
      log,
      requestId: 'req_test',
    })
    if (result.ok) throw new Error('expected a refusal')
    // What the calculate routes and the MCP tool make of it.
    const response = errorResponseFromCode(result.code, log, { details: result.details })
    const { error } = (await response.json()) as { error: { message: string } }
    const forAgent = getStructuredError(Object.assign(new Error(result.code), { code: result.code }))
    return { result, response, message: error.message, forAgent }
  }

  it('says the tables are not published, as a 409 no retry helps', async () => {
    const { result, response, message, forAgent } = await calculateWith(async () =>
      new Response(JSON.stringify({ resultCount: 0, offset: 0, limit: 500, results: [] }), { status: 200 }),
    )

    expect(result).toMatchObject({
      code: 'SALARY_RUN_TAX_TABLE_NOT_PUBLISHED',
      details: { paymentYear: 2099, tableNumbers: [33] },
    })
    expect(response.status).toBe(409)
    expect(message).toContain('Skatteverket har inte publicerat skattetabellerna')
    expect(message).toContain('Flytta inte utbetalningsdagen')
    expect(forAgent.retryable).toBe(false)
    expect(forAgent.remediation?.description).toContain('do not move the payment date')
  })

  it('keeps an outage of the API a 503 to try again', async () => {
    const { result, response, message, forAgent } = await calculateWith(async () => new Response('', { status: 502 }))

    expect(result).toMatchObject({ code: 'SALARY_RUN_TAX_TABLE_MISSING', details: { paymentYear: 2099 } })
    expect(response.status).toBe(503)
    expect(message).toContain('gick inte att hämta från Skatteverket')
    expect(forAgent.retryable).toBe(true)
  })
})
