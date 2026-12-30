import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { createTableMockSupabase } from '@/tests/helpers'
import { pdfTextStrings } from '@/tests/pdf-text'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { TrialBalanceRow } from '@/types'

const trialBalance = vi.fn()
vi.mock('@/lib/reports/trial-balance', () => ({
  generateTrialBalance: (...args: unknown[]) => trialBalance(...args),
}))

import { verifikat } from '@/lib/reports/__tests__/closed-year-fixture'
import { checkResultWarning } from '@/lib/reports/declaration-tie'
import { generateInk3Underlag, Ink3WrongLegalFormError } from '../ink3-engine'
import { Ink3PeriodNotSupportedError } from '../field-table'
import { Ink3UnderlagPDF } from '../pdf-template'
import { putInk3UnderlagInputs, getInk3UnderlagInputs } from '../inputs-service'

const COMPANY = 'company-1'
const PERIOD = '11111111-1111-4111-8111-111111111111'

function rows(balances: Record<string, number>): TrialBalanceRow[] {
  return Object.entries(balances).map(([account, balance]) => ({
    account_number: account,
    account_name: `Konto ${account}`,
    account_class: Number(account.charAt(0)),
    opening_debit: 0,
    opening_credit: 0,
    period_debit: 0,
    period_credit: 0,
    closing_debit: balance > 0 ? balance : 0,
    closing_credit: balance < 0 ? -balance : 0,
  }))
}

function setup(opts: { entityType?: string; periodEnd?: string; period?: boolean; inputs?: unknown } = {}) {
  const { supabase, setTable, findCall } = createTableMockSupabase()
  setTable(
    'fiscal_periods',
    opts.period === false
      ? { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } }
      : {
          data: {
            id: PERIOD,
            name: '2026',
            period_start: '2026-01-01',
            period_end: opts.periodEnd ?? '2026-12-31',
            is_closed: true,
            closing_entry_id: 'closing-1',
            opening_balance_entry_id: null,
          },
        },
  )
  setTable('company_settings', { data: { company_name: 'Föreningen', org_number: '802400-0000', entity_type: opts.entityType ?? 'ideell_forening' } })
  setTable('companies', { data: { entity_type: opts.entityType ?? 'ideell_forening' } })
  setTable('ink3_underlag_inputs', { data: opts.inputs ?? null })
  return { supabase: supabase as unknown as SupabaseClient, setTable, findCall }
}

beforeEach(() => {
  vi.clearAllMocks()
  trialBalance.mockImplementation(async (_s: unknown, _c: unknown, _p: unknown, options: { closingEntry: string }) => ({
    rows:
      options.closingEntry === 'include'
        ? rows({ '1930': 30_000, '2069': -10_000, '2068': -20_000 })
        : rows({ '1930': 30_000, '2068': -20_000, '3901': -15_000, '3010': -5_000, '5010': 10_000 }),
    totalDebit: 0,
    totalCredit: 0,
    isBalanced: true,
  }))
})

describe('generateInk3Underlag: the register names another legal form', () => {
  it('stops the send for an aktiebolag set up as an ideell förening, and says so first', async () => {
    const { supabase, setTable } = setup()
    setTable('companies', {
      data: { entity_type: 'ideell_forening', org_number: '802400-0000', legal_entity_type: 'Aktiebolag', snapshot_org_number: '8024000000' },
    })

    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)

    const text =
      'Registret anger företagsformen aktiebolag för organisationsnumret, men företaget är upplagt som ideell förening i Accounted. ' +
      'Deklarationen här följer reglerna för ideell förening, inte för aktiebolag, så deklarationen kan inte skickas till Skatteverket. ' +
      'Kontakta supporten om företagsformen behöver ändras.'
    expect(underlag.warnings[0]).toBe(text)
    expect(underlag.blockers[0]).toBe(text)
  })

  it("stops the send on the onboarding's snapshot, which carries no number", async () => {
    const { supabase, setTable } = setup()
    setTable('companies', {
      data: { entity_type: 'ideell_forening', org_number: '802400-0000', legal_entity_type: 'Ekonomisk förening', snapshot_org_number: null },
    })

    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)

    expect(underlag.blockers[0]).toContain('Registret anger företagsformen ekonomisk förening för organisationsnumret')
    expect(underlag.warnings[0]).toBe(underlag.blockers[0])
  })

  it('names the register\'s form, without stopping the send, for a samfällighetsförening set up as an ideell förening', async () => {
    const { supabase, setTable } = setup()
    setTable('companies', {
      data: { entity_type: 'ideell_forening', org_number: '802400-0000', legal_entity_type: 'Samfällighet', snapshot_org_number: null },
    })

    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)

    // First after the reasons that stop the send.
    expect(underlag.warnings[underlag.blockers.length]).toBe(
      'Registret anger företagsformen samfällighetsförening för organisationsnumret, men företaget är upplagt som ideell förening i Accounted. ' +
        'Accounted stöder inte samfällighetsförening ännu. Deklarationen här följer reglerna för ideell förening, inte för samfällighetsförening.',
    )
    expect(underlag.blockers.some((b) => b.startsWith('Registret anger'))).toBe(false)
  })

  it('puts a text that does not stop the send after the reasons that do', async () => {
    trialBalance.mockImplementation(async () => ({
      rows: rows({ '1930': 30_000, '2068': -20_000, '3901': -15_000, '3010': -5_000, '5010': 10_000 }),
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }))
    const { supabase, setTable } = setup()
    setTable('companies', {
      data: { entity_type: 'ideell_forening', org_number: '802400-0000', legal_entity_type: 'Samfällighet', snapshot_org_number: null },
    })

    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)

    expect(underlag.blockers).toEqual([expect.stringContaining('behöver din bedömning'), expect.stringContaining('allmännyttig')])
    expect(underlag.warnings.slice(0, 3)).toEqual([
      ...underlag.blockers,
      expect.stringContaining('Registret anger företagsformen samfällighetsförening'),
    ])
    expect(underlag.warnings.filter((w) => w.startsWith('Registret anger'))).toHaveLength(1)
  })

  it('names nothing when the register names an ideell förening', async () => {
    const { supabase, setTable } = setup()
    setTable('companies', {
      data: { entity_type: 'ideell_forening', org_number: '802400-0000', legal_entity_type: 'Ideell förening', snapshot_org_number: '802400-0000' },
    })

    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)

    expect(underlag.warnings.some((w) => w.startsWith('Registret anger'))).toBe(false)
    expect(underlag.blockers.some((b) => b.startsWith('Registret anger'))).toBe(false)
  })
})

describe('generateInk3Underlag', () => {
  it('reads the period, the form, the inputs and both trial balances', async () => {
    const { supabase, findCall } = setup({
      inputs: { allmannyttig: true, account_treatments: { '3010': 'taxable', '5010': 'exempt' }, field_overrides: { '8822': true } },
    })
    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)
    expect(underlag.beskattningsperiod).toBe('2026P4')
    expect(underlag.fieldTable.files).toContain('INK3R_SKV2003-33-02-26-07.xls')
    expect(underlag.companyInfo).toEqual({ companyName: 'Föreningen', orgNumber: '802400-0000' })
    expect(underlag.allmannyttig).toBe(true)
    expect(underlag.filing).toMatchObject({ '8650': 15_000, '8653': 5_000, '8673': 5_000, '8751': 10_000, '8663': 10_000, '8822': 'X' })
    expect(underlag).toMatchObject({ complete: true, blockers: [], resultNotInEquity: 0 })
    expect(trialBalance.mock.calls.map((c) => (c[3] as { closingEntry: string }).closingEntry)).toEqual(['include', 'exclude-final'])
    // 2069 holds the result: no verifikat has to say where it went.
    expect(findCall('rpc:get_entries_with_account_lines', 'rpc')).toBeUndefined()
  })

  it('answers what stops the send, and the result the bokslut has not moved to equity', async () => {
    trialBalance.mockImplementation(async () => ({
      rows: rows({ '1930': 30_000, '2068': -20_000, '3901': -15_000, '3010': -5_000, '5010': 10_000 }),
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }))
    const underlag = await generateInk3Underlag(setup().supabase, COMPANY, PERIOD)
    expect(underlag.complete).toBe(false)
    expect(underlag.blockers).toEqual([expect.stringContaining('behöver din bedömning'), expect.stringContaining('allmännyttig')])
    expect(underlag.warnings.slice(0, 2)).toEqual(underlag.blockers)
    expect(underlag.resultNotInEquity).toBe(10_000)
  })

  // 7 000 from last year on 2069 and in the bank, beside this year's 10 000.
  it.each([
    ["files a 2069 that still holds last year's result", 10_000, []],
    ['stops a 2069 the resultatavslut put something else on', 12_000, [expect.stringContaining('stämmer inte med det bokförda resultatet på konto 2069')]],
  ])('%s: reads what the year moved to 5.12 Eget kapital', async (_case, moved, blockers) => {
    trialBalance.mockImplementation(async (_s: unknown, _c: unknown, _p: unknown, options: { closingEntry: string }) => ({
      rows:
        options.closingEntry === 'include'
          ? rows({ '1930': 37_000, '2069': -17_000, '2068': -20_000 })
          : rows({ '1930': 37_000, '2069': -7_000, '2068': -20_000, '3901': -15_000, '3010': -5_000, '5010': 10_000 }),
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }))
    const { supabase, setTable, findCall } = setup({
      inputs: { allmannyttig: false, account_treatments: { '3010': 'taxable', '5010': 'exempt' }, field_overrides: {} },
    })
    setTable('rpc:get_entries_with_account_lines', { data: [verifikat({ '8999': moved, '2069': -moved })] })
    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)
    expect(underlag.blockers).toEqual(blockers)
    // Without it the ingående balans would count as booked this year.
    expect(findCall('fiscal_periods', 'select')).toEqual([expect.stringContaining('opening_balance_entry_id')])
    expect(findCall('rpc:get_entries_with_account_lines', 'rpc')).toEqual([
      expect.objectContaining({ p_company_id: COMPANY, p_start: '2026-01-01', p_end: '2026-12-31' }),
    ])
  })

  it('takes 7.5a from the fonder the closed books\' trial balance opens the year with', async () => {
    // The trial balance opens 2124 at 100 000 kr however the year got its IB
    // (a linked IB verifikat, or one on the first day the year does not link).
    const fond: TrialBalanceRow = {
      account_number: '2124',
      account_name: 'Periodiseringsfond 2024',
      account_class: 2,
      opening_debit: 0,
      opening_credit: 100_000,
      period_debit: 0,
      period_credit: 0,
      closing_debit: 0,
      closing_credit: 100_000,
    }
    // Only the closed books' trial balance carries the fond: 7.5a must read it.
    trialBalance.mockImplementation(async (_s: unknown, _c: unknown, _p: unknown, options: { closingEntry: string }) => ({
      rows: options.closingEntry === 'include'
        ? [...rows({ '1930': 130_000, '2069': -10_000, '2068': -20_000 }), fond]
        : rows({ '1930': 30_000, '2068': -20_000, '3901': -15_000, '3010': -5_000, '5010': 10_000 }),
      totalDebit: 0,
      totalCredit: 0,
      isBalanced: true,
    }))
    const { supabase } = setup({ inputs: { allmannyttig: true, account_treatments: {}, field_overrides: {} } })
    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)
    // 100 000 kr at 2,55 % (statslåneräntan 2025-11-30) for a twelve-month 2026.
    expect(underlag.filing['8688']).toBe(2_550)
  })

  it('reads the chart\'s SRU codes: an income account coupled to 8651 goes to 6.2, taxable in full', async () => {
    const { supabase, setTable, findCall } = setup({
      inputs: { allmannyttig: false, account_treatments: { '3010': 'exempt', '5010': 'taxable' }, field_overrides: {} },
    })
    setTable('chart_of_accounts', { data: [{ account_number: '3010', sru_code: '8651' }, { account_number: '5010', sru_code: '7513' }] })
    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)
    expect(underlag.filing).toMatchObject({ '8651': 5_000, '8671': 5_000, '8751': 10_000, '8771': 10_000 })
    expect(underlag.filing['8653']).toBeUndefined()
    expect(underlag.accounts.map((a) => a.accountNumber)).toEqual(['5010'])
    expect(findCall('chart_of_accounts', 'eq')).toEqual(['company_id', COMPANY])
  })

  it('refuses a form that does not file INK3', async () => {
    const { supabase } = setup({ entityType: 'aktiebolag' })
    await expect(generateInk3Underlag(supabase, COMPANY, PERIOD)).rejects.toBeInstanceOf(Ink3WrongLegalFormError)
  })

  it('names the räkenskapsår its own period when an earlier edition covers it', async () => {
    const { supabase } = setup({ periodEnd: '2027-04-30' })
    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)
    expect(underlag.beskattningsperiod).toBe('2027P1')
    expect(underlag.fieldTable.beskattningsperiod).toBe('2026P4')
    expect(underlag.fieldTable.files).toContain('INK3R_SKV2003-33-02-26-07.xls')
  })

  // Due 15 January 2027: a brutet räkenskapsår ending in June 2026 is
  // 2026P2, which the 2025P4 edition covers (2026P4's 8037 is not on it).
  it('takes the 2025P4 codes for a räkenskapsår ending 2026-06-30', async () => {
    const { supabase } = setup({ periodEnd: '2026-06-30' })
    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)
    expect(underlag.beskattningsperiod).toBe('2026P2')
    expect(underlag.fieldTable.beskattningsperiod).toBe('2025P4')
    expect(underlag.fieldTable.files).toContain('INK3R_SKV2003-32-02-24-07.xls')
    expect(underlag.fields.map((f) => f.code)).not.toContain('8037')
    expect(underlag.filing).toMatchObject({ '8650': 15_000, '8653': 5_000, '8751': 10_000, '8663': 10_000 })
  })

  it('refuses a räkenskapsår without a pinned field table', async () => {
    const { supabase } = setup({ periodEnd: '2025-06-30' })
    await expect(generateInk3Underlag(supabase, COMPANY, PERIOD)).rejects.toBeInstanceOf(Ink3PeriodNotSupportedError)
  })

  it('throws for a period that is not the company\'s', async () => {
    const { supabase } = setup({ period: false })
    await expect(generateInk3Underlag(supabase, COMPANY, PERIOD)).rejects.toThrow('Fiscal period not found')
  })
})

describe('Ink3UnderlagPDF', () => {
  it('renders the rutor, both columns and the note that nothing is filed', async () => {
    const { supabase } = setup({
      inputs: { allmannyttig: true, account_treatments: { '3010': 'taxable', '5010': 'shared' }, field_overrides: { '8822': true } },
    })
    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)
    const pdf = await renderToBuffer(Ink3UnderlagPDF({ underlag, generatedAt: '2026-10-15T10:00:00Z' }))
    const text = pdfTextStrings(Buffer.from(pdf)).join(' ')
    expect(text).toContain('Inkomstdeklaration 3, underlag')
    expect(text).toContain('Detta är inte en inlämnad')
    // Who may sign (Skatteverket, Deklarera och betala skatt i en ideell förening): ensam firmatecknare in the e-tjänst, paper otherwise.
    expect(text).toContain('SKV 4801')
    expect(text).toContain('Mina sidor')
    expect(text).toContain('FE 8000')
    expect(text).toContain('Som ska tas upp/dras av')
    expect(text).toContain('8673')
    expect(text).toContain('15 000')
    expect(text).toContain('INK3SUF')
    expect(text).toContain('rutor markerade med *')
  })

  it('prints the sign of a loss named in a warning', async () => {
    const { supabase } = setup({})
    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)
    const warnings = [checkResultWarning(-17_996.4, -20_000, '2069') ?? '']
    const pdf = await renderToBuffer(Ink3UnderlagPDF({ underlag: { ...underlag, warnings }, generatedAt: '2026-10-15T10:00:00Z' }))
    const text = pdfTextStrings(Buffer.from(pdf)).join(' ').replace(/[\s\u00a0]+/g, ' ')
    expect(text).toContain('(-17 996,40 kr)')
    expect(text).toContain('(-20 000,00 kr)')
  })

  it('prints the 2025P4 share of the fastighet let out as a percentage', async () => {
    const { supabase } = setup({
      periodEnd: '2026-06-30',
      inputs: { allmannyttig: true, account_treatments: {}, field_overrides: { '8614': 25, '8615': 120 } },
    })
    const underlag = await generateInk3Underlag(supabase, COMPANY, PERIOD)
    const pdf = await renderToBuffer(Ink3UnderlagPDF({ underlag, generatedAt: '2026-12-09T10:00:00Z' }))
    const text = pdfTextStrings(Buffer.from(pdf)).join(' ')
    expect(text).toContain('INK3R_SKV2003-32-02-24-07.xls')
    expect(text).toContain('25 %')
    expect(text).toContain('Hur stor del av fastighetens yta som hyrs ut, ange procenttal')
  })
})

describe('INK3 inputs service', () => {
  const ctx = (supabase: SupabaseClient) => ({
    supabase,
    companyId: COMPANY,
    userId: 'user-1',
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), child: vi.fn() } as never,
  })
  const body = { allmannyttig: true, account_treatments: { '3010': 'taxable' as const }, field_overrides: { '8671': 1_000 } }

  it('404s a period that is not the company\'s, and reads the saved inputs of one that is', async () => {
    const other = createTableMockSupabase()
    other.setTable('fiscal_periods', { data: null })
    const outcome = await getInk3UnderlagInputs(ctx(other.supabase as unknown as SupabaseClient), PERIOD)
    expect(outcome).toMatchObject({ ok: false, code: 'FISCAL_PERIOD_NOT_FOUND' })

    const own = setup({ inputs: { allmannyttig: false, account_treatments: { '3010': 'exempt', '1930': 'taxable' }, field_overrides: {} } })
    expect(await getInk3UnderlagInputs(ctx(own.supabase), PERIOD)).toEqual({
      ok: true,
      data: { allmannyttig: false, accountTreatments: { '3010': 'exempt' }, fieldOverrides: {}, firstPage: {} },
    })
  })

  it('reads the saved first page, dropping what is not a first-page input', async () => {
    const own = setup({
      inputs: { allmannyttig: true, account_treatments: {}, field_overrides: {}, first_page: { '1.3': 48_000, '1.1': 5, '1.7': -1 } },
    })
    expect(await getInk3UnderlagInputs(ctx(own.supabase), PERIOD)).toMatchObject({ ok: true, data: { firstPage: { '1.3': 48_000 } } })
  })

  // Vercel serves the code before the migrations job adds the column.
  it('reads and saves without the first page while its column is missing', async () => {
    const missing = { code: '42703', message: 'column ink3_underlag_inputs.first_page does not exist' }
    const selects: string[] = []
    const upserts: unknown[] = []
    const chain = (columns: string) => {
      const result = columns.includes('first_page')
        ? { data: null, error: missing }
        : { data: { allmannyttig: true, account_treatments: {}, field_overrides: {} }, error: null }
      const q: Record<string, unknown> = {}
      q.eq = () => q
      q.maybeSingle = async () => result
      q.single = async () => result
      return q
    }
    const supabase = {
      from: (table: string) => {
        if (table === 'fiscal_periods') {
          const q: Record<string, unknown> = {}
          q.select = () => q
          q.eq = () => q
          q.maybeSingle = async () => ({ data: { id: PERIOD, period_start: '2026-01-01', period_end: '2026-12-31' }, error: null })
          q.single = q.maybeSingle
          return q
        }
        return {
          select: (columns: string) => (selects.push(columns), chain(columns)),
          upsert: (row: unknown) => (upserts.push(row), { select: (columns: string) => (selects.push(columns), chain(columns)) }),
        }
      },
    } as unknown as SupabaseClient
    const { loadInk3Inputs, saveInk3Inputs, Ink3FirstPageNotStoredError } = await import('../inputs')
    expect(await loadInk3Inputs(supabase, COMPANY, PERIOD)).toMatchObject({ allmannyttig: true, firstPage: {} })
    // The rest saves as before.
    expect(await saveInk3Inputs(supabase, COMPANY, PERIOD, 'user-1', body)).toMatchObject({ allmannyttig: true })
    expect(selects.filter((c) => c.includes('first_page'))).toHaveLength(2)
    expect(upserts[1]).not.toHaveProperty('first_page')
    // First-page figures are refused, never dropped: the form keeps them for a retry.
    await expect(saveInk3Inputs(supabase, COMPANY, PERIOD, 'user-1', { ...body, first_page: { '1.3': 1 } })).rejects.toBeInstanceOf(
      Ink3FirstPageNotStoredError,
    )
    expect(upserts).toHaveLength(3)
    expect(upserts[2]).toMatchObject({ first_page: { '1.3': 1 } })
  })

  it('saves without the first page when PostgREST does not know the column yet (PGRST204)', async () => {
    const unknownColumn = { code: 'PGRST204', message: "Could not find the 'first_page' column of 'ink3_underlag_inputs' in the schema cache" }
    const upserts: unknown[] = []
    const supabase = {
      from: () => ({
        upsert: (row: unknown) => {
          upserts.push(row)
          const named = Object.prototype.hasOwnProperty.call(row, 'first_page')
          return {
            select: () => ({
              single: async () =>
                named
                  ? { data: null, error: unknownColumn }
                  : { data: { allmannyttig: true, account_treatments: {}, field_overrides: {} }, error: null },
            }),
          }
        },
      }),
    } as unknown as SupabaseClient
    const { saveInk3Inputs, Ink3FirstPageNotStoredError } = await import('../inputs')
    await expect(saveInk3Inputs(supabase, COMPANY, PERIOD, 'user-1', { ...body, first_page: { '1.3': 1 } })).rejects.toBeInstanceOf(
      Ink3FirstPageNotStoredError,
    )
    // Nothing was written: the one request PostgREST refused.
    expect(upserts).toHaveLength(1)
    // With no first-page figures the rest saves without the column.
    expect(await saveInk3Inputs(supabase, COMPANY, PERIOD, 'user-1', { ...body, first_page: {} })).toMatchObject({ allmannyttig: true })
  })

  it('answers a first page it cannot store yet as a transient error, so the form keeps the figures', async () => {
    const env = setup()
    env.setTable('ink3_underlag_inputs', {
      data: null,
      error: { code: 'PGRST204', message: "Could not find the 'first_page' column of 'ink3_underlag_inputs' in the schema cache" },
    })
    expect(await putInk3UnderlagInputs(ctx(env.supabase), PERIOD, { ...body, first_page: { '1.7': 9_287 } })).toMatchObject({
      ok: false,
      code: 'TRANSIENT_ERROR',
      messageSv: 'Första sidans uppgifter kan inte sparas just nu. Försök igen om en stund.',
    })
  })

  it('caps 1.15 förnybar el at 30 000 kWh in the 2025P4 edition only', async () => {
    const p2025 = setup({ periodEnd: '2026-06-30' })
    expect(await putInk3UnderlagInputs(ctx(p2025.supabase), PERIOD, { ...body, first_page: { '1.15': 30_001 } })).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { issues: [{ code: '1.15', message: 'Ruta 1.15 tar högst 30 000 kilowattimmar.' }] },
    })
    expect(await putInk3UnderlagInputs(ctx(setup({ periodEnd: '2026-06-30' }).supabase), PERIOD, { ...body, first_page: { '1.15': 30_000 } }))
      .toMatchObject({ ok: true })
    // 2026P4: 1.15 is a gåva in kronor.
    expect(await putInk3UnderlagInputs(ctx(setup().supabase), PERIOD, { ...body, first_page: { '1.15': 50_000 } }))
      .toMatchObject({ ok: true })
  })

  it('refuses a form that does not file INK3, an unpinned period and an invalid override', async () => {
    const ab = setup({ entityType: 'aktiebolag' })
    expect(await putInk3UnderlagInputs(ctx(ab.supabase), PERIOD, body)).toMatchObject({
      ok: false,
      code: 'TAX_DECL_INK3_WRONG_LEGAL_FORM',
    })

    const p2 = setup({ periodEnd: '2025-06-30' })
    expect(await putInk3UnderlagInputs(ctx(p2.supabase), PERIOD, body)).toMatchObject({
      ok: false,
      code: 'TAX_DECL_INK3_PERIOD_NOT_SUPPORTED',
      details: {
        beskattningsperiod: '2025P2',
        supported: ['2025P4', '2026P1', '2026P2', '2026P3', '2026P4', '2027P1', '2027P2', '2027P3'],
      },
    })

    const ok = setup()
    const bad = await putInk3UnderlagInputs(ctx(ok.supabase), PERIOD, {
      ...body,
      field_overrides: { '8695': 5, '8688': -1, '8822': 3, '9999': 1, '8040': true, '8041': true },
    })
    expect(bad).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    const codes = (bad as unknown as { details: { issues: Array<{ code: string }> } }).details.issues.map((i) => i.code)
    expect(codes.sort()).toEqual(['8041', '8688', '8695', '8822', '9999'])
  })

  // The 2025P4 edition has no 8037 and takes the 8614 percentage as
  // Numeriskt_G (1-100); from 2026P4 it is Numeriskt_N (0-100).
  it('checks an override against the edition of the period', async () => {
    const p2 = setup({ periodEnd: '2026-06-30' })
    const refused = await putInk3UnderlagInputs(ctx(p2.supabase), PERIOD, {
      ...body,
      field_overrides: { '8037': 4_000, '8614': 0 },
    })
    expect(refused).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    const issues = (refused as unknown as { details: { issues: Array<{ code: string; message: string }> } }).details.issues
    expect(issues).toEqual([
      { code: '8037', message: 'Fältkod 8037 finns inte på INK3 för 2025P4.' },
      { code: '8614', message: 'Fältkod 8614 tar ett heltal 1-100.' },
    ])

    expect(await putInk3UnderlagInputs(ctx(setup({ periodEnd: '2026-06-30' }).supabase), PERIOD, { ...body, field_overrides: { '8614': 25 } }))
      .toMatchObject({ ok: true })
    expect(await putInk3UnderlagInputs(ctx(setup().supabase), PERIOD, { ...body, field_overrides: { '8037': 4_000, '8614': 0 } }))
      .toMatchObject({ ok: true })
  })

  it('saves in the caller\'s name, upserting the one row for the period', async () => {
    const { supabase, findCall } = setup({
      inputs: { allmannyttig: true, account_treatments: { '3010': 'taxable' }, field_overrides: { '8671': 1_000 } },
    })
    const outcome = await putInk3UnderlagInputs(ctx(supabase), PERIOD, body)
    expect(outcome).toMatchObject({
      ok: true,
      data: { allmannyttig: true, accountTreatments: { '3010': 'taxable' }, fieldOverrides: { '8671': 1_000 } },
    })
    expect(findCall('ink3_underlag_inputs', 'upsert')).toEqual([
      {
        company_id: COMPANY,
        fiscal_period_id: PERIOD,
        allmannyttig: true,
        account_treatments: { '3010': 'taxable' },
        field_overrides: { '8671': 1_000 },
        updated_by: 'user-1',
      },
      { onConflict: 'company_id,fiscal_period_id' },
    ])
  })
})
