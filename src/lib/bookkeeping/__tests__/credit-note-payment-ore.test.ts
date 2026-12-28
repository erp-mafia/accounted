/**
 * A full credit of an invoice whose öresavrundning was booked when it was
 * paid, not when it was issued: kontantmetoden, where 999,75 kr is invoiced
 * as 1 000 kr and the verifikat of the 1 000 kr puts the 0,25 on 3740. The
 * credit takes them back, so the refund is the 1 000 kr the customer paid and
 * the kreditfaktura prints, and 3740 keeps nothing.
 */
import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { roundOre } from '@/lib/money'
import { creditNoteBookedOre, refundLedgerAmount } from '@/lib/invoices/credit-note-refund-plan'
import { buildCreditNoteLines, buildInvoiceCashLines } from '../invoice-lines'
import { creditNoteIssueOre } from '../ledger-carried-sek'
import type { Invoice } from '@/types'

type Line = { account_number: string; debit_amount: number; credit_amount: number }

const INVOICE = {
  id: 'inv-1',
  invoice_number: '101',
  currency: 'SEK',
  exchange_rate: null,
  vat_treatment: 'standard_25',
  subtotal: 799.8,
  vat_amount: 199.95,
  total: 999.75,
  items: [{ id: 'item-1', description: 'Konsult', quantity: 1, unit_price: 799.8, line_total: 799.8, vat_rate: 25, vat_amount: 199.95 }],
} as unknown as Invoice
const CREDIT = {
  ...INVOICE,
  id: 'cr-1',
  credited_invoice_id: 'inv-1',
  subtotal: -799.8,
  vat_amount: -199.95,
  total: -999.75,
  items: [{ ...INVOICE.items![0], quantity: -1, line_total: -799.8, vat_amount: -199.95 }],
} as unknown as Invoice

const paid = (received: number) => buildInvoiceCashLines(INVOICE, 'enskild_firma', 'Kund', '1930', received).lines as Line[]
const net = (lines: readonly Line[], account: string) =>
  roundOre(lines.filter((l) => l.account_number === account).reduce((sum, l) => sum + l.debit_amount - l.credit_amount, 0))

interface Books {
  /** The original as the invoices table holds it. */
  original?: Record<string, unknown>
  /** The lines of the verifikat each payment row names; null: not live. */
  payments?: Array<Line[] | null>
  /** Another invoice is settled by one of the same verifikat. */
  shared?: boolean
  /** What the issue verifikat put on 151x; absent under kontantmetoden. */
  issuedAt?: number
}

function books({ original, payments = [paid(1000)], shared = false, issuedAt }: Books = {}) {
  const facts = { currency: 'SEK', total: 999.75, deduction_total: 0, ...original }
  return createTableMockSupabase({
    'rpc:invoice_issue_receivable_sek': { data: issuedAt === undefined ? [] : [{ invoice_id: 'inv-1', sek: issuedAt, ...facts }] },
    invoices: { data: facts },
    invoice_payments: [
      { data: payments.map((_, i) => ({ journal_entry_id: `je-${i}` })) },
      { data: shared ? [{ id: 'other' }] : [] },
    ],
    'rpc:live_journal_entry': payments.map((lines, i) => ({ data: [{ entry_id: lines ? `je-${i}` : null }] })),
    journal_entries: payments.filter((lines) => lines !== null).map((lines) => ({ data: { status: 'posted', lines } })),
  })
}

const ore = (state?: Books, credit: Invoice = CREDIT) => creditNoteIssueOre(books(state).supabase as never, 'co-1', credit)

describe('creditNoteIssueOre: the öre booked when the invoice was paid', () => {
  it('sold, paid, credited and refunded under kontantmetoden: every account ends at zero', async () => {
    const mirror = await ore()
    expect(mirror).toBe(0.25)
    const credit = buildCreditNoteLines(CREDIT, 'enskild_firma', 'C-1', { oreRounding: { mirror } }) as Line[]
    expect(net(credit, '1510')).toBe(-1000)
    const refund = refundLedgerAmount({ owed: 999.75, settlesCredit: true }, creditNoteBookedOre(CREDIT.total, credit))
    expect(refund).toBe(1000)
    const all = [
      ...paid(1000),
      ...credit,
      { account_number: '1510', debit_amount: refund, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: refund },
    ]
    for (const account of new Set(all.map((l) => l.account_number))) expect([account, net(all, account)]).toEqual([account, 0])
  })

  it('rounded down: 1 000,40 paid with 1 000 is credited at 1 000', async () => {
    const loss: Line[] = [{ account_number: '3740', debit_amount: 0.4, credit_amount: 0 }]
    expect(await ore({ original: { total: 1000.4 }, payments: [loss] }, { ...CREDIT, total: -1000.4, vat_amount: -200.6 } as Invoice)).toBe(-0.4)
  })

  it('counts every payment of the invoice', async () => {
    expect(await ore({ payments: [[{ account_number: '1930', debit_amount: 400, credit_amount: 0 }], paid(1000)] })).toBe(0.25)
  })

  it('an invoice issued at its exact total and paid with the rounded one is the same case', async () => {
    expect(await ore({ issuedAt: 999.75 })).toBe(0.25)
  })

  it('the öre the issue booked come first, and the payment is not read', async () => {
    const mock = books({ issuedAt: 1000 })
    expect(await creditNoteIssueOre(mock.supabase as never, 'co-1', CREDIT)).toBe(0.25)
    expect(mock.calls.map((call) => call.table)).not.toContain('invoice_payments')
  })

  it.each<[string, Books]>([
    ['unpaid', { payments: [] }],
    ['paid at the exact total', { payments: [paid(999.75)] }],
    ['paid with something else than the rounded amount', { payments: [paid(999.5)] }],
    ['a payment verifikat that is not live', { payments: [null] }],
    ['a payment verifikat that settles another invoice too', { shared: true }],
    ['a ROT/RUT invoice', { original: { deduction_total: 300 } }],
    ['a credit of part of the invoice', { original: { total: 1999.75 } }],
  ])('%s: no öre, the exact total is credited', async (_name, state) => {
    expect(await ore(state)).toBe(0)
  })

  it.each(['invoices', 'invoice_payments', 'rpc:live_journal_entry', 'journal_entries'])(
    'refuses to guess when %s cannot be read',
    async (key) => {
      const mock = books()
      mock.setTable(key, { data: null, error: { message: 'statement timeout', code: '57014' } })
      await expect(creditNoteIssueOre(mock.supabase as never, 'co-1', CREDIT)).rejects.toThrow()
    },
  )
})
