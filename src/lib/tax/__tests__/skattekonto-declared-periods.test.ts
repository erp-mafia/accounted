/**
 * lib/tax/skattekonto-declared-periods.ts: which declarations Skatteverket
 * has booked on the skattekonto, read from the row texts, and which deadline
 * each one answers.
 */
import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  bookedDeclarationFor,
  bookedDeclarations,
  parseDeclaredPeriod,
  readAgiMonthsOnSkattekonto,
  readBookedDeclarations,
} from '../skattekonto-declared-periods'

const row = (transaktionstext: string, transaktionsdatum = '2026-11-12', belopp_skatteverket: number | string = -1000, status = 'booked') => ({
  transaktionstext,
  transaktionsdatum,
  belopp_skatteverket,
  status,
})

describe('parseDeclaredPeriod', () => {
  it.each([
    ['Moms okt 2026', { kind: 'vat', from: '2026-10', to: '2026-10' }],
    ['Moms juli 2026 - sept 2026', { kind: 'vat', from: '2026-07', to: '2026-09' }],
    ['Moms jan 2026 - dec 2026', { kind: 'vat', from: '2026-01', to: '2026-12' }],
    ['Moms maj 2025 - april 2026', { kind: 'vat', from: '2025-05', to: '2026-04' }],
    ['Arbetsgivaravgift okt 2026', { kind: 'agi', from: '2026-10', to: '2026-10' }],
    ['Avdragen skatt okt 2026', { kind: 'agi', from: '2026-10', to: '2026-10' }],
    ['  moms  OKT 2026 ', { kind: 'vat', from: '2026-10', to: '2026-10' }],
  ])('%s', (text, period) => {
    expect(parseDeclaredPeriod(text)).toEqual(period)
  })

  it('reads every month as the skattekonto writes it', () => {
    const months = ['jan', 'febr', 'mars', 'april', 'maj', 'juni', 'juli', 'aug', 'sept', 'okt', 'nov', 'dec']
    expect(months.map((month) => parseDeclaredPeriod(`Moms ${month} 2026`)?.from)).toEqual(
      months.map((_, index) => `2026-${String(index + 1).padStart(2, '0')}`),
    )
  })

  it.each([
    // The same period without a declaration behind it.
    'Beslut 261103 moms juli 2026 - sept 2026',
    'Beslut 261103 arbetsgivaravgift okt 2026',
    'Beslut 261103 avdragen skatt okt 2026',
    'Beslut 261103 ST moms okt 2026',
    'Skönsbeskattning moms okt 2026',
    'Skattetillägg moms juli 2026 - sept 2026',
    'Förs.avgift moms/arbetsgivardeklaration 202610',
    // The tax withheld from the owner's own income: no month.
    'Avdragen skatt',
    'Avdragen skatt enligt kontrolluppgifter',
    // Unknown forms.
    'Moms',
    'Moms 202610',
    'Moms hösten 2026',
    'Moms okt 2026 rättelse',
    'Moms sept 2026 - juli 2026',
    'Arbetsgivaravgift juli 2026 - sept 2026',
    'Inbetalning bokförd 261112',
    '',
  ])('is no match: %s', (text) => {
    expect(parseDeclaredPeriod(text)).toBeNull()
  })
})

describe('bookedDeclarations', () => {
  it('gives a period with several rows once, on the newest day, the newest period first', () => {
    expect(
      bookedDeclarations([
        row('Arbetsgivaravgift okt 2026', '2026-11-12'),
        row('Avdragen skatt okt 2026', '2026-11-16'),
        row('Moms juli 2026 - sept 2026', '2026-11-12'),
        row('Moms april 2026 - juni 2026', '2026-08-17'),
        row('Slutlig skatt', '2026-11-12'),
      ]),
    ).toEqual([
      { kind: 'agi', from: '2026-10', to: '2026-10', booked_on: '2026-11-16', amount: 2000 },
      { kind: 'vat', from: '2026-07', to: '2026-09', booked_on: '2026-11-12', amount: 1000 },
      { kind: 'vat', from: '2026-04', to: '2026-06', booked_on: '2026-08-17', amount: 1000 },
    ])
  })

  it("reads Skatteverket's rows only: an event at Kronofogden is no declaration", () => {
    expect(
      bookedDeclarations([row('Moms okt 2026', '2026-11-12'), row('Moms okt 2026', '2026-11-20', 0, 'kronofogden')]),
    ).toEqual([{ kind: 'vat', from: '2026-10', to: '2026-10', booked_on: '2026-11-12', amount: 1000 }])
    expect(bookedDeclarations([row('Moms okt 2026', '2026-11-20', 0, 'kronofogden')])).toEqual([])
  })

  it('a row still to be booked is not booked', () => {
    expect(bookedDeclarations([row('Moms okt 2026', '2026-11-26', -500, 'upcoming')])).toEqual([])
  })

  it('leaves out a row booked before its period was over', () => {
    expect(bookedDeclarations([row('Moms juli 2026 - sept 2026', '2026-09-30')])).toEqual([])
    expect(bookedDeclarations([row('Moms juli 2026 - sept 2026', '2026-10-01')])).toHaveLength(1)
  })
})

describe('what Skatteverket has booked for a period', () => {
  const amountOf = (...rows: ReturnType<typeof row>[]) => bookedDeclarations(rows)[0]?.amount

  it('has the sign of ruta 49', () => {
    expect(amountOf(row('Moms juli 2026 - sept 2026', '2026-11-12', -12400))).toBe(12400)
    expect(amountOf(row('Moms juli 2026 - sept 2026', '2026-10-20', '3150.00'))).toBe(-3150)
    expect(amountOf(row('Moms juli 2026 - sept 2026', '2026-11-12', 0))).toBe(0)
  })

  it('counts a beslut on the moms, and keeps the day the declaration was booked', () => {
    const rows = [
      row('Moms juli 2026 - sept 2026', '2026-11-12', -12400),
      row('Beslut 261203 moms juli 2026 - sept 2026', '2026-12-03', 400),
      row('Beslut 261210 moms juli 2026 - sept 2026', '2026-12-10', -50.5),
    ]
    expect(bookedDeclarations(rows)).toEqual([
      { kind: 'vat', from: '2026-07', to: '2026-09', booked_on: '2026-11-12', amount: 12050.5 },
    ])
  })

  it('leaves out fees, and the moms of other periods', () => {
    expect(
      amountOf(
        row('Moms juli 2026 - sept 2026', '2026-11-12', -12400),
        row('Skattetillägg moms juli 2026 - sept 2026', '2026-12-03', -2480),
        row('Beslut 261203 ST moms juli 2026 - sept 2026', '2026-12-03', 2480),
        row('Förs.avgift moms/arbetsgivardeklaration 202609', '2026-12-03', -625),
        row('Beslut 261203 moms april 2026 - juni 2026', '2026-12-03', -900),
      ),
    ).toBe(12400)
  })

  it('is not settled while a row for the period is still to be booked', () => {
    expect(
      amountOf(
        row('Moms juli 2026 - sept 2026', '2026-11-12', -12400),
        row('Beslut 261203 moms juli 2026 - sept 2026', '2027-01-12', -400, 'upcoming'),
      ),
    ).toBeNull()
  })

  it('a beslut without a declaration is no booked declaration', () => {
    expect(bookedDeclarations([row('Beslut 261203 moms juli 2026 - sept 2026', '2026-12-03', -8000)])).toEqual([])
  })
})

describe('bookedDeclarationFor', () => {
  const find = (type: string | null, period: string | null, ...texts: string[]) =>
    bookedDeclarationFor(
      { tax_deadline_type: type, tax_period: period },
      bookedDeclarations(texts.map((text) => row(text, '2027-02-12'))),
    )?.booked_on ?? null

  it.each([
    ['moms_monthly', '2026-10', 'Moms okt 2026'],
    ['moms_quarterly', '2026-Q3', 'Moms juli 2026 - sept 2026'],
    ['moms_quarterly', '2026-Q4', 'Moms okt 2026 - dec 2026'],
    // Registered in the quarter: its first period starts there.
    ['moms_quarterly', '2026-Q1', 'Moms febr 2026 - mars 2026'],
    ['moms_yearly', '2026', 'Moms jan 2026 - dec 2026'],
    ['moms_yearly', '2026', 'Moms april 2026 - dec 2026'],
    ['moms_yearly', '2025/2026', 'Moms maj 2025 - april 2026'],
    ['arbetsgivardeklaration', '2026-10', 'Arbetsgivaravgift okt 2026'],
    ['arbetsgivardeklaration', '2026-10', 'Avdragen skatt okt 2026'],
  ])('%s %s is answered by "%s"', (type, period, text) => {
    expect(find(type, period, text)).toBe('2027-02-12')
  })

  it.each([
    // Another period, another cadence, another tax.
    ['moms_monthly', '2026-09', 'Moms okt 2026'],
    ['moms_monthly', '2026-09', 'Moms juli 2026 - sept 2026'],
    ['moms_quarterly', '2026-Q3', 'Moms sept 2026'],
    ['moms_quarterly', '2026-Q4', 'Moms jan 2026 - dec 2026'],
    ['moms_quarterly', '2026-Q2', 'Moms juli 2026 - sept 2026'],
    ['moms_yearly', '2026', 'Moms okt 2026 - dec 2026'],
    ['moms_yearly', '2026', 'Moms maj 2025 - april 2026'],
    ['moms_yearly', '2025/2026', 'Moms jan 2026 - dec 2026'],
    ['moms_yearly', '2025/2026', 'Moms jan 2026 - mars 2026'],
    ['arbetsgivardeklaration', '2026-10', 'Moms okt 2026'],
    ['moms_monthly', '2026-10', 'Arbetsgivaravgift okt 2026'],
    ['moms_quarterly', '2026-Q3', 'Beslut 261103 moms juli 2026 - sept 2026'],
    // Deadlines that stand for no such declaration.
    ['f_skatt', '2026-10', 'Moms okt 2026'],
    [null, null, 'Moms okt 2026'],
    ['moms_monthly', null, 'Moms okt 2026'],
  ])('%s %s is not answered by "%s"', (type, period, text) => {
    expect(find(type, period, text)).toBeNull()
  })
})

describe('readAgiMonthsOnSkattekonto', () => {
  it('has every month an AGI shows for: booked, still to be booked, or as a beslut', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        row('Arbetsgivaravgift aug 2026'),
        row('Avdragen skatt sept 2026'),
        row('Arbetsgivaravgift nov 2026', '2026-12-14', -1000, 'upcoming'),
        row('Beslut 261215 avdragen skatt dec 2026', '2026-12-15'),
        // None of these is a filed AGI.
        row('Moms okt 2026'),
        row('Beslut 261103 moms juli 2026 - sept 2026'),
        row('Skönsbeskattning arbetsgivaravgift juni 2026'),
        row('Arbetsgivaravgift maj 2026', '2026-06-12', -1000, 'kronofogden'),
      ].map((r, index) => ({ id: `r${index}`, ...r })),
    })
    await expect(readAgiMonthsOnSkattekonto(supabase as never, 'company-1')).resolves.toEqual(
      new Set(['2026-08', '2026-09', '2026-11', '2026-12']),
    )
  })

  it('a beslut on an AGI is still no booked declaration', () => {
    expect(bookedDeclarations([row('Beslut 261215 arbetsgivaravgift nov 2026', '2026-12-15')])).toEqual([])
  })

  it('throws when the rows cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(readAgiMonthsOnSkattekonto(supabase as never, 'company-1')).rejects.toThrow()
  })
})

describe('readBookedDeclarations', () => {
  it("reads the company's rows once", async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'r1', ...row('Moms okt 2026', '2026-11-26', '-700.00') }] })
    await expect(readBookedDeclarations(supabase as never, 'company-1')).resolves.toEqual([
      { kind: 'vat', from: '2026-10', to: '2026-10', booked_on: '2026-11-26', amount: 700 },
    ])
    expect(findCalls('skattekonto_transactions', 'eq')).toEqual([['company_id', 'company-1']])
    expect(findCalls('skattekonto_transactions', 'select')).toHaveLength(1)
  })

  it('throws when the rows cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(readBookedDeclarations(supabase as never, 'company-1')).rejects.toThrow()
  })
})
