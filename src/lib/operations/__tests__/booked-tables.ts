import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

export type Row = Record<string, unknown>
type Calls = { method: string; args: unknown[] }[]

const COMPANY = 'co-1'

/** A column as a filter names it, a path into the reading included (extracted_data->totals->>total). */
const at = (row: Row, column: unknown): unknown =>
  String(column).split(/->>?/).reduce<unknown>((value, key) => (value as Row | null | undefined)?.[key], row)

/** The rows a read's own filters leave, so a filter that is missing shows. */
export function filtered(rows: Row[], calls: Calls): Row[] {
  return calls.reduce((left, { method, args: [column, value, list] }) => {
    if (method === 'eq') return left.filter((row) => String(at(row, column)) === String(value))
    if (method === 'neq') return left.filter((row) => at(row, column) !== value)
    if (method === 'is') return left.filter((row) => (at(row, column) ?? null) === value)
    if (method === 'in') return left.filter((row) => (value as unknown[]).includes(at(row, column)))
    if (method === 'not' && value === 'is') return left.filter((row) => (at(row, column) ?? null) !== list)
    if (method === 'not') return left.filter((row) => !String(list).slice(1, -1).split(',').includes(String(at(row, column))))
    return left
  }, rows)
}

/** A database of invented rows, each of company co-1 unless it says another. */
export function database(tables: Record<string, Row[]>) {
  const mock = createTableMockSupabase()
  for (const [name, rows] of Object.entries(tables)) {
    const owned = rows.map((row) => ({ company_id: COMPANY, ...row }))
    mock.setTable(name, (calls) => ({ data: filtered(owned, calls), error: null }))
  }
  return { ...mock, supabase: mock.supabase as unknown as SupabaseClient }
}

type Line = [account: string, debit: number, credit: number]
export const bookingLines = (...lines: Line[]) =>
  lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount }))

/** A purchase of `gross` kronor with 25 % moms, against the bank or `settledOn`. */
export const purchaseLines = (gross: number, settledOn = '1930') =>
  bookingLines(['5410', gross * 0.8, 0], ['2641', gross * 0.2, 0], [settledOn, 0, gross])

/** The payment of an invoice that is booked: no purchase of its own. */
export const paymentLines = (gross: number) => bookingLines(['2440', gross, 0], ['1930', 0, gross])

export const verifikat = (id: string, number: number, lines: ReturnType<typeof bookingLines>, overrides: Row = {}): Row => ({
  id, status: 'posted', source_type: 'manual', entry_date: '2026-11-03', description: 'Exempel AB', voucher_series: 'A', voucher_number: number, lines, ...overrides,
})
