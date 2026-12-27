import { describe, expect, it, vi } from 'vitest'
import type { OperationContext } from '@/lib/operations/types'
import type { MomsPeriod } from '@/types'
import { createRowsMockSupabase, makeVatRegistration, vatRegistrationRow } from '@/tests/helpers'

vi.mock('@/lib/currency/ecb', () => ({
  fetchLastEcbEuroRates: async (_currency: string, days: string[]) => ({ ok: true, rates: new Map(days.map((day) => [day, { currency: 'SEK', rate: 10, date: day }])) }),
}))

import { vatRegistrationReport } from '../load'

/**
 * What the loader reads beside the period's own verifikat, on rows in memory.
 * The whole of it runs on real Postgres in
 * tests/pg/vat-registration-report.pg.test.ts.
 */
const COMPANY = 'company-1'
const { vat_registration_id } = makeVatRegistration()

interface Verifikat {
  id: string
  entry_date: string
  lines: Array<[account: string, debit: number]>
  source_type?: string
  source_id?: string
  reverses_id?: string
  correction_of_id?: string
  status?: 'posted' | 'reversed'
}

/** The report of a period of 2026: the third quarter unless another is asked for. */
async function reportFor(verifikat: Verifikat[], supplier_invoices: Array<Record<string, unknown>> = [], [period_type, period]: [MomsPeriod, number] = ['quarterly', 3]) {
  const entries = verifikat.map(({ lines, ...entry }) => ({
    company_id: COMPANY, voucher_series: 'A', voucher_number: 1, description: entry.id, status: 'posted', source_type: 'manual', source_id: null, reverses_id: null, correction_of_id: null, ...entry,
    lines: lines.map(([account_number, debit], i) => ({ id: `${entry.id}-${i}`, account_number, debit_amount: Math.max(debit, 0), credit_amount: Math.max(-debit, 0) })),
  }))
  const { supabase, setTable } = createRowsMockSupabase({
    vat_registrations: [vatRegistrationRow()], journal_entries: entries, journal_entry_lines: [], invoices: [], fiscal_periods: [],
    supplier_invoices: supplier_invoices.map((invoice) => ({ company_id: COMPANY, vat_registration_id, ...invoice })),
    ledger_account_days: entries.flatMap(({ entry_date, lines }) => lines.map((line) => ({ company_id: COMPANY, entry_date, account_number: line.account_number, debit: line.debit_amount, credit: line.credit_amount }))),
  })
  setTable('rpc:ledger_account_days_ready', { data: true })
  setTable('rpc:get_entries_with_account_lines', ([call]) => {
    const { p_start, p_end, p_accounts } = call!.args[0] as { p_start: string; p_end: string; p_accounts: string[] }
    return { data: entries.filter((entry) => entry.entry_date >= p_start && entry.entry_date <= p_end && entry.lines.some((line) => p_accounts.includes(line.account_number))) }
  })
  const log = { error: (...said: unknown[]) => { throw new Error(said.map(String).join(' ')) } }
  const outcome = await vatRegistrationReport({ supabase, companyId: COMPANY, userId: 'user-1', log } as unknown as OperationContext, { vat_registration_id, period_type, year: 2026, period })
  if (!outcome.ok) throw new Error(outcome.code)
  return outcome.data
}

describe('what the filing period before left to settle', () => {
  // A supplier credited 1 000 of VAT and nothing else in May, booked as 1 000 and corrected to 500, with 5 000 of older VAT on the account.
  const spring: Verifikat[] = [
    { id: 'older', entry_date: '2026-02-10', lines: [['4010', 25_000], ['2682', 5_000], ['1930', -30_000]] },
    { id: 'credited', entry_date: '2026-05-20', source_type: 'supplier_credit_note', source_id: 'credit-note', status: 'reversed', lines: [['2440', 1_000], ['2682', -1_000]] },
    { id: 'storno', entry_date: '2026-05-20', source_type: 'storno', reverses_id: 'credited', lines: [['2682', 1_000], ['2440', -1_000]] },
    { id: 'corrected', entry_date: '2026-05-20', source_type: 'correction', correction_of_id: 'credited', lines: [['2440', 500], ['2682', -500]] },
  ]
  const creditNote = (registration_journal_entry_id: string) => ({
    id: 'credit-note', status: 'credited', is_credit_note: true, currency: 'SEK', exchange_rate: null, registration_purchase: 'local_vat', invoice_date: '2026-05-20', delivery_date: null,
    credited_invoice_id: null, registration_journal_entry_id, payment_journal_entry_id: null, items: [{ account_number: '4010', line_total: 0, vat_rate: 0.21, vat_amount: 1_000, reverse_charge_rate: null, reverse_charge_deduction_share: null }],
  })
  const paid: Verifikat = { id: 'paid', entry_date: '2026-08-10', lines: [['2682', 500], ['1930', -500]] }

  it.each([
    ['the invoice names the rättelse', 'corrected'],
    ['the invoice still names the first verifikat, in a locked period', 'credited'],
  ])('is a corrected credit note’s, and its payment is no VAT: %s', async (_how, link) => {
    expect(await reportFor([...spring, paid], [creditNote(link)])).toMatchObject({
      settlements: [{ input_vat_sek: 500 }], totals: { input_vat_sek: 0 }, warnings: [], nil_return: true,
    })
  })

  it('is nothing once the rättelse is reversed too: what is paid then is VAT', async () => {
    const reversed: Verifikat = { id: 'reversed', entry_date: '2026-06-02', source_type: 'storno', reverses_id: 'corrected', lines: [['2682', 500], ['2440', -500]] }
    expect(await reportFor([...spring, reversed, paid], [creditNote('corrected')])).toMatchObject({ settlements: [], totals: { input_vat_sek: 500 } })
  })
})

describe('VAT taken off against a supplier, as much as July left', () => {
  const summer: Verifikat[] = [
    { id: 'july', entry_date: '2026-07-06', lines: [['4010', 3_000], ['2682', 630], ['1930', -3_630]] },
    { id: 'august', entry_date: '2026-08-05', lines: [['4010', 1_000], ['2682', 210], ['1930', -1_210]] },
    { id: 'claimed', entry_date: '2026-08-20', lines: [['2440', 630], ['2682', -630]] },
  ]

  it('is the refund of July when the return is filed every month', async () => {
    expect(await reportFor(summer, [], ['monthly', 8])).toMatchObject({ settlements: [{ input_vat_sek: -630 }], unplaced: [], totals: { input_vat_sek: 210 }, warnings: [] })
  })

  it.each<[MomsPeriod, number]>([['quarterly', 3], ['yearly', 1]])('is not placed when July is no period of its own, and the report says what it assumed: %s', async (...period) => {
    expect(await reportFor(summer, [], period)).toMatchObject({
      settlements: [], unplaced: [{ input_vat_sek: -630 }], totals: { input_vat_sek: 840 },
      warnings: [{ code: 'vat_without_purchase', message_sv: expect.stringContaining('en deklaration per kvartal.'), message_en: expect.stringContaining('one return per quarter.') }],
    })
  })

  it('is the refund of a quarter in the figures of the whole year too', async () => {
    // July and August left 630 + 210 = 840, claimed in October.
    const claimed: Verifikat = { id: 'claimed', entry_date: '2026-10-12', lines: [['2440', 840], ['2682', -840]] }
    expect(await reportFor([...summer.slice(0, 2), claimed], [], ['yearly', 1])).toMatchObject({ settlements: [{ input_vat_sek: -840 }], unplaced: [], totals: { input_vat_sek: 840 }, warnings: [] })
  })
})
