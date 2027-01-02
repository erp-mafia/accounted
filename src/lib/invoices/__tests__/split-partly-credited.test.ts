/**
 * One bank row that pays several invoices, some of them credited in part,
 * with öresavrundning. The customer pays the whole kronor of each invoice less
 * its kreditfaktura. The split read the exact öre, came out some öre from the
 * row, and called an invoice part-paid that the booking settled. The expected
 * amounts and rows are worked out by hand. All figures are made up.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { makeInvoice } from '@/tests/helpers'
import { leavesPartUnpaid, planPickedAllocations, type PickedInvoice } from '@/lib/transactions/split-match'
import { openAmountAsked, openAmountOnPaper } from '../amount-due'
import { buildBatchAllocationPreview } from '../batch-allocation-preview'

/** An issued invoice: its total, what is open to the öre, and what its own verifikat left on 1510. */
const sent = (id: string, total: number, remaining_amount: number, carried_sek: number) => ({
  ...makeInvoice({ id, status: 'sent', currency: 'SEK', total, paid_amount: 0, remaining_amount, ore_rounding: true }),
  carried_sek,
})
type Sent = ReturnType<typeof sent>

/** As the picker and the dialog read it. */
const picked = (invoice: Sent): PickedInvoice => ({
  kind: 'customer_invoice',
  id: invoice.id,
  remaining: Number(invoice.remaining_amount),
  asked: openAmountAsked(invoice),
  onPaper: openAmountOnPaper(invoice),
  dueDate: invoice.due_date,
})

const whole = sent('a-whole', 1000, 1000, 1000)
// 2 005,51 sent as 2 006, and 2 005,28 sent as 2 005, each with 373,13 credited.
const up = sent('b-up', 2005.51, 1632.38, 1632.87)
const down = sent('c-down', 2005.28, 1632.15, 1631.87)
const notCredited = sent('d-not-credited', 999.75, 999.75, 1000)

describe('a bank row that pays invoices credited in part', () => {
  it.each([
    { name: 'with a whole invoice', row: 2632.87, invoices: [whole, up], amounts: [1000, 1632.87] },
    { name: 'one rounded up and one down', row: 3264.74, invoices: [up, down], amounts: [1632.87, 1631.87] },
    { name: 'with one that is not credited', row: 2632.87, invoices: [up, notCredited], amounts: [1632.87, 1000] },
    { name: 'alone', row: 1631.87, invoices: [down], amounts: [1631.87] },
  ])('$name: each gets what the customer paid of it, and 1510 is emptied', ({ row, invoices, amounts }) => {
    const plan = planPickedAllocations(row, invoices.map(picked))
    expect(plan).toMatchObject({ outcome: 'exact', difference: 0, pickedTotal: row })
    expect(plan.allocations.map((a) => a.amount)).toEqual(amounts)
    for (const [i, invoice] of invoices.entries()) {
      expect(leavesPartUnpaid(amounts[i]!, { remaining: Number(invoice.remaining_amount) })).toBe(false)
    }

    // The verifikat match_batch_allocate posts: what 1510 has of each invoice, the bank row, and no 3740.
    const { lines, balanced } = buildBatchAllocationPreview({
      transaction: { amount: row, date: '2027-01-01' },
      bankAccount: '1930',
      allocations: plan.allocations,
      invoices: Object.fromEntries(invoices.map((invoice) => [invoice.id, invoice])),
    })
    expect(balanced).toBe(true)
    expect(lines.map((l) => [l.account_number, l.debit, l.credit])).toEqual([
      ...invoices.map((invoice) => ['1510', 0, invoice.carried_sek]),
      ['1930', row, 0],
    ])
  })

  it('paid to the öre, each gets its open amount', () => {
    const plan = planPickedAllocations(3264.53, [up, down].map(picked))
    expect(plan.outcome).toBe('exact')
    expect(plan.allocations.map((a) => a.amount)).toEqual([1632.38, 1632.15])
  })

  it('a row that is short is still a part payment', () => {
    const plan = planPickedAllocations(2000, [up, down].map(picked))
    expect(plan).toMatchObject({ outcome: 'partial', partiallyPaidId: down.id })
    expect(leavesPartUnpaid(plan.allocations[1]!.amount, { remaining: 1632.15 })).toBe(true)
  })
})

describe('the dialogs', () => {
  const read = (file: string) => fs.readFileSync(path.resolve(__dirname, '../../..', file), 'utf8')

  it('ask the tested rules what to fill in and what stays part-paid', () => {
    const dialog = read('components/transactions/MatchAllocationDialog.tsx')
    expect(dialog).toContain('onPaper: openAmountOnPaper(r)')
    expect(dialog).toContain('formatAmountInput(owed(draft.candidate))')
    expect(dialog).toContain('leavesPartUnpaid(parseAmount(')
    expect(read('components/transactions/InvoicePicker.tsx')).toContain('onPaper: openAmountOnPaper(row as OpenInvoice)')
  })

  it.each(['sv', 'en'])('name no account for öre that the invoice may have booked already (%s)', (locale) => {
    const messages = JSON.parse(read(`messages/${locale}.json`)) as Record<string, Record<string, string>>
    expect(messages.tx_invoice_match!.ore_rounding_note).toContain('{amount}')
    expect(messages.tx_invoice_match!.ore_rounding_note).not.toContain('3740')
  })
})
