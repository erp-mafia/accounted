import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { CANDIDATE_LIMIT, proposeSupplierInvoicePayments } from '../supplier-invoice-retro-match'

const COMPANY = 'company-1'
type Row = Record<string, unknown>

// 999-0003 is a valid bankgiro (the shared giro reading checks it).
const supplier = { id: 'supplier-1', name: 'Exempelrör AB', bankgiro: '999-0003', plusgiro: null }
const invoice = (id: string, over: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  status: 'overdue',
  currency: 'SEK',
  total: 4500,
  total_sek: 4500,
  exchange_rate: null,
  remaining_amount: 4500,
  invoice_date: '2026-09-01',
  due_date: '2026-09-30',
  payment_reference: null,
  payee_bankgiro: null,
  payee_plusgiro: null,
  transaction_id: null,
  supplier,
  ...over,
})
const bankRow = (id: string, over: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  date: '2026-10-20',
  amount: -4500,
  currency: 'SEK',
  description: 'Betalning',
  reference: null,
  counterparty_account: null,
  supplier_invoice_id: null,
  potential_supplier_invoice_id: null,
  ...over,
})
/** Open rows of another amount, all newer than the payment. */
const newerRows = (count: number): Row[] =>
  Array.from({ length: count }, (_, i) =>
    bankRow(`newer-${i}`, { date: `2026-12-${String((i % 28) + 1).padStart(2, '0')}`, amount: -100, description: 'Kortköp' }),
  )

const run = async (tables: Record<string, Row[]>, ids: string[]) => {
  const writes: { table: string; method: string; row: unknown }[] = []
  const { supabase } = createRowsMockSupabase({ transactions: [], payment_match_log: [], ...tables }, writes, {
    // The guarded proposal write answers the row it updated.
    answerWrite: (write) => (write.table === 'transactions' ? { data: [{ id: 'updated' }], error: null } : undefined),
  })
  const proposals = await proposeSupplierInvoicePayments(supabase as never, COMPANY, ids, { userId: 'user-1' })
  return { proposals, writes }
}

describe('proposeSupplierInvoicePayments', () => {
  it('proposes a late payment to the supplier’s giro that newer open rows had pushed out of sight', async () => {
    const payment = bankRow('tx-paid', { counterparty_account: '999-0003' })
    const { proposals, writes } = await run(
      { supplier_invoices: [invoice('si-1')], open_bank_rows: [...newerRows(CANDIDATE_LIMIT), payment] },
      ['si-1'],
    )
    expect(proposals).toEqual([{ invoiceId: 'si-1', transactionId: 'tx-paid', confidence: 0.92, matchMethod: 'amount_bankgiro' }])
    // A suggestion, never a link, and the match log names it.
    expect(writes.filter((w) => w.table === 'transactions')).toEqual([
      { table: 'transactions', method: 'update', row: { potential_supplier_invoice_id: 'si-1' } },
    ])
    expect(writes.find((w) => w.table === 'payment_match_log')?.row).toMatchObject({
      transaction_id: 'tx-paid',
      supplier_invoice_id: 'si-1',
      action: 'auto_suggested',
      match_method: 'amount_bankgiro',
    })
  })

  it('proposes nothing for a row that fits two open invoices just as well: which one it paid is the person’s call', async () => {
    const { proposals, writes } = await run(
      {
        supplier_invoices: [invoice('si-1'), invoice('si-2', { invoice_date: '2026-09-05', due_date: '2026-10-05' })],
        open_bank_rows: [bankRow('tx-paid', { date: '2026-09-28' })],
      },
      ['si-1'],
    )
    expect(proposals).toEqual([])
    expect(writes).toEqual([])
  })

  it('leaves an invoice an open row is already proposed for, and never looks at a booked row', async () => {
    const proposedAlready = await run(
      {
        supplier_invoices: [invoice('si-1')],
        open_bank_rows: [bankRow('tx-hinted', { potential_supplier_invoice_id: 'si-1' }), bankRow('tx-other', { counterparty_account: '999-0003' })],
      },
      ['si-1'],
    )
    expect(proposedAlready.proposals).toEqual([])
    // Booked: not an open row, so it is not read at all.
    const booked = await run(
      {
        supplier_invoices: [invoice('si-1')],
        open_bank_rows: [],
        transactions: [{ ...bankRow('tx-booked', { counterparty_account: '999-0003' }), journal_entry_id: 'je-1' }],
      },
      ['si-1'],
    )
    expect(booked.proposals).toEqual([])
    expect(booked.writes).toEqual([])
  })

  it('never proposes an invoice again for the row a person turned it down for, and another row may still take it', async () => {
    const turnedDown = {
      company_id: COMPANY,
      transaction_id: 'tx-no',
      supplier_invoice_id: 'si-1',
      action: 'suggestion_cleared',
      previous_state: { potential_supplier_invoice_id: 'si-1' },
    }
    const tables = { supplier_invoices: [invoice('si-1')], payment_match_log: [turnedDown] }
    const no = bankRow('tx-no', { counterparty_account: '999-0003' })

    const alone = await run({ ...tables, open_bank_rows: [no] }, ['si-1'])
    expect(alone.proposals).toEqual([])
    expect(alone.writes).toEqual([])

    const beside = await run(
      { ...tables, open_bank_rows: [no, bankRow('tx-yes', { date: '2026-10-21', counterparty_account: '999-0003' })] },
      ['si-1'],
    )
    expect(beside.proposals.map((p) => p.transactionId)).toEqual(['tx-yes'])
  })

  it('a recurring invoice: with the later month turned down, the earlier one is proposed instead of a tie', async () => {
    const november = invoice('si-nov', { invoice_date: '2026-11-06', due_date: '2026-11-30' })
    const december = invoice('si-dec', { invoice_date: '2026-11-25', due_date: '2026-12-31' })
    const tables = { supplier_invoices: [november, december], open_bank_rows: [bankRow('tx-nov', { date: '2026-11-27' })] }

    expect((await run(tables, ['si-nov'])).proposals).toEqual([])

    const turnedDown = { company_id: COMPANY, transaction_id: 'tx-nov', supplier_invoice_id: 'si-dec', action: 'suggestion_cleared', previous_state: null }
    expect((await run({ ...tables, payment_match_log: [turnedDown] }, ['si-nov'])).proposals).toMatchObject([
      { invoiceId: 'si-nov', transactionId: 'tx-nov' },
    ])
  })

  it('reads nothing more for an invoice that takes no payment', async () => {
    const { supabase, calls } = createRowsMockSupabase({ supplier_invoices: [invoice('si-1', { status: 'paid', remaining_amount: 0 })] })
    expect(await proposeSupplierInvoicePayments(supabase as never, COMPANY, ['si-1'], { userId: 'user-1' })).toEqual([])
    expect(new Set(calls.map((c) => c.table))).toEqual(new Set(['supplier_invoices']))
  })
})
