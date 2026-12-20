import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/import/opening-balance/unlinked', () => ({ findUnlinkedOpeningBalance: vi.fn(async () => null) }))

import { generateSIEExport } from '../sie-export'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'

/**
 * A year ending 29 February 2024 from a source system that ends every year on
 * 28 February: its resultatavslut is dated the 28th. The year's own file and
 * the next year's file both say what the result accounts held before it.
 */
const COMPANY = 'company-1'
const entry = (id: string, period: string, date: string, voucher_number: number) => ({
  id, company_id: COMPANY, fiscal_period_id: period, entry_date: date, description: id, voucher_series: 'A', voucher_number,
  status: 'posted', source_type: 'import', reverses_id: null, correction_of_id: null,
})
const line = (entryId: string, account: string, debit: number, credit: number) => ({
  id: `${entryId}-${account}`, journal_entry_id: entryId, account_number: account, debit_amount: debit, credit_amount: credit,
  line_description: null, dimensions: {},
})

/** Sales of 1 000 kr closed to 2099 on `closingDate`, with or without a bank transfer on the year's last day. */
async function fileOf(period: 'p-2024' | 'p-2025', closingDate: string, transferOnLastDay: boolean): Promise<string[]> {
  const { supabase } = createLedgerFakeDb({
    companyId: COMPANY,
    tables: {
      fiscal_periods: [
        { id: 'p-2024', company_id: COMPANY, period_start: '2023-03-01', period_end: '2024-02-29', opening_balance_entry_id: null, closing_entry_id: null, is_closed: false },
        { id: 'p-2025', company_id: COMPANY, period_start: '2024-03-01', period_end: '2025-02-28', opening_balance_entry_id: null, closing_entry_id: null, is_closed: false },
      ],
      journal_entries: [
        entry('sale', 'p-2024', '2023-06-01', 1),
        entry('closing', 'p-2024', closingDate, 2),
        ...(transferOnLastDay ? [entry('transfer', 'p-2024', '2024-02-29', 3)] : []),
        entry('next', 'p-2025', '2024-04-01', 1),
      ],
      journal_entry_lines: [
        line('sale', '1930', 1000, 0), line('sale', '3001', 0, 1000),
        line('closing', '3001', 1000, 0), line('closing', '2099', 0, 1000),
        ...(transferOnLastDay ? [line('transfer', '1940', 50, 0), line('transfer', '1930', 0, 50)] : []),
        line('next', '1930', 10, 0), line('next', '3001', 0, 10),
      ],
      chart_of_accounts: [],
    },
  })
  const file = await generateSIEExport(supabase as never, COMPANY, {
    fiscal_period_id: period, company_name: 'Test AB', org_number: '556677-8899', program_name: 'Accounted',
  })
  return file.split('\r\n')
}

describe('SIE export of a year ending 29 February whose closing is dated the 28th', () => {
  it.each([
    ['2024-02-29', false],
    ['2024-02-28', true],
    ['2024-02-28', false],
  ])('closing on %s, another verifikat on the last day: %s', async (closingDate, transferOnLastDay) => {
    expect(await fileOf('p-2024', closingDate, transferOnLastDay)).toContain('#RES 0 3001 -1000.00')
    expect(await fileOf('p-2025', closingDate, transferOnLastDay)).toContain('#RES -1 3001 -1000.00')
  })
})
