import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { findRegisteredCredits } from '../registered-credits'

const row = (over: Record<string, unknown>) => ({
  company_id: 'company-1',
  supplier_id: 'supplier-1',
  supplier_invoice_number: null,
  invoice_date: '2026-09-01',
  status: 'registered',
  is_credit_note: false,
  total: 1250,
  currency: 'SEK',
  created_at: '2026-09-20T08:00:00+00:00',
  ...over,
})
/** What Kreditera leaves of an invoice: its kreditfaktura, in magnitudes. */
const kreditfaktura = (over: Record<string, unknown> = {}) =>
  row({ id: 'kreditfaktura', supplier_invoice_number: 'KREDIT-10234', status: 'credited', is_credit_note: true, ...over })
/** One registered on its own, below zero. */
const own = (over: Record<string, unknown> = {}) => row({ id: 'own', supplier_invoice_number: 'K-778', total: -1250, ...over })

const find = (rows: Array<Record<string, unknown>>, credit: { number?: string | null; total?: number | null; currency?: string | null } = {}) =>
  findRegisteredCredits(createRowsMockSupabase({ supplier_invoices: rows }).supabase as never, 'company-1', {
    supplierId: 'supplier-1',
    number: credit.number ?? null,
    total: credit.total ?? null,
    currency: credit.currency ?? null,
  })

describe('findRegisteredCredits', () => {
  it('finds the same number, however it is written, on a kreditfaktura and on one registered on its own', async () => {
    const holders = async (...args: Parameters<typeof find>) => (await find(...args)).sameNumber.map((credit) => credit.id)
    expect(await holders([own()], { number: 'k- 778' })).toEqual(['own'])
    expect(await holders([kreditfaktura()], { number: '#kredit-10234' })).toEqual(['kreditfaktura'])
    expect(await holders([own()], { number: 'K-779' })).toEqual([])
    expect(await holders([own({ supplier_invoice_number: null })], { number: null })).toEqual([])
  })

  it('finds the same amount whatever sign either has, the newest first', async () => {
    const rows = [own({ invoice_date: '2026-08-01' }), kreditfaktura({ invoice_date: '2026-09-10' }), own({ id: 'other', total: -500 })]
    for (const total of [1250, -1250]) {
      expect((await find(rows, { total })).sameAmount.map((credit) => credit.id)).toEqual(['kreditfaktura', 'own'])
    }
    expect((await find(rows)).sameAmount).toEqual([])
    expect((await find(rows, { total: 1250, currency: 'SEK' })).sameAmount).toHaveLength(2)
    expect((await find(rows, { total: 1250, currency: 'EUR' })).sameAmount).toEqual([])
    // A credit note read without a currency is registered in kronor.
    expect((await find([own({ currency: 'EUR' })], { total: 1250 })).sameAmount).toEqual([])
  })

  it('reads every credit of the supplier, not the newest ones', async () => {
    const newer = Array.from({ length: 1000 }, (_, i) => own({ id: `newer-${i}`, supplier_invoice_number: `N-${i}`, total: -100 }))
    const { sameNumber, sameAmount } = await find([...newer, own({ invoice_date: '2024-01-01' })], { number: 'K-778', total: 1250 })
    expect([sameNumber, sameAmount].map((credits) => credits.map((credit) => credit.id))).toEqual([['own'], ['own']])
  })

  it('an invoice is no credit, nor is a credit that was taken back, nor another supplier\'s', async () => {
    const rows = [
      row({ id: 'invoice', supplier_invoice_number: 'K-778' }),
      kreditfaktura({ status: 'reversed', supplier_invoice_number: 'K-778' }),
      // Registered below zero and credited itself: neither row counts.
      own({ status: 'credited' }),
      kreditfaktura({ id: 'credit-of-own', supplier_invoice_number: 'K-778', total: -1250 }),
      own({ supplier_id: 'supplier-2' }),
      own({ company_id: 'company-2' }),
    ]
    expect(await find(rows, { number: 'K-778', total: 1250 })).toEqual({ sameNumber: [], sameAmount: [] })
  })

  it('a failed read is no answer', async () => {
    const db = createTableMockSupabase({ supplier_invoices: { data: null, error: { message: 'statement timeout' } } })
    await expect(
      findRegisteredCredits(db.supabase as never, 'company-1', { supplierId: 'supplier-1', number: 'K-778', total: 1250, currency: 'SEK' }),
    ).rejects.toMatchObject({ message: 'statement timeout' })
  })
})
