/**
 * What a person has turned down per bank row, read from the
 * behandlingshistorik: 'suggestion_cleared' names the verifikat the proposal
 * was of (tests/pg/previous-system-sweep.pg.test.ts runs it under RLS).
 */
import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { readRejectedPairs, readRejectedSupplierInvoices, readVouchersOfRejectedInvoices } from '../rejected-pairs'

const COMPANY = 'company-1'
const cleared = (transactionId: string, entryId: string | null, companyId: string | null = COMPANY) => ({
  company_id: companyId,
  transaction_id: transactionId,
  action: 'suggestion_cleared',
  previous_state: { potential_journal_entry_id: entryId, potential_match_method: 'auto_date_range', potential_match_confidence: 0.85 },
})

describe('readRejectedPairs', () => {
  it('answers every verifikat turned down for each of the rows asked about, and nothing else the log holds', async () => {
    const { supabase } = createRowsMockSupabase({
      payment_match_log: [
        cleared('tx-1', 'je-1'),
        cleared('tx-1', 'je-2'),
        cleared('tx-2', 'je-1'),
        cleared('tx-other', 'je-3'),
        cleared('tx-3', null),
        { company_id: COMPANY, transaction_id: 'tx-3', action: 'suggestion_cleared', previous_state: null },
        // Another event of the row: no answer to a proposal.
        { company_id: COMPANY, transaction_id: 'tx-3', action: 'unmatched', previous_state: { potential_journal_entry_id: 'je-4' } },
      ],
    })

    const rejected = await readRejectedPairs(supabase as never, COMPANY, ['tx-1', 'tx-2', 'tx-3'])

    expect(rejected).toEqual(new Map([
      ['tx-1', new Set(['je-1', 'je-2'])],
      ['tx-2', new Set(['je-1'])],
    ]))
  })

  it('counts no rejection that names another company or none: anyone signed in can write such a row', async () => {
    const { supabase } = createRowsMockSupabase({
      payment_match_log: [cleared('tx-1', 'je-1', null), cleared('tx-1', 'je-2', 'company-2'), cleared('tx-1', 'je-3')],
    })

    expect(await readRejectedPairs(supabase as never, COMPANY, ['tx-1'])).toEqual(new Map([['tx-1', new Set(['je-3'])]]))
  })

  it('asks in slices a gateway takes in one address', async () => {
    const { supabase, findCalls } = createRowsMockSupabase({ payment_match_log: [cleared('tx-204', 'je-1')] })

    const rejected = await readRejectedPairs(supabase as never, COMPANY, Array.from({ length: 205 }, (_, i) => `tx-${i}`))

    expect(findCalls('payment_match_log', 'in').map(([, ids]) => (ids as string[]).length)).toEqual([100, 100, 5])
    expect(rejected.get('tx-204')).toEqual(new Set(['je-1']))
  })

  it('reads every page of a slice: PostgREST cuts an unranged read at 1000 rows without saying so', async () => {
    const turnedDown = Array.from({ length: 1500 }, (_, i) => ({ id: String(i).padStart(4, '0'), ...cleared('tx-1', `je-${i}`) }))
    const { supabase, findCalls } = createRowsMockSupabase({ payment_match_log: turnedDown })

    const rejected = await readRejectedPairs(supabase as never, COMPANY, ['tx-1'])

    expect(findCalls('payment_match_log', 'range')).toEqual([[0, 999], [1000, 1999]])
    expect(rejected.get('tx-1')?.size).toBe(1500)
  })

  it('fails on a failed read: a pair missed here would be proposed again', async () => {
    const { supabase } = createTableMockSupabase({ payment_match_log: { error: { message: 'boom', code: '57014' } } })

    await expect(readRejectedPairs(supabase as never, COMPANY, ['tx-1'])).rejects.toMatchObject({ message: 'boom', code: '57014' })
  })
})

const dismissed = (transactionId: string, invoiceId: string, companyId: string | null = COMPANY) => ({
  company_id: companyId,
  transaction_id: transactionId,
  supplier_invoice_id: invoiceId,
  action: 'suggestion_cleared',
  previous_state: { potential_supplier_invoice_id: invoiceId },
})

describe('readRejectedSupplierInvoices', () => {
  it('answers the supplier invoices turned down, apart from the verifikat turned down for the same row', async () => {
    const tables = {
      payment_match_log: [
        dismissed('tx-1', 'si-1'),
        { ...cleared('tx-1', 'je-1'), supplier_invoice_id: null },
        // Suggested once, never turned down.
        { ...dismissed('tx-1', 'si-2'), action: 'auto_suggested' },
      ],
    }

    expect(await readRejectedSupplierInvoices(createRowsMockSupabase(tables).supabase as never, COMPANY, ['tx-1'])).toEqual(
      new Map([['tx-1', new Set(['si-1'])]]),
    )
    expect(await readRejectedPairs(createRowsMockSupabase(tables).supabase as never, COMPANY, ['tx-1'])).toEqual(
      new Map([['tx-1', new Set(['je-1'])]]),
    )
  })

  it('counts none that names another company or none', async () => {
    const { supabase } = createRowsMockSupabase({
      payment_match_log: [dismissed('tx-1', 'si-1', null), dismissed('tx-1', 'si-2', 'company-2')],
    })

    expect(await readRejectedSupplierInvoices(supabase as never, COMPANY, ['tx-1'])).toEqual(new Map())
  })
})

describe('readVouchersOfRejectedInvoices', () => {
  const payment = (id: string, invoiceId: string, entryId: string | null, companyId = COMPANY) => ({
    id,
    company_id: companyId,
    supplier_invoice_id: invoiceId,
    journal_entry_id: entryId,
  })

  it('answers every verifikat that paid a dismissed invoice, for the row it was dismissed for', async () => {
    const { supabase } = createRowsMockSupabase({
      payment_match_log: [dismissed('tx-1', 'si-1'), dismissed('tx-2', 'si-2'), dismissed('tx-3', 'si-unpaid')],
      supplier_invoice_payments: [
        payment('p-1', 'si-1', 'je-1a'),
        payment('p-2', 'si-1', 'je-1b'),
        payment('p-3', 'si-2', 'je-2'),
        payment('p-4', 'si-other', 'je-other'),
        payment('p-5', 'si-1', 'je-elsewhere', 'company-2'),
      ],
    })

    expect(await readVouchersOfRejectedInvoices(supabase as never, COMPANY, ['tx-1', 'tx-2', 'tx-3'])).toEqual(
      new Map([
        ['tx-1', new Set(['je-1a', 'je-1b'])],
        ['tx-2', new Set(['je-2'])],
      ]),
    )
  })

  describe('an imported verifikat whose year was imported again: the payment row stays on the reversed copy', () => {
    const entry = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      company_id: COMPANY,
      fiscal_period_id: 'fp-2024',
      source_voucher_series: 'B',
      source_voucher_number: 7,
      status: 'posted',
      ...over,
    })
    const read = (entries: Record<string, unknown>[]) =>
      readVouchersOfRejectedInvoices(
        createRowsMockSupabase({
          payment_match_log: [dismissed('tx-1', 'si-1')],
          supplier_invoice_payments: [payment('p-1', 'si-1', 'je-old')],
          journal_entries: entries,
        }).supabase as never,
        COMPANY,
        ['tx-1'],
      )

    it('answers the live copy of the same source voucher too, whatever the new file dates it', async () => {
      expect(
        await read([
          entry('je-old', { status: 'reversed', entry_date: '2024-03-04' }),
          entry('je-second', { status: 'reversed', entry_date: '2024-03-04' }),
          entry('je-live', { entry_date: '2024-03-05' }),
        ]),
      ).toEqual(new Map([['tx-1', new Set(['je-old', 'je-live'])]]))
    })

    it('reads a series written in another case in the new file as the same one', async () => {
      expect(await read([entry('je-old', { status: 'reversed', source_voucher_series: 'b' }), entry('je-live')])).toEqual(
        new Map([['tx-1', new Set(['je-old', 'je-live'])]]),
      )
    })

    it.each([
      ['another year', { fiscal_period_id: 'fp-2025' }],
      ['another series', { source_voucher_series: 'A' }],
      ['another number', { source_voucher_number: 8 }],
      ['another company', { company_id: 'company-2' }],
      ['no source voucher at all', { source_voucher_series: null, source_voucher_number: null }],
    ])('answers no verifikat of %s', async (_other, over) => {
      expect(await read([entry('je-old', { status: 'reversed' }), entry('je-other', over)])).toEqual(
        new Map([['tx-1', new Set(['je-old'])]]),
      )
    })

    it('looks for no copy of a verifikat that still stands, or that no import brought in', async () => {
      expect(await read([entry('je-old'), entry('je-same-ref')])).toEqual(new Map([['tx-1', new Set(['je-old'])]]))
      expect(
        await read([entry('je-old', { status: 'reversed', source_voucher_series: null, source_voucher_number: null }), entry('je-x', { source_voucher_series: null, source_voucher_number: null })]),
      ).toEqual(new Map([['tx-1', new Set(['je-old'])]]))
    })
  })

  it('reads no payments when nothing was dismissed', async () => {
    const { supabase } = createRowsMockSupabase({ payment_match_log: [], supplier_invoice_payments: [] })

    expect(await readVouchersOfRejectedInvoices(supabase as never, COMPANY, ['tx-1'])).toEqual(new Map())
    expect(supabase.from).not.toHaveBeenCalledWith('supplier_invoice_payments')
  })
})
