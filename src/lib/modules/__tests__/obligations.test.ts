import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { PACKAGES } from '../packages'
import {
  loadOpenObligations,
  OBLIGATION_CODES,
  OBLIGATION_LABELS,
  obligationsPhraseEn,
  obligationsPhraseSv,
  PACKAGE_OBLIGATIONS,
  probePackageObligations,
} from '../obligations'

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const TODAY = '2026-10-16'

type Chain = Parameters<TableMockResolver>[0]

/** The value of the first `method(column, value)` call on a chain. */
function arg(chain: Chain, method: string, column: string): unknown {
  return chain.find((c) => c.method === method && c.args[0] === column)?.args[1]
}

function supabaseWith(tables: Parameters<typeof createTableMockSupabase>[0]) {
  const mock = createTableMockSupabase(tables)
  return { supabase: mock.supabase as unknown as SupabaseClient, mock }
}

describe('obligation catalogue', () => {
  it('gives every switchable package its obligations, and every obligation one package and a label', () => {
    const switchable = PACKAGES.filter((p) => p.switchable).map((p) => p.id).sort()
    expect(Object.keys(PACKAGE_OBLIGATIONS).sort()).toEqual(switchable)
    const listed = Object.values(PACKAGE_OBLIGATIONS).flat()
    expect([...listed].sort()).toEqual([...OBLIGATION_CODES].sort())
    expect(new Set(listed).size).toBe(listed.length)
    for (const code of OBLIGATION_CODES) {
      expect(OBLIGATION_LABELS[code].sv.length, code).toBeGreaterThan(0)
      expect(OBLIGATION_LABELS[code].en.length, code).toBeGreaterThan(0)
    }
  })

  it('joins the obligations into one phrase per language and ignores codes it does not know', () => {
    expect(obligationsPhraseSv(['unpaid_customer_invoices', 'active_recurring_invoices', 'open_collection_cases'])).toBe(
      'obetalda kundfakturor, aktiva återkommande fakturor och öppna inkassoärenden',
    )
    expect(obligationsPhraseEn(['open_salary_runs', 'unfiled_agi'])).toBe(
      'salary runs not yet paid and booked and employer declarations (AGI) not yet filed',
    )
    expect(obligationsPhraseSv(['something_new'])).toBe('')
  })
})

describe('probePackageObligations', () => {
  it('finds nothing open when every table is empty', async () => {
    for (const pkg of PACKAGES.filter((p) => p.switchable)) {
      const { supabase } = supabaseWith({})
      expect(await probePackageObligations(supabase, COMPANY_ID, pkg.id as never, { today: TODAY }), pkg.id).toEqual([])
    }
  })

  it('scopes every read to the company', async () => {
    const { supabase, mock } = supabaseWith({})
    await loadOpenObligations(supabase, COMPANY_ID, PACKAGES.map((p) => p.id), { today: TODAY })
    for (const table of new Set(mock.tables())) {
      const companyFilters = mock.findCalls(table, 'eq').filter((args) => args[0] === 'company_id')
      expect(companyFilters.length, table).toBeGreaterThan(0)
      for (const args of companyFilters) expect(args[1], table).toBe(COMPANY_ID)
    }
  })

  it('names an open salary run, an unfiled AGI and an unmatched payout for Lön', async () => {
    const salaryRuns: TableMockResolver = (chain) => {
      const statuses = arg(chain, 'in', 'status') as string[] | undefined
      if (statuses?.includes('draft')) return { data: [{ id: 'draft-run' }] }
      if (statuses?.includes('booked')) {
        return { data: [{ id: 'run-sep', period_year: 2026, period_month: 9, payment_date: '2026-09-25' }] }
      }
      if (arg(chain, 'eq', 'status') === 'booked') {
        return {
          data: [{ id: 'run-sep', period_year: 2026, period_month: 9, payment_date: '2026-09-25', salary_entry_id: 'je-sep' }],
        }
      }
      return { data: [] }
    }
    const transactions: TableMockResolver = (chain) =>
      chain.some((c) => c.method === 'gte' && c.args[0] === 'date') ? { data: [{ id: 'tx-1' }] } : { data: [] }
    const { supabase } = supabaseWith({
      salary_runs: salaryRuns,
      agi_declarations: { data: [] },
      deadlines: { data: [] },
      transactions,
    })
    expect(await probePackageObligations(supabase, COMPANY_ID, 'payroll', { today: TODAY })).toEqual([
      'open_salary_runs',
      'unfiled_agi',
      'unmatched_salary_payments',
    ])
  })

  it('counts an AGI as filed by its declaration or by the completed deadline of the payout month', async () => {
    const run = { id: 'run-sep', period_year: 2026, period_month: 8, payment_date: '2026-09-25' }
    const salaryRuns: TableMockResolver = (chain) =>
      (arg(chain, 'in', 'status') as string[] | undefined)?.includes('booked') ? { data: [run] } : { data: [] }

    const byDeclaration = supabaseWith({
      salary_runs: salaryRuns,
      agi_declarations: { data: [{ salary_run_id: 'run-sep' }] },
      deadlines: { data: [] },
    })
    expect(await probePackageObligations(byDeclaration.supabase, COMPANY_ID, 'payroll', { today: TODAY })).toEqual([])

    const byDeadline = supabaseWith({
      salary_runs: salaryRuns,
      agi_declarations: { data: [] },
      deadlines: { data: [{ tax_period: '2026-09' }] },
    })
    expect(await probePackageObligations(byDeadline.supabase, COMPANY_ID, 'payroll', { today: TODAY })).toEqual([])
    // The deadline is looked up by the payout month (the redovisningsperiod), not the earned month.
    expect(byDeadline.mock.findCall('deadlines', 'in')).toEqual(['tax_period', ['2026-09']])
    // Only recent payouts: older periods are the deadline calendar's.
    expect(byDeadline.mock.findCall('salary_runs', 'gte')).toEqual(['payment_date', '2026-07-16'])
  })

  it('leaves a booked payout unmatched only once the bank lines for its date have arrived', async () => {
    const salaryRuns: TableMockResolver = (chain) =>
      arg(chain, 'eq', 'status') === 'booked'
        ? { data: [{ id: 'run-1', period_year: 2026, period_month: 10, payment_date: '2026-10-15', salary_entry_id: 'je-1' }] }
        : { data: [] }
    const noLinesYet = supabaseWith({ salary_runs: salaryRuns, transactions: { data: [] } })
    expect(await probePackageObligations(noLinesYet.supabase, COMPANY_ID, 'payroll', { today: TODAY })).toEqual([])

    const matched = supabaseWith({
      salary_runs: salaryRuns,
      transactions: (chain) =>
        chain.some((c) => c.method === 'in' && c.args[0] === 'journal_entry_id')
          ? { data: [{ journal_entry_id: 'je-1' }] }
          : { data: [{ id: 'tx-1' }] },
    })
    expect(await probePackageObligations(matched.supabase, COMPANY_ID, 'payroll', { today: TODAY })).toEqual([])
  })

  it('keeps Inventarier open while an asset has depreciation left to post, not once it is fully depreciated', async () => {
    const asset = { id: 'a1', acquisition_cost: 30000, salvage_value: 0, opening_accumulated_depreciation: 6000 }
    const left = supabaseWith({
      assets: { data: [asset] },
      depreciation_schedules: { data: [{ asset_id: 'a1', planned_depreciation: 6000 }] },
    })
    expect(await probePackageObligations(left.supabase, COMPANY_ID, 'assets', { today: TODAY })).toEqual(['active_assets'])

    const done = supabaseWith({
      assets: { data: [asset] },
      depreciation_schedules: {
        data: [
          { asset_id: 'a1', planned_depreciation: 12000 },
          { asset_id: 'a1', planned_depreciation: 12000 },
        ],
      },
    })
    expect(await probePackageObligations(done.supabase, COMPANY_ID, 'assets', { today: TODAY })).toEqual([])
    // Only posted depreciation counts.
    expect(done.mock.findCall('depreciation_schedules', 'not')).toEqual(['journal_entry_id', 'is', null])
  })

  it('finds open invoices, connections and unbooked days', async () => {
    const { supabase } = supabaseWith({
      invoices: { data: [{ id: 'i1' }] },
      pos_sales_days: { data: [{ id: 'd1' }] },
      shopify_connections: { data: [{ id: 's1' }] },
    })
    expect(await probePackageObligations(supabase, COMPANY_ID, 'customer-invoices', { today: TODAY })).toEqual([
      'unpaid_customer_invoices',
    ])
    expect(await probePackageObligations(supabase, COMPANY_ID, 'pos-and-webshop', { today: TODAY })).toEqual([
      'unbooked_pos_days',
      'active_webshop_connection',
    ])
  })

  it('counts an unbooked webshop order as open work, but not one a person hid', async () => {
    // The table answers like Postgres would: the one unbooked order is hidden.
    const orders = (hidden: boolean): TableMockResolver => (chain) => {
      const shownOnly = chain.some((c) => c.method === 'is' && c.args[0] === 'hidden_at' && c.args[1] === null)
      return { data: hidden && shownOnly ? [] : [{ id: 'o1' }] }
    }
    const shown = supabaseWith({ webshop_orders: orders(false) })
    expect(await probePackageObligations(shown.supabase, COMPANY_ID, 'pos-and-webshop', { today: TODAY })).toEqual([
      'unbooked_webshop_orders',
    ])
    const hidden = supabaseWith({ webshop_orders: orders(true) })
    expect(await probePackageObligations(hidden.supabase, COMPANY_ID, 'pos-and-webshop', { today: TODAY })).toEqual([])
  })

  it('keeps Kundfakturor open while a ROT/RUT begäran awaits its payout, not once it is settled, rejected or cancelled', async () => {
    // The table answers like Postgres would: only the rows the probe's own filters keep.
    const requests = (rows: Array<{ id: string; status: string; settlement_journal_entry_id: string | null }>): TableMockResolver =>
      (chain) => {
        const statuses = arg(chain, 'in', 'status') as string[] | undefined
        const voucherless = chain.some((c) => c.method === 'is' && c.args[0] === 'settlement_journal_entry_id' && c.args[1] === null)
        return {
          data: rows.filter((r) => (!statuses || statuses.includes(r.status)) && (!voucherless || r.settlement_journal_entry_id === null)),
        }
      }
    const probe = (rows: Parameters<typeof requests>[0]) =>
      probePackageObligations(supabaseWith({ rot_rut_payout_requests: requests(rows) }).supabase, COMPANY_ID, 'customer-invoices', {
        today: TODAY,
      })

    // Generated, submitted, and a beslut recorded (paid or partially paid) whose money is not booked yet: open.
    for (const status of ['generated', 'submitted', 'paid', 'partially_paid']) {
      expect(await probe([{ id: 'r1', status, settlement_journal_entry_id: null }]), status).toEqual(['open_rot_rut_payout_requests'])
    }
    // Settled (the payout booked), rejected (avslag) or cancelled: nothing left to arrive.
    expect(await probe([{ id: 'r1', status: 'paid', settlement_journal_entry_id: 'je-1' }])).toEqual([])
    expect(await probe([{ id: 'r1', status: 'partially_paid', settlement_journal_entry_id: 'je-2' }])).toEqual([])
    expect(await probe([{ id: 'r1', status: 'rejected', settlement_journal_entry_id: null }])).toEqual([])
    expect(await probe([{ id: 'r1', status: 'cancelled', settlement_journal_entry_id: null }])).toEqual([])
  })

  it('keeps Kundfakturor open for an owed invoice, never for a sent credit note with nothing remaining (crm#1435)', async () => {
    type Row = { id: string; status: string; document_type: string; credited_invoice_id: string | null; remaining_amount: number }
    // The table answers like Postgres would: only the rows the probe's own filters keep.
    const invoices = (rows: Row[]): TableMockResolver => (chain) => ({
      data: rows.filter((r) => {
        const statuses = arg(chain, 'in', 'status') as string[] | undefined
        const docType = arg(chain, 'eq', 'document_type')
        const noCredit = chain.some((c) => c.method === 'is' && c.args[0] === 'credited_invoice_id' && c.args[1] === null)
        const minRemaining = arg(chain, 'gt', 'remaining_amount') as number | undefined
        return (
          (!statuses || statuses.includes(r.status)) &&
          (docType === undefined || r.document_type === docType) &&
          (!noCredit || r.credited_invoice_id === null) &&
          (minRemaining === undefined || r.remaining_amount > minRemaining)
        )
      }),
    })
    const probe = (rows: Row[]) =>
      probePackageObligations(supabaseWith({ invoices: invoices(rows) }).supabase, COMPANY_ID, 'customer-invoices', { today: TODAY })

    const creditNote: Row = { id: 'kr', status: 'sent', document_type: 'invoice', credited_invoice_id: 'inv-7', remaining_amount: 0 }
    const partlyPaid: Row = { id: 'f1', status: 'partially_paid', document_type: 'invoice', credited_invoice_id: null, remaining_amount: 400 }
    expect(await probe([creditNote])).toEqual([])
    expect(await probe([creditNote, partlyPaid])).toEqual(['unpaid_customer_invoices'])
  })

  it('keeps Utlägg winding down while an expense an employee sent in waits for a decision', async () => {
    const waiting = supabaseWith({ employee_expense_reports: { data: [{ id: 'r1' }] } })
    expect(await probePackageObligations(waiting.supabase, COMPANY_ID, 'expenses', { today: TODAY })).toEqual([
      'waiting_employee_expense_reports',
    ])
    // Only an open report: waiting, or being approved.
    expect(waiting.mock.findCalls('employee_expense_reports', 'in')).toEqual([['status', ['pending', 'approving']]])
  })

  it('counts no expense report while their table is not in the database yet', async () => {
    for (const code of ['42P01', 'PGRST205']) {
      const { supabase } = supabaseWith({ employee_expense_reports: { data: null, error: { code, message: 'no such table' } } })
      expect(await probePackageObligations(supabase, COMPANY_ID, 'expenses', { today: TODAY })).toEqual([])
    }
  })

  it('counts an obligation whose read fails as open', async () => {
    const { supabase } = supabaseWith({ expense_claims: { data: null, error: { message: 'down' } } })
    expect(await probePackageObligations(supabase, COMPANY_ID, 'expenses', { today: TODAY })).toEqual([
      'unpaid_expense_claims',
    ])
  })
})

describe('loadOpenObligations', () => {
  it('answers every requested switchable package and skips Bokföring', async () => {
    const { supabase, mock } = supabaseWith({ expense_claims: { data: [{ id: 'e1' }] } })
    const result = await loadOpenObligations(supabase, COMPANY_ID, ['bookkeeping', 'expenses', 'bank'], { today: TODAY })
    expect(result).toEqual({ expenses: ['unpaid_expense_claims'], bank: [] })
    expect(mock.tables()).not.toContain('salary_runs')
  })

  it('reads nothing when no package is asked about', async () => {
    const { supabase, mock } = supabaseWith({})
    expect(await loadOpenObligations(supabase, COMPANY_ID, [])).toEqual({})
    expect(mock.tables()).toEqual([])
  })
})
