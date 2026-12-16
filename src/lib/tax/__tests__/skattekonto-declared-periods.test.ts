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
  readBookedDeclarations,
} from '../skattekonto-declared-periods'

const row = (transaktionstext: string, transaktionsdatum = '2026-11-12') => ({ transaktionstext, transaktionsdatum })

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
      { kind: 'agi', from: '2026-10', to: '2026-10', booked_on: '2026-11-16' },
      { kind: 'vat', from: '2026-07', to: '2026-09', booked_on: '2026-11-12' },
      { kind: 'vat', from: '2026-04', to: '2026-06', booked_on: '2026-08-17' },
    ])
  })

  it('leaves out a row booked before its period was over', () => {
    expect(bookedDeclarations([row('Moms juli 2026 - sept 2026', '2026-09-30')])).toEqual([])
    expect(bookedDeclarations([row('Moms juli 2026 - sept 2026', '2026-10-01')])).toHaveLength(1)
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

describe('readBookedDeclarations', () => {
  it("reads the company's booked rows once", async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'r1', ...row('Moms okt 2026', '2026-11-26') }] })
    await expect(readBookedDeclarations(supabase as never, 'company-1')).resolves.toEqual([
      { kind: 'vat', from: '2026-10', to: '2026-10', booked_on: '2026-11-26' },
    ])
    expect(findCalls('skattekonto_transactions', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['status', 'booked'],
    ])
    expect(findCalls('skattekonto_transactions', 'select')).toHaveLength(1)
  })

  it('throws when the rows cannot be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(readBookedDeclarations(supabase as never, 'company-1')).rejects.toThrow()
  })
})
