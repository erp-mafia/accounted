import { describe, expect, it } from 'vitest'
import { canOfferSplitMatch, isFilledInAmount, leavesPartUnpaid, planPickedAllocations, readingThatFillsRow, type PickedInvoice } from '../split-match'

const base = { isUnbooked: true, hasRotRutPayoutMatch: false, hasExpensePayoutMatch: false }

describe('canOfferSplitMatch', () => {
  it('offers the split on an unbooked row', () => {
    expect(canOfferSplitMatch(base)).toBe(true)
  })

  it('does not take the invoice suggestion as input, so a suggested match never hides it', () => {
    // Regression: one 10 000 kr payment against four 2 500 kr invoices. The
    // matcher suggests one invoice; the split must still be reachable.
    const withSuggestion = { ...base, potential_invoice: { id: 'inv-1' } }
    expect(canOfferSplitMatch(withSuggestion)).toBe(true)
  })

  it('hides the split on a booked row', () => {
    expect(canOfferSplitMatch({ ...base, isUnbooked: false })).toBe(false)
  })

  it('hides the split when the row is a ROT/RUT payout', () => {
    expect(canOfferSplitMatch({ ...base, hasRotRutPayoutMatch: true })).toBe(false)
  })

  it('hides the split when the row repays an utlägg', () => {
    expect(canOfferSplitMatch({ ...base, hasExpensePayoutMatch: true })).toBe(false)
  })
})

const supplier = (id: string, remaining: number, dueDate: string | null = '2026-10-01'): PickedInvoice => ({
  kind: 'supplier_invoice',
  id,
  remaining,
  dueDate,
})

describe('planPickedAllocations', () => {
  it('pays two supplier invoices that add up to the outgoing row (PH 192)', () => {
    // One internet payment for two invoices of the same supplier.
    const plan = planPickedAllocations(-10000, [supplier('si-b', 2500), supplier('si-a', 7500)])
    expect(plan.outcome).toBe('exact')
    expect(plan.pickedTotal).toBe(10000)
    expect(plan.difference).toBe(0)
    expect(plan.allocations).toEqual([
      { kind: 'supplier_invoice', supplier_invoice_id: 'si-a', amount: 7500 },
      { kind: 'supplier_invoice', supplier_invoice_id: 'si-b', amount: 2500 },
    ])
  })

  it('orders by due date, oldest first, and builds customer allocations for an incoming row', () => {
    const plan = planPickedAllocations(3000, [
      { kind: 'customer_invoice', id: 'inv-new', remaining: 1000, dueDate: '2026-10-20' },
      { kind: 'customer_invoice', id: 'inv-old', remaining: 2000, dueDate: '2026-09-20' },
    ])
    expect(plan.outcome).toBe('exact')
    expect(plan.allocations).toEqual([
      { kind: 'customer_invoice', invoice_id: 'inv-old', amount: 2000 },
      { kind: 'customer_invoice', invoice_id: 'inv-new', amount: 1000 },
    ])
  })

  it('puts a sub-krona difference on the last invoice, which the RPC books as öresavrundning', () => {
    const plan = planPickedAllocations(-1500, [supplier('a', 1000.4, '2026-09-01'), supplier('b', 499.8, '2026-09-02')])
    expect(plan.outcome).toBe('ore_rounding')
    expect(plan.difference).toBe(-0.2)
    expect(plan.allocations).toEqual([
      { kind: 'supplier_invoice', supplier_invoice_id: 'a', amount: 1000.4 },
      { kind: 'supplier_invoice', supplier_invoice_id: 'b', amount: 499.6 },
    ])
    expect(plan.allocations.reduce((sum, a) => sum + a.amount, 0)).toBeCloseTo(1500, 5)
  })

  it('lets a whole-krona row overpay the öre too, never by a krona or more', () => {
    const plan = planPickedAllocations(-1000, [supplier('a', 600.25), supplier('b', 399.5, '2026-10-02')])
    expect(plan.outcome).toBe('ore_rounding')
    expect(plan.allocations[1]).toEqual({ kind: 'supplier_invoice', supplier_invoice_id: 'b', amount: 399.75 })
  })

  it('pays the last invoice in part when the invoices owe more than the row', () => {
    const plan = planPickedAllocations(-2500, [supplier('a', 2000, '2026-09-01'), supplier('b', 1000, '2026-09-15')])
    expect(plan.outcome).toBe('partial')
    expect(plan.partiallyPaidId).toBe('b')
    expect(plan.difference).toBe(-500)
    expect(plan.allocations).toEqual([
      { kind: 'supplier_invoice', supplier_invoice_id: 'a', amount: 2000 },
      { kind: 'supplier_invoice', supplier_invoice_id: 'b', amount: 500 },
    ])
  })

  it('says one invoice too many when the last one would get nothing, keeping what each owes', () => {
    const plan = planPickedAllocations(-2000, [supplier('a', 2000, '2026-09-01'), supplier('b', 1000, '2026-09-15')])
    expect(plan.outcome).toBe('over')
    expect(plan.partiallyPaidId).toBeNull()
    expect(plan.allocations.map((a) => a.amount)).toEqual([2000, 1000])
  })

  it('never invents a difference line when the row is a krona or more larger', () => {
    // The 1:1 match would call 2 500 kr a bank fee on 6570; a batch has no
    // such line, so the gap stays visible until more invoices cover it.
    const plan = planPickedAllocations(-10000, [supplier('a', 7500)])
    expect(plan.outcome).toBe('short')
    expect(plan.difference).toBe(2500)
    expect(plan.allocations).toEqual([{ kind: 'supplier_invoice', supplier_invoice_id: 'a', amount: 7500 }])
  })

  it('returns an empty plan for nothing ticked', () => {
    const plan = planPickedAllocations(-100, [])
    expect(plan.allocations).toEqual([])
    expect(plan.pickedTotal).toBe(0)
  })
})

describe('planPickedAllocations: invoices with öresavrundning', () => {
  const customer = (id: string, remaining: number, asked: number, dueDate: string): PickedInvoice => ({
    kind: 'customer_invoice',
    id,
    remaining,
    asked,
    dueDate,
  })
  const picked = [
    customer('a', 1480.72, 1481, '2026-12-01'),
    customer('b', 930.5, 931, '2026-12-02'),
    customer('c', 99.5, 100, '2026-12-03'),
  ]

  it('gives each invoice what it asks for when the row is those amounts together', () => {
    // To the öre they are 1,28 kr short of the row, which read as a missing invoice.
    const plan = planPickedAllocations(2512, picked)
    expect(plan.outcome).toBe('exact')
    expect(plan.allocations.map((a) => a.amount)).toEqual([1481, 931, 100])
  })

  it.each([
    // [row, open amount of each, how many, asked of each, what the last one gets]
    [402, 100.6, 4, 101, 100.2],
    [503, 100.5, 5, 101, 101],
    [301, 100.4, 3, 100, 100.2],
    [201, 100.4, 2, 100, 100.6],
  ])('pays every invoice when the customer rounded the sum of the exact öre: %d kr', (row, open, count, asked, last) => {
    const invoices = Array.from({ length: count }, (_, i) => customer(`i${i}`, open, asked, `2026-12-0${i + 1}`))
    const plan = planPickedAllocations(row, invoices)
    expect(plan.outcome).toBe('ore_rounding')
    expect(plan.allocations.map((a) => a.amount)).toEqual([...Array(count - 1).fill(open), last])
  })

  it('still pays the oldest in full and the last in part when the row is short of both sums', () => {
    const plan = planPickedAllocations(2000, picked.slice(0, 2))
    expect(plan.outcome).toBe('partial')
    expect(plan.allocations.map((a) => a.amount)).toEqual([1480.72, 519.28])
  })

  it('gives each invoice its exact öre when the customer paid those', () => {
    const plan = planPickedAllocations(2510.72, picked)
    expect(plan.outcome).toBe('exact')
    expect(plan.allocations.map((a) => a.amount)).toEqual([1480.72, 930.5, 99.5])
  })
})

describe('isFilledInAmount', () => {
  it('is the open amount or the asked one, so a row prefilled at either is not read as typed', () => {
    // A Bankgirot part prefilled at 531 kr, then a second invoice is picked:
    // both rows still take what their invoices ask for.
    expect(isFilledInAmount(531, { remaining: 530.8, asked: 531 })).toBe(true)
    expect(isFilledInAmount(530.8, { remaining: 530.8, asked: 531 })).toBe(true)
  })

  it('is no other amount, and only the open one where nothing else is asked', () => {
    expect(isFilledInAmount(500, { remaining: 530.8, asked: 531 })).toBe(false)
    expect(isFilledInAmount(530.9, { remaining: 530.8, asked: 531 })).toBe(false)
    expect(isFilledInAmount(531, { remaining: 530.8 })).toBe(false)
  })

  it('is what the papers leave of an invoice credited in part', () => {
    expect(isFilledInAmount(1631.87, { remaining: 1632.15, asked: 1632.15, onPaper: 1631.87 })).toBe(true)
    expect(isFilledInAmount(1632, { remaining: 1632.15, asked: 1632.15, onPaper: 1631.87 })).toBe(false)
  })
})

describe('readingThatFillsRow', () => {
  // 1 000 - 299,93 credited leaves 700,07 by the papers, and 699,82 to the öre.
  const credited = { remaining: 699.82, asked: 699.82, onPaper: 700.07 }
  const roundedDown = { remaining: 800.25, asked: 800.25, onPaper: 800 }
  const sent = { remaining: 1480.72, asked: 1481 }
  const read = (row: number, invoices: Array<typeof credited | typeof sent>) => {
    const reading = readingThatFillsRow(row, invoices)
    return reading && invoices.map(reading)
  }

  it('is what they ask for, or what the papers leave, whichever adds up to the row', () => {
    expect(read(1481, [sent])).toEqual([1481])
    expect(read(2181.07, [sent, credited])).toEqual([1481, 700.07])
    expect(read(-700.07, [credited])).toEqual([700.07])
  })

  it('is nothing when the open amounts fill the row: an amount someone typed then stays', () => {
    expect(read(2180.54, [sent, credited])).toBeNull()
    // The papers leave the same sum here. The open amounts go first.
    expect(read(1500.07, [credited, roundedDown])).toBeNull()
  })

  it('is what they ask for when the papers leave the same sum', () => {
    expect(read(2981.07, [sent, credited, roundedDown])).toEqual([1481, 699.82, 800.25])
  })

  it('is nothing for any other row', () => {
    expect(read(2180, [sent, credited])).toBeNull()
  })
})

describe('leavesPartUnpaid', () => {
  it.each([
    // [amount of the row, open amount, part-paid afterwards]
    [1631.87, 1632.15, false],
    [1632.15, 1632.15, false],
    [1632.87, 1632.15, false],
    [1631.16, 1632.15, false],
    [1631.15, 1632.15, true],
    [500, 1632.15, true],
    // A row left blank is not sent, however little the invoice has open.
    [0, 0.6, true],
  ])('%d kr of %d kr: %s, as match_batch_allocate settles it', (amount, remaining, partPaid) => {
    expect(leavesPartUnpaid(amount, { remaining })).toBe(partPaid)
  })
})
