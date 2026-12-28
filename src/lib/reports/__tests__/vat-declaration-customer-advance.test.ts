import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase } from '@/tests/helpers'
import { calculateVatDeclaration, readDeferredSaleLines } from '../vat-declaration'
import { runVatDeclarationChecks } from '../vat-declaration-checks'

/**
 * An advance from a customer in the momsdeklaration. Its moms is booked when
 * the payment comes in and its price stays on 242x until the delivery, so ruta
 * 05 is read from 242x in the period of the moms, and the delivery adds
 * nothing, as far as an advance with moms covers it. The judge is the form's own rule: ruta 05 is the underlag of the
 * moms in rutorna 10 to 12, in each period and over the periods together.
 */

type Line = { account_number: string; debit_amount: number; credit_amount: number }
type Entry = {
  id: string
  entry_date: string
  lines: Line[]
  status?: string
  source_type?: string
  reverses_id?: string
  correction_of_id?: string
}
type ChartRow = { account_number: string; account_name: string; account_class: number; default_vat_rate: number | null; default_vat_treatment: string | null }

const COMPANY = 'company-1'
const line = (account_number: string, debit_amount: number, credit_amount: number): Line => ({ account_number, debit_amount, credit_amount })
const undo = (lines: Line[]): Line[] => lines.map((l) => line(l.account_number, l.credit_amount, l.debit_amount))

/** The books of the entries, in the order they were posted. `special` is what the SQL names for a period. */
function books(
  entries: Entry[],
  chart: ChartRow[] = [],
  special: Array<{ journal_entry_id: string; reason: string }> = [],
  deferrals: Array<{ journal_entry_id: string; target_account: string; share: number; accrued_share: number }> = [],
  assets: Array<Record<string, unknown>> = [],
  years: Array<{ id: string; period_start: string; period_end: string }> = [],
): SupabaseClient {
  const rows = entries.map((entry, i) => ({
    company_id: COMPANY, status: 'posted', reverses_id: null, correction_of_id: null, source_type: 'manual',
    voucher_series: 'A', voucher_number: i + 1, description: entry.id, ...entry,
  }))
  const { supabase } = createRowsMockSupabase({
    assets: assets.map((asset, i) => ({ id: `asset-${i}`, company_id: COMPANY, ...asset })),
    journal_entries: rows,
    chart_of_accounts: chart.map((account) => ({ company_id: COMPANY, vat_box: null, ...account })),
    invoice_write_offs: [],
    fiscal_periods: years.map((year) => ({ company_id: COMPANY, ...year })),
  })
  const leftOut = new Set(special.filter((row) => row.reason !== 'counted_opening_balance').map((row) => row.journal_entry_id))
  const rpc = async (name: string, args: { p_start: string; p_end: string; p_accounts: string[]; p_all_lines: boolean }) => {
    const inRange = rows.filter((row) => row.entry_date >= args.p_start && row.entry_date <= args.p_end)
    if (name === 'get_entries_with_account_lines') {
      return {
        data: inRange
          .filter((row) => row.lines.some((l) => args.p_accounts.includes(l.account_number)))
          .map((row) => ({ ...row, lines: row.lines.filter((l) => args.p_all_lines || args.p_accounts.includes(l.account_number)) })),
        error: null,
      }
    }
    if (name !== 'get_vat_declaration_totals') return { data: null, error: null }
    const totals = new Map<string, { debit: number; credit: number }>()
    for (const row of inRange) {
      if (leftOut.has(row.id)) continue
      for (const l of readDeferredSaleLines(row.id, row.lines, new Map(deferrals.map((d) => [d.journal_entry_id, [d]])))) {
        if (!args.p_accounts.includes(l.account_number)) continue
        const t = totals.get(l.account_number) ?? { debit: 0, credit: 0 }
        totals.set(l.account_number, { debit: t.debit + l.debit_amount, credit: t.credit + l.credit_amount })
      }
    }
    return {
      data: { totals: [...totals].map(([account_number, t]) => ({ account_number, ...t })), settlement_shaped_entries: [], source_type_counts: {} },
      error: null,
    }
  }
  // PostgREST answers at most 1000 rows of a set, whatever is asked for.
  const paged = (rowsOfSet: unknown[]) => {
    const rowsOf = (from: number, to: number) => ({ data: rowsOfSet.slice(from, Math.min(to + 1, from + 1000)), error: null })
    const answer = {
      order: () => answer,
      range: async (from: number, to: number) => rowsOf(from, to),
      then: (resolve: (value: unknown) => unknown) => resolve(rowsOf(0, 1000)),
    }
    return answer
  }
  const sets: Record<string, unknown[]> = {
    vat_invoice_deferral_shares: deferrals,
    vat_declaration_special_entries: [...special].sort((a, b) => a.journal_entry_id.localeCompare(b.journal_entry_id)),
  }
  return {
    from: (supabase as unknown as SupabaseClient).from,
    rpc: (name: string, args: Parameters<typeof rpc>[1]) => (sets[name] ? paged(sets[name]) : rpc(name, args)),
  } as unknown as SupabaseClient
}

const month = (client: SupabaseClient, period: number) => calculateVatDeclaration(client, COMPANY, 'monthly', 2026, period)
const rutor = async (client: SupabaseClient, period: number) => {
  const { ruta05, ruta10, ruta11 } = (await month(client, period)).rutor
  return { ruta05, ruta10, ruta11 }
}

/** 10 000 kr paid in advance for a sale at 25 %, booked at the payment. */
const ADVANCE = [line('2013', 10000, 0), line('2420', 0, 8000), line('2611', 0, 2000)]
/** The delivery of what the advance paid in full. */
const DELIVERY = [line('2420', 8000, 0), line('3001', 0, 8000)]
const advance: Entry = { id: 'advance', entry_date: '2026-04-29', lines: ADVANCE }
const inJune = (id: string, lines: Line[]): Entry => ({ id, entry_date: '2026-06-10', lines })

/** The findings of a period, with the prices booked by hand as well that the declaration carries for them. */
const findings = async (client: SupabaseClient, period: number) => {
  const { rutor: r, assetSalesBookedTwice, advancesPaidEarlier } = await month(client, period)
  return runVatDeclarationChecks(r, undefined, { assetSalesBookedTwice, advancesPaidEarlier })
}

describe('calculateVatDeclaration with an advance from a customer', () => {
  it('declares the price without moms in ruta 05 in the period of the payment', async () => {
    const declaration = await month(books([advance]), 4)
    expect(declaration.rutor).toMatchObject({ ruta05: 8000, ruta10: 2000, ruta49: 2000 })
    expect(declaration.breakdown.invoices.base25).toBe(8000)
    // Skatteverket refuses moms in ruta 10 with no underlag (FK002).
    expect(runVatDeclarationChecks(declaration.rutor)).toEqual([])
  })

  it('adds it to the other sales of the period', async () => {
    const sale = [line('1930', 1250, 0), line('3001', 0, 1000), line('2611', 0, 250)]
    expect(await rutor(books([advance, { id: 'sale', entry_date: '2026-04-30', lines: sale }]), 4))
      .toEqual({ ruta05: 9000, ruta10: 2250, ruta11: 0 })
  })

  it('declares nothing more when the paid goods are delivered', async () => {
    const client = books([advance, { id: 'delivery', entry_date: '2026-06-10', lines: DELIVERY }])
    expect(await rutor(client, 4)).toEqual({ ruta05: 8000, ruta10: 2000, ruta11: 0 })
    const june = await month(client, 6)
    expect(june.rutor).toMatchObject({ ruta05: 0, ruta10: 0 })
    expect(june.breakdown.invoices.base25).toBe(0)
    expect(runVatDeclarationChecks(june.rutor)).toEqual([])
  })

  it('declares only the rest at the final invoice', async () => {
    // 20 000 kr in all, 8 000 kr of it paid in advance: moms on 12 000 kr.
    const final = [line('1510', 15000, 0), line('2420', 8000, 0), line('3001', 0, 20000), line('2611', 0, 3000)]
    const client = books([advance, { id: 'final', entry_date: '2026-06-10', lines: final }])
    expect(await rutor(client, 6)).toEqual({ ruta05: 12000, ruta10: 3000, ruta11: 0 })
  })

  it('takes the price back with the moms when the advance is refunded', async () => {
    const refund = [line('2420', 8000, 0), line('2611', 2000, 0), line('1930', 0, 10000)]
    const client = books([advance, { id: 'refund', entry_date: '2026-05-04', lines: refund }])
    expect(await rutor(client, 5)).toEqual({ ruta05: -8000, ruta10: -2000, ruta11: 0 })
  })

  it('knows it from an overpayment on a line of its own beside it', async () => {
    const paid: Entry = { ...advance, lines: [line('1930', 10500, 0), line('2420', 0, 8000), line('2611', 0, 2000), line('2420', 0, 500)] }
    const delivered = books([paid, inJune('delivery', DELIVERY)])
    expect((await rutor(delivered, 4)).ruta05).toBe(8000)
    expect((await rutor(delivered, 6)).ruta05).toBe(0)
    const refunded = books([paid, inJune('refund', undo(paid.lines))])
    expect(await rutor(refunded, 6)).toEqual({ ruta05: -8000, ruta10: -2000, ruta11: 0 })
    const balance = { ...paid, source_type: 'opening_balance', lines: [line('1930', 8500, 0), line('2420', 0, 8500)] }
    const carried = books([balance, inJune('refund', undo(paid.lines))], [], [{ journal_entry_id: 'advance', reason: 'carried_opening_balance' }])
    expect(await rutor(carried, 6)).toEqual({ ruta05: -8000, ruta10: -2000, ruta11: 0 })
  })

  it('keeps the price of what is not paid back of a cancelled order, with its moms', async () => {
    const client = books([advance, inJune('cancelled', [
      line('2420', 8000, 0), line('2611', 1750, 0), line('3990', 0, 1000), line('1930', 0, 8750),
    ])])
    expect(await rutor(client, 6)).toEqual({ ruta05: -7000, ruta10: -1750, ruta11: 0 })
    const onTwoLines = books([advance, inJune('cancelled', [
      line('2420', 7000, 0), line('2420', 1000, 0), line('2611', 1750, 0), line('3990', 0, 1000), line('1930', 0, 8750),
    ])])
    expect(await rutor(onTwoLines, 6)).toEqual({ ruta05: -7000, ruta10: -1750, ruta11: 0 })
  })

  it('puts the base in the bucket of its own sats', async () => {
    const at12 = [line('1930', 1120, 0), line('2420', 0, 1000), line('2621', 0, 120)]
    const both = [line('1930', 2370, 0), line('2420', 0, 2000), line('2611', 0, 250), line('2621', 0, 120)]
    expect((await month(books([{ ...advance, lines: at12 }]), 4)).breakdown.invoices).toMatchObject({ ruta05: 1000, base25: 0, base12: 1000 })
    expect((await month(books([{ ...advance, lines: both }]), 4)).breakdown.invoices).toMatchObject({ ruta05: 2000, base25: 1000, base12: 1000 })
  })

  it('absorbs the öre the moms was rounded by', async () => {
    const lines = [line('1930', 999.99, 0), line('2420', 0, 799.99), line('2611', 0, 200)]
    expect(await rutor(books([{ ...advance, lines }]), 4)).toEqual({ ruta05: 799.99, ruta10: 200, ruta11: 0 })
  })

  it('reads the delivery on the company\'s own sales account', async () => {
    const chart = [{ account_number: '3010', account_name: 'Försäljning 25% moms', account_class: 3, default_vat_rate: 0.25, default_vat_treatment: 'standard_25' }]
    const delivery = [line('2420', 8000, 0), line('3010', 0, 8000)]
    const client = books([advance, { id: 'delivery', entry_date: '2026-06-10', lines: delivery }], chart)
    const june = await month(client, 6)
    expect(june.rutor.ruta05).toBe(0)
    expect(june.breakdown.invoices.base25).toBe(0)
  })
})

describe('calculateVatDeclaration keeps what is no taxed advance as it was', () => {
  it('leaves an overpayment and an advance without moms out', async () => {
    const overpaid = [line('1930', 1500, 0), line('1510', 0, 1250), line('2420', 0, 250)]
    const cash = [line('1930', 1750, 0), line('3001', 0, 1000), line('2611', 0, 250), line('2420', 0, 500)]
    expect(await rutor(books([{ ...advance, lines: overpaid }]), 4)).toEqual({ ruta05: 0, ruta10: 0, ruta11: 0 })
    expect(await rutor(books([{ ...advance, lines: cash }]), 4)).toEqual({ ruta05: 1000, ruta10: 250, ruta11: 0 })
  })

  it('leaves a small overpayment beside a large sale out', async () => {
    const lines = [line('1930', 125000.5, 0), line('3001', 0, 100000), line('2611', 0, 25000), line('2420', 0, 0.5)]
    expect((await rutor(books([{ ...advance, lines }]), 4)).ruta05).toBe(100000)
  })

  it('leaves a presentkort sold without moms out, also beside an advance with moms', async () => {
    const lines = [line('1930', 11000, 0), line('2420', 0, 8000), line('2611', 0, 2000), line('2421', 0, 1000)]
    expect(await rutor(books([{ ...advance, lines }]), 4)).toEqual({ ruta05: 8000, ruta10: 2000, ruta11: 0 })
  })

  it('leaves the moms of an uttag or a uthyrning to its own ruta', async () => {
    const rent = [line('1930', 10000, 0), line('2420', 0, 8000), line('2613', 0, 2000)]
    expect(await rutor(books([{ ...advance, lines: rent }]), 4)).toEqual({ ruta05: 0, ruta10: 2000, ruta11: 0 })
  })

  it('reads no opening balance as an advance, nor a rättelse of one', async () => {
    // The SQL names the whole chain, also when the period's rutor count it.
    const client = books([
      { ...advance, id: 'ib', source_type: 'opening_balance', status: 'reversed' },
      { id: 'ib-back', entry_date: '2026-04-29', lines: undo(ADVANCE), source_type: 'storno', reverses_id: 'ib' },
      { id: 'ib-new', entry_date: '2026-04-29', lines: ADVANCE, source_type: 'correction', correction_of_id: 'ib' },
    ], [], ['ib', 'ib-back', 'ib-new'].map((journal_entry_id) => ({ journal_entry_id, reason: 'counted_opening_balance' })))
    expect((await rutor(client, 4)).ruta05).toBe(0)
  })

  it('leaves out what the totals leave out', async () => {
    const client = books([advance], [], [{ journal_entry_id: 'advance', reason: 'kontantmetod_cutoff' }])
    expect(await rutor(client, 4)).toEqual({ ruta05: 0, ruta10: 0, ruta11: 0 })
  })
})

describe('calculateVatDeclaration with a delivery that is not the advance alone', () => {
  // Whatever stands beside it, the advance is in ruta 05 once: at the payment.
  it.each<[string, Line[], number]>([
    ['an overpayment', [line('1930', 15100, 0), line('2420', 8000, 0), line('3001', 0, 20000), line('2611', 0, 3000), line('2420', 0, 100)], 12000],
    ['an invoice fee outside ruta 05', [line('1510', 15062.5, 0), line('2420', 8000, 0), line('3001', 0, 20000), line('3540', 0, 50), line('2611', 0, 3012.5)], 12050],
    ['a presentkort sold the same day', [line('2420', 8000, 0), line('1930', 1000, 0), line('3001', 0, 8000), line('2421', 0, 1000)], 0],
    ['an export paid in advance without moms', [line('2420', 13000, 0), line('3001', 0, 8000), line('3105', 0, 5000)], 0],
    ['a valutakursförlust', [line('2420', 8000, 0), line('7960', 100, 0), line('3001', 0, 8100)], 100],
    ['another sale without moms', [line('2420', 8000, 0), line('1930', 5000, 0), line('3001', 0, 13000)], 5000],
    ['a new advance with moms', [line('2420', 8000, 0), line('1930', 3750, 0), line('3001', 0, 8000), line('2420', 0, 3000), line('2611', 0, 750)], 3000],
  ])('beside %s', async (_, lines, ruta05) => {
    expect((await rutor(books([advance, inJune('delivery', lines)]), 6)).ruta05).toBe(ruta05)
  })

  it('beside a day of sales at 6 % whose moms was rounded per receipt', async () => {
    const client = books([
      { ...advance, lines: [line('1930', 1060, 0), line('2420', 0, 1000), line('2631', 0, 60)] },
      inJune('day', [line('1930', 10600.1, 0), line('2420', 1000, 0), line('3003', 0, 11000), line('2631', 0, 600.1)]),
    ])
    expect((await rutor(client, 4)).ruta05).toBe(1000)
    expect((await rutor(client, 6)).ruta05).toBe(10000)
  })

  it('when the advance was moved to another 242x account in between', async () => {
    const client = books([
      advance,
      { id: 'move', entry_date: '2026-05-02', lines: [line('2420', 8000, 0), line('2429', 0, 8000)] },
      inJune('delivery', [line('2429', 8000, 0), line('3001', 0, 8000)]),
    ])
    expect((await rutor(client, 5)).ruta05).toBe(0)
    expect((await rutor(client, 6)).ruta05).toBe(0)
    expect(await findings(client, 6)).toEqual([])
  })

  it('declares rent with moms on 2611 once, in ruta 08 when it is earned', async () => {
    const june = (await month(books([advance, inJune('rent', [line('2420', 8000, 0), line('3913', 0, 8000)])]), 6)).rutor
    expect([june.ruta05, june.ruta08]).toEqual([-8000, 8000])
  })
})

describe('a sale booked against 242x that no advance with moms covers', () => {
  const alone = [expect.objectContaining({ code: 'TAXABLE_SALES_WITHOUT_OUTPUT' })]

  it.each<[string, Entry]>([
    ['the advance never had its moms', { ...advance, lines: [line('1930', 8000, 0), line('2420', 0, 8000)] }],
    ['an earlier delivery used the advance', { ...inJune('first', DELIVERY), entry_date: '2026-05-10' }],
  ])('stays in ruta 05 and is warned about as before when %s', async (_, before) => {
    const client = books([...(before.id === 'first' ? [advance] : []), before, inJune('delivery', DELIVERY)])
    expect((await rutor(client, 6)).ruta05).toBe(8000)
    expect(await findings(client, 6)).toEqual(alone)
  })

  it('stays in ruta 05 when the advance came with an ingående balans, whose moms the books do not show', async () => {
    const client = books(
      [{ ...advance, source_type: 'opening_balance' }, inJune('delivery', DELIVERY)], [],
      [{ journal_entry_id: 'advance', reason: 'carried_opening_balance' }],
    )
    expect((await rutor(client, 6)).ruta05).toBe(8000)
    expect(await findings(client, 6)).toEqual(alone)
  })

  it('leaves ruta 05 only as far as the advance had moms', async () => {
    const client = books([
      advance,
      { id: 'more', entry_date: '2026-05-04', lines: [line('1930', 4000, 0), line('2420', 0, 4000)] },
      inJune('delivery', [line('2420', 12000, 0), line('3001', 0, 12000)]),
    ])
    expect((await rutor(client, 6)).ruta05).toBe(4000)
  })
})

describe('an advance that leaves 242x another way than by a delivery without moms', () => {
  const steps: Array<[string, Entry[], number[]]> = [
    // Each: the verifikat after the advance of 8 000 kr in April, and ruta 05 for April, May and June.
    ['the delivery is booked with moms of its own', [inJune('gross', [line('2420', 8000, 0), line('1510', 2000, 0), line('3001', 0, 8000), line('2611', 0, 2000)])], [8000, 0, 8000]],
    ['it is moved to a förutbetald intäkt and recognised from there', [
      { id: 'move', entry_date: '2026-05-02', lines: [line('2420', 8000, 0), line('2970', 0, 8000)] },
      inJune('income', [line('2970', 8000, 0), line('3001', 0, 8000)]),
    ], [8000, -8000, 8000]],
    ['it is set off against a customer invoice already in ruta 05', [
      { id: 'invoice', entry_date: '2026-05-02', lines: [line('1510', 23000, 0), line('3001', 0, 20000), line('2611', 0, 3000)] },
      inJune('set-off', [line('2420', 8000, 0), line('1510', 0, 8000)]),
    ], [8000, 20000, -8000]],
    ['the customer never comes and it is kept', [inJune('kept', [line('2420', 8000, 0), line('3990', 0, 8000)])], [8000, 0, 0]],
    ['part of it is delivered, the rest moved to a förutbetald intäkt', [inJune('part', [line('2420', 8000, 0), line('3001', 0, 5000), line('2970', 0, 3000)])], [8000, 0, -3000]],
    ['its öre are rounded off on 3740 when it is set off', [inJune('set-off', [line('2420', 8000, 0), line('1510', 0, 7999.6), line('3740', 0, 0.4)])], [8000, 0, -7999.6]],
  ]
  it.each(steps)('when %s', async (_, after, expected) => {
    const client = books([advance, ...after])
    expect([(await rutor(client, 4)).ruta05, (await rutor(client, 5)).ruta05, (await rutor(client, 6)).ruta05]).toEqual(expected)
  })

  it('reads an advance booked gross, whose sale has its moms in a verifikat of its own, once', async () => {
    const client = books([
      { ...advance, lines: [line('1930', 10000, 0), line('2420', 0, 10000)] },
      inJune('delivery', [line('2420', 10000, 0), line('3001', 0, 10000)]),
      { id: 'moms', entry_date: '2026-06-30', lines: [line('3001', 2000, 0), line('2611', 0, 2000)] },
    ])
    expect(await rutor(client, 6)).toEqual({ ruta05: 8000, ruta10: 2000, ruta11: 0 })
  })

  it('takes the base back with moms put back on 2420 in hela kronor', async () => {
    const client = books([
      { ...advance, lines: [line('1930', 9998, 0), line('2420', 0, 7998.4), line('2611', 0, 1999.6)] },
      { id: 'back', entry_date: '2026-05-05', lines: [line('2611', 2000, 0), line('2420', 0, 1999.6), line('3740', 0, 0.4)] },
    ])
    expect([(await rutor(client, 4)).ruta05, (await rutor(client, 5)).ruta05]).toEqual([7998.4, -7998.4])
  })

  it('reads moms parked on 2420 and moved out again once', async () => {
    const client = books([
      advance,
      { id: 'park', entry_date: '2026-05-02', lines: [line('2611', 2000, 0), line('2420', 0, 2000)] },
      inJune('back', [line('2420', 2000, 0), line('2611', 0, 2000)]),
    ])
    expect([await rutor(client, 5), await rutor(client, 6)]).toEqual([
      { ruta05: -8000, ruta10: -2000, ruta11: 0 }, { ruta05: 8000, ruta10: 2000, ruta11: 0 },
    ])
  })

  it('leaves rent paid in advance on 2613 to ruta 08', async () => {
    const client = books([
      { ...advance, lines: [line('1930', 10000, 0), line('2420', 0, 8000), line('2613', 0, 2000)] },
      inJune('rent', [line('2420', 8000, 0), line('3913', 0, 8000)]),
    ])
    const june = (await month(client, 6)).rutor
    expect([june.ruta05, june.ruta08]).toEqual([0, 8000])
  })

  it('leaves the rest of an invoice whose sale is periodiserad', async () => {
    // 20 000 kr, 12 000 kr of it over a year on 2990, less the advance of 8 000 kr.
    const client = books([
      advance,
      inJune('invoice', [line('1510', 15000, 0), line('2420', 8000, 0), line('3001', 0, 8000), line('2990', 0, 12000), line('2611', 0, 3000)]),
    ], [], [], [{ journal_entry_id: 'invoice', target_account: '3001', share: 1, accrued_share: 0 }])
    expect(await rutor(client, 6)).toEqual({ ruta05: 12000, ruta10: 3000, ruta11: 0 })
  })

  it('uses the advance paid the same day before what an earlier one without moms left', async () => {
    const client = books([
      { ...advance, id: 'without', lines: [line('1930', 5000, 0), line('2420', 0, 5000)] },
      inJune('delivery', DELIVERY),
      inJune('paid', ADVANCE),
      { id: 'rest', entry_date: '2026-07-20', lines: [line('2420', 5000, 0), line('3001', 0, 5000)] },
    ])
    expect(await rutor(client, 6)).toEqual({ ruta05: 8000, ruta10: 2000, ruta11: 0 })
    expect((await rutor(client, 7)).ruta05).toBe(5000)
  })

  it('counts a presentkort redeemed with its moms as the sale it is, beside a taxed advance', async () => {
    const client = books([
      advance,
      { id: 'card', entry_date: '2026-04-30', lines: [line('1930', 1000, 0), line('2421', 0, 1000)] },
      inJune('redeemed', [line('2421', 1000, 0), line('3001', 0, 800), line('2611', 0, 200)]),
      { id: 'delivery', entry_date: '2026-06-12', lines: DELIVERY },
    ])
    expect((await rutor(client, 4)).ruta05).toBe(8000)
    expect((await rutor(client, 6)).ruta05).toBe(800)
  })
})

describe('an advance on an account that holds money without moms as well', () => {
  const inMay = (id: string, lines: Line[], more: Partial<Entry> = {}): Entry => ({ id, entry_date: '2026-05-10', lines, ...more })
  const opening = (amount: number, entry_date = '2026-01-01', id = 'ib'): Entry =>
    ({ id, entry_date, lines: [line('1930', amount, 0), line('2420', 0, amount)], source_type: 'opening_balance' })
  const carried = (...ids: string[]) => ids.map((journal_entry_id) => ({ journal_entry_id, reason: 'carried_opening_balance' }))
  const over = async (client: SupabaseClient, periods: number[]) => {
    const read: number[] = []
    for (const period of periods) read.push((await rutor(client, period)).ruta05)
    return read
  }

  it('keeps it apart from an old credit the ingående balans carried, which is paid back', async () => {
    const client = books(
      [opening(5000), advance, inMay('back', [line('2420', 5000, 0), line('1930', 0, 5000)]), inJune('delivery', DELIVERY)], [], carried('ib'),
    )
    expect(await over(client, [1, 4, 5, 6])).toEqual([0, 8000, 0, 0])
  })

  it('reads it when an advance from the ingående balans was delivered before it', async () => {
    const client = books(
      [opening(8000), { id: 'old', entry_date: '2026-02-10', lines: DELIVERY }, advance, inJune('delivery', DELIVERY)], [], carried('ib'),
    )
    expect(await over(client, [2, 4, 6])).toEqual([8000, 8000, 0])
  })

  it('counts the balance of the ingående balans once: a corrected one as it ended up, a later year\'s not at all', async () => {
    const wrong = opening(3000)
    const client = books([
      { ...wrong, status: 'reversed' },
      { id: 'ib-back', entry_date: '2026-01-01', lines: undo(wrong.lines), source_type: 'storno', reverses_id: 'ib' },
      { ...opening(5000, '2026-01-01', 'ib-new'), source_type: 'correction', correction_of_id: 'ib-back' },
      advance,
      opening(13000, '2026-05-01', 'ib-next'),
      inMay('back', [line('2420', 5000, 0), line('1930', 0, 5000)]),
      inJune('set-off', DELIVERY.map((l) => (l.account_number === '3001' ? { ...l, account_number: '1510' } : l))),
    ], [], carried('ib', 'ib-back', 'ib-new', 'ib-next'))
    expect(await over(client, [4, 5, 6])).toEqual([8000, 0, -8000])
  })

  it('counts an ingående balans that a rättelse moved to 2420 from another account', async () => {
    const onDeferred = [line('1930', 8000, 0), line('2970', 0, 8000)]
    const client = books([
      { id: 'ib', entry_date: '2026-01-01', lines: onDeferred, source_type: 'opening_balance', status: 'reversed' },
      { id: 'ib-back', entry_date: '2026-01-01', lines: undo(onDeferred), source_type: 'storno', reverses_id: 'ib' },
      { ...opening(8000, '2026-01-01', 'ib-new'), source_type: 'correction', correction_of_id: 'ib' },
      { ...advance, lines: [line('1930', 11250, 0), line('2420', 0, 9000), line('2611', 0, 2250)] },
      inMay('back', [line('2420', 8000, 0), line('1930', 0, 8000)]),
      inJune('delivery', [line('2420', 9000, 0), line('3001', 0, 9000)]),
    ], [], carried('ib', 'ib-back', 'ib-new'))
    expect(await over(client, [4, 5, 6])).toEqual([9000, 0, 0])
  })

  it('reads every ingående balans the SQL names, also past the 1000 rows of one answer', async () => {
    const others = Array.from({ length: 1000 }, (_, i) => `a${String(i).padStart(4, '0')}`)
    const withMoms: Entry = { id: 'ib', entry_date: '2026-01-01', lines: ADVANCE, source_type: 'opening_balance' }
    expect(await over(books([withMoms], [], carried(...others, 'ib')), [1])).toEqual([0])
  })

  it('leaves an advance the ingående balans carried in ruta 05 at its delivery, and one paid since where it is', async () => {
    const client = books([opening(5000), advance, inMay('old', [line('2420', 5000, 0), line('3001', 0, 5000)]), inJune('delivery', DELIVERY)], [], carried('ib'))
    expect(await over(client, [4, 5, 6])).toEqual([8000, 5000, 0])
  })

  it('takes the price back with the moms when an advance the ingående balans carried is refunded', async () => {
    const refund = (amount: number) => [line('2420', amount, 0), line('2611', amount / 4, 0), line('1930', 0, amount * 1.25)]
    expect(await rutor(books([opening(8000), inMay('refund', refund(8000))], [], carried('ib')), 5)).toEqual({ ruta05: -8000, ruta10: -2000, ruta11: 0 })
    const beside = books([opening(5000), advance, inMay('refund', refund(5000)), inJune('delivery', DELIVERY)], [], carried('ib'))
    expect(await over(beside, [4, 5, 6])).toEqual([8000, -5000, 0])
    // One of several it carried is paid back, and one it can not hold is not taken from it.
    expect(await over(books([opening(20000), inMay('refund', refund(8000))], [], carried('ib')), [5])).toEqual([-8000])
    expect(await over(books([opening(5000), { id: 'gross', entry_date: '2026-04-10', lines: [line('1930', 10000, 0), line('2420', 0, 10000)] }, inMay('refund', refund(8000))], [], carried('ib')), [5])).toEqual([0])
    // No books show what was paid: the moms has no price to take back, and the checks say so.
    expect(await over(books([inMay('refund', refund(8000))]), [5])).toEqual([0])
  })

  it('counts deliveries booked before their payments once, however the payments are split', async () => {
    const sold = (id: string, amount: number) => ({ id, entry_date: '2026-05-02', lines: [line('2420', amount, 0), line('3001', 0, amount)] })
    const paid = (id: string, amount: number) => inMay(id, [line('1930', amount * 1.25, 0), line('2420', 0, amount), line('2611', 0, amount / 4)])
    expect(await rutor(books([sold('s1', 8000), sold('s2', 5000), paid('p1', 8000), paid('p2', 5000)]), 5)).toEqual({ ruta05: 13000, ruta10: 3250, ruta11: 0 })
    expect(await rutor(books([sold('s1', 8000), paid('p1', 5000), paid('p2', 3000)]), 5)).toEqual({ ruta05: 8000, ruta10: 2000, ruta11: 0 })
  })

  it('takes nothing for the ingående balans once it is used', async () => {
    const used = { id: 'old', entry_date: '2026-02-10', lines: [line('2420', 5000, 0), line('3001', 0, 5000)] }
    const overpaid = { id: 'over', entry_date: '2026-03-10', lines: [line('1930', 6000, 0), line('2420', 0, 6000)] }
    const part = inMay('part', [line('2420', 5000, 0), line('3001', 0, 5000)])
    expect(await over(books([opening(5000), used, overpaid, advance, part], [], carried('ib')), [2, 4, 5])).toEqual([5000, 8000, 0])
    // Its final invoice uses it, not the advance paid the same month, which is then paid back.
    const at = (id: string, day: string, lines: Line[]): Entry => ({ id, entry_date: `2026-04-${day}`, lines })
    const paid = [line('1930', 6250, 0), line('2420', 0, 5000), line('2611', 0, 1250)]
    const final = [line('1510', 2500, 0), line('2420', 8000, 0), line('3001', 0, 10000), line('2611', 0, 500)]
    const client = books([opening(8000), at('paid', '05', paid), at('final', '10', final), at('back', '20', undo(paid))], [], carried('ib'))
    expect(await rutor(client, 4)).toEqual({ ruta05: 10000, ruta10: 500, ruta11: 0 })
  })

  it('gives the ingående balans back with the storno of what used it', async () => {
    const refund = [line('2420', 5000, 0), line('2611', 1250, 0), line('1930', 0, 6250)]
    const client = books([
      opening(5000), advance, inMay('refund', refund), inMay('refund-back', undo(refund), { source_type: 'storno', reverses_id: 'refund' }),
      { ...inJune('again', refund), entry_date: '2026-06-02' }, inJune('delivery', DELIVERY),
    ], [], carried('ib'))
    expect(await over(client, [4, 5, 6])).toEqual([8000, 0, -5000])
  })

  it('knows money without moms by where it went, also when it is as much as the advance', async () => {
    const deposit = (id: string, amount: number): Entry => ({ id, entry_date: '2026-03-10', lines: [line('1930', amount, 0), line('2420', 0, amount)] })
    const reverseCharged = inMay('building', [line('2420', 8000, 0), line('3231', 0, 8000)])
    expect(await over(books([deposit('d1', 8000), deposit('d2', 8000), advance, reverseCharged, inJune('delivery', DELIVERY)]), [4, 5, 6])).toEqual([8000, 0, 0])
    const paidOut = inMay('out', [line('2420', 8000, 0), line('1930', 0, 8000)])
    expect(await over(books([deposit('d1', 9000), advance, paidOut, inJune('delivery', DELIVERY)]), [4, 5, 6])).toEqual([8000, 0, 0])
  })

  it('leaves the moms of a cost billed on to that cost, not to an overpayment beside it', async () => {
    const billed = [line('1930', 1750, 0), line('5810', 0, 1000), line('2611', 0, 250), line('2420', 0, 500)]
    const client = books([{ ...advance, lines: billed }, inMay('back', [line('2420', 500, 0), line('1930', 0, 500)])])
    expect(await over(client, [4, 5])).toEqual([0, 0])
  })

  it('leaves out an ingående balans that carries an advance these books hold already', async () => {
    const client = books(
      [advance, opening(8000, '2026-05-01'), inJune('set-off', [line('2420', 8000, 0), line('1510', 0, 8000)])], [], carried('ib'),
    )
    expect(await over(client, [4, 6])).toEqual([8000, -8000])
  })

  it('takes the advance, not the overpayment beside it, when it is set off against its invoice', async () => {
    const client = books([
      { id: 'overpaid', entry_date: '2026-03-10', lines: [line('1930', 5000, 0), line('2420', 0, 5000)] },
      advance,
      inMay('invoice', [line('1510', 23000, 0), line('3001', 0, 20000), line('2611', 0, 3000)]),
      inMay('set-off', [line('2420', 8000, 0), line('1510', 0, 8000)]),
      inJune('back', [line('2420', 5000, 0), line('1930', 0, 5000)]),
    ])
    expect(await over(client, [3, 4, 5, 6])).toEqual([0, 8000, 12000, 0])
  })

  it.each<[string, number, Entry[], number[]]>([
    // Each: money without moms paid in March, the verifikat after the advance of 8 000 kr in April, and ruta 05 for May and June.
    ['as large as the advance or larger', 9000, [
      inMay('invoice', [line('1510', 23000, 0), line('3001', 0, 20000), line('2611', 0, 3000)]),
      inMay('set-off', [line('2420', 8000, 0), line('1510', 0, 8000)]),
      inJune('back', [line('2420', 9000, 0), line('1930', 0, 9000)]),
    ], [12000, 0]],
    ['paid back rounded to hela kronor', 4999.6, [
      inMay('back', [line('2420', 5000, 0), line('1930', 0, 5000)]),
      inJune('delivery', DELIVERY),
    ], [-0.4, 0.4]],
    ['of the same amount, which is paid back', 8000, [
      inMay('back', [line('2420', 8000, 0), line('1930', 0, 8000)]),
      inJune('delivery', DELIVERY),
    ], [0, 0]],
    ['redeemed with its moms by the same amount as the advance', 9000, [
      inMay('redeemed', [line('2420', 8000, 0), line('3001', 0, 6400), line('2611', 0, 1600)]),
      inJune('delivery', [line('2420', 8000, 0), line('3001', 0, 8000)]),
    ], [6400, 0]],
  ])('keeps it apart from money without moms %s', async (_, amount, after, expected) => {
    const client = books([
      { id: 'overpaid', entry_date: '2026-03-10', lines: [line('1930', amount, 0), line('2420', 0, amount)] }, advance, ...after,
    ])
    expect(await over(client, [3, 4, 5, 6])).toEqual([0, 8000, ...expected])
  })

  it('takes only what the moms of a verifikat shows when it uses money of both kinds', async () => {
    const client = books([
      { id: 'overpaid', entry_date: '2026-03-10', lines: [line('1930', 1900, 0), line('2420', 0, 1900)] },
      advance,
      inMay('both', [line('2420', 1900, 0), line('2420', 4000, 0), line('1510', 475, 0), line('3001', 0, 5900), line('2611', 0, 475)]),
      inJune('refund', [line('2420', 4000, 0), line('2611', 1000, 0), line('1930', 0, 5000)]),
    ])
    expect(await over(client, [4, 5, 6])).toEqual([8000, 1900, -4000])
  })

  it.each<[string, Partial<Entry>]>([['its storno', { source_type: 'storno', reverses_id: 'wrong' }], ['a verifikat without a link to it', {}]])(
    'keeps an advance without moms so when a mistaken delivery is taken back by %s', async (_, more) => {
      const client = books([
        { ...advance, lines: [line('1930', 8000, 0), line('2420', 0, 8000)] },
        inMay('wrong', DELIVERY),
        { ...inJune('back', undo(DELIVERY)), ...more },
        { id: 'export', entry_date: '2026-06-20', lines: [line('2420', 8000, 0), line('3105', 0, 8000)] },
      ])
      expect(await over(client, [4, 5, 6])).toEqual([0, 8000, -8000])
    },
  )

  it('knows which account the moms belongs to when two are credited', async () => {
    const client = books([
      { ...advance, lines: [line('1930', 11000, 0), line('2420', 0, 1000), line('2421', 0, 8000), line('2611', 0, 2000)] },
      inMay('back', [line('2420', 1000, 0), line('1930', 0, 1000)]),
      inJune('delivery', [line('2421', 8000, 0), line('3001', 0, 8000)]),
    ])
    expect(await over(client, [4, 5, 6])).toEqual([8000, 0, 0])
  })

  it('takes and adds no more than the verifikat has on 242x', async () => {
    const part = [line('2420', 3000, 0), line('1930', 5000, 0), line('3001', 0, 8000)]
    expect(await over(books([advance, inJune('part', part)]), [4, 6])).toEqual([8000, 5000])
    // Moms on 8 000 kr beside 1 000 kr on 2420: its sale is elsewhere, and nothing says the 1 000 kr is part of it.
    const client = books([
      { id: 'without', entry_date: '2026-03-10', lines: [line('1930', 5000, 0), line('2420', 0, 5000)] },
      { ...advance, lines: [line('1930', 10000, 0), line('1510', 0, 7000), line('2420', 0, 1000), line('2611', 0, 2000)] },
    ])
    expect(await over(client, [4])).toEqual([0])
  })
})

describe('books with no advance booked with moms read as their accounts do', () => {
  const april = (id: string, lines: Line[], day = '10'): Entry => ({ id, entry_date: `2026-04-${day}`, lines })
  const may = (id: string, lines: Line[], day = '10'): Entry => ({ id, entry_date: `2026-05-${day}`, lines })
  const over = async (client: SupabaseClient) => [(await rutor(client, 4)).ruta05, (await rutor(client, 5)).ruta05]
  const presentkort: Entry = { id: 'presentkort', entry_date: '2026-03-01', lines: [line('1930', 50000, 0), line('2421', 0, 50000)] }
  const redeemed = (price: number) => [line('2421', price, 0), line('3001', 0, price)]
  const itsMoms = (moms: number) => [line('2421', moms, 0), line('2611', 0, moms)]

  it('when money first booked as income is moved to 242x', async () => {
    const moved = (id: string, account: string, amount: number) => [
      april(id, [line('1930', amount, 0), line('3001', 0, amount)]),
      april(`${id}-moved`, [line('3001', amount, 0), line(account, 0, amount)], '20'),
    ]
    expect(await over(books([
      ...moved('kort', '2421', 5000), may('redeemed', [line('2421', 5000, 0), line('3001', 0, 4000), line('2611', 0, 1000)]),
    ]))).toEqual([0, 4000])
    expect(await over(books([
      ...moved('payment', '2420', 10000), may('back', [line('2420', 10000, 0), line('1930', 0, 10000)]),
    ]))).toEqual([0, 0])
  })

  it('when a presentkort is redeemed in one verifikat and its moms booked in another, whichever comes first', async () => {
    expect(await over(books([
      presentkort, april('sold', redeemed(8000)), april('moms', itsMoms(2000), '30'), may('sold-may', redeemed(6000)), may('moms-may', itsMoms(1500), '31'),
    ]))).toEqual([8000, 6000])
    expect(await over(books([presentkort, april('moms', itsMoms(2000)), april('sold', redeemed(8000), '30')]))).toEqual([8000, 0])
    // The moms of April's sale is booked in May, and one redemption is taken back.
    expect(await over(books([
      presentkort, april('sold', redeemed(8000)), april('wrong', redeemed(3000)), { ...april('back', undo(redeemed(3000))), reverses_id: 'wrong' }, may('moms', itsMoms(2000)),
    ]))).toEqual([8000, 0])
    // The presentkort were sold the year before.
    expect(await over(books(
      [{ ...presentkort, source_type: 'opening_balance' }, april('sold', redeemed(8000)), april('moms', itsMoms(2000), '30')],
      [], [{ journal_entry_id: 'presentkort', reason: 'carried_opening_balance' }],
    ))).toEqual([8000, 0])
  })

  it('when the moms of a sold presentkort is moved back and booked again without a link, or after its balance changed account', async () => {
    expect(await over(books([
      presentkort, april('sold', redeemed(8000)), april('moms', itsMoms(2000), '20'), april('back', undo(itsMoms(2000)), '21'), april('again', itsMoms(2000), '22'),
    ]))).toEqual([8000, 0])
    const card = (id: string, account: string): Entry => ({ id, entry_date: '2026-03-01', lines: [line('1930', 10000, 0), line(account, 0, 10000)] })
    expect(await over(books([
      card('card', '2421'), card('other', '2420'), april('sold', redeemed(8000)), april('moved', [line('2421', 2000, 0), line('2420', 0, 2000)], '20'),
      april('moms', [line('2420', 2000, 0), line('2611', 0, 2000)], '30'),
    ]))).toEqual([8000, 0])
  })

  describe('when the moms of an advance booked gross comes in a verifikat of its own', () => {
    const gross = (id: string, date = '2026-03-10'): Entry => ({ id, entry_date: date, lines: [line('1930', 10000, 0), line('2420', 0, 10000)] })
    const moms = [line('2420', 2000, 0), line('2611', 0, 2000)]
    const carried: Entry = { id: 'carried', entry_date: '2026-01-01', source_type: 'opening_balance', lines: [line('1930', 8000, 0), line('2420', 0, 8000)] }

    it.each<[string, Entry[], number[]]>([
      ['before the delivery', [gross('one'), april('moms', moms), may('sold', DELIVERY)], [0, 8000]],
      ['after it, beside another', [gross('one'), gross('other'), april('sold', DELIVERY), april('moms', moms, '30')], [8000, 0]],
      ['after an advance the ingående balans carried was delivered', [carried, april('sold', DELIVERY, '02'), gross('one', '2026-04-10'), april('moms', moms, '11'), may('sold-may', DELIVERY)], [8000, 8000]],
      ['and both are taken back, the payment first', [gross('one'), april('moms', moms), may('paid-back', undo(gross('one').lines)), may('moms-back', undo(moms), '11')], [0, 0]],
      ['in hela kronor', [gross('one'), april('sold', redeemed(7998.4).map((l) => (l.account_number === '2421' ? { ...l, account_number: '2420' } : l))), april('moms', [line('2420', 1999.6, 0), line('3740', 0.4, 0), line('2611', 0, 2000)], '30')], [7998.4, 0]],
    ])('%s', async (_, entries, expected) => {
      expect(await over(books(entries, [], entries.includes(carried) ? [{ journal_entry_id: 'carried', reason: 'carried_opening_balance' }] : []))).toEqual(expected)
    })
  })

  it.each<[string, Line[], number]>([
    ['the moms of an invoice comes due at its payment (vilande moms)',
      [line('1930', 13000, 0), line('1510', 0, 12500), line('2420', 0, 500), line('2618', 2500, 0), line('2611', 0, 2500)], 0],
    ['a sale is booked on 2970 with its moms', [line('1930', 12600, 0), line('2970', 0, 10000), line('2611', 0, 2500), line('2420', 0, 100)], 0],
    ['a sale on 2970 is paid with as much from 2420 as its moms',
      [line('1930', 10000, 0), line('2420', 2500, 0), line('2970', 0, 10000), line('2611', 0, 2500)], 0],
    ['the till rounds the moms per receipt and sells presentkort', [line('1686', 15200, 0), line('3003', 0, 13867), line('2631', 0, 833), line('2421', 0, 500)], 13867],
    ['a month in the till does', [line('1686', 422972, 0), line('3003', 0, 396200), line('2631', 0, 23800), line('2421', 0, 2972)], 396200],
    ['a kundförlust is booked by hand, and the overpayment set off', [line('6351', 8000, 0), line('2611', 2000, 0), line('2420', 500, 0), line('1510', 0, 10500)], 0],
  ])('when %s, beside money without moms', async (_, lines, ruta05) => {
    const overpaid: Entry = { id: 'overpaid', entry_date: '2026-01-01', source_type: 'opening_balance', lines: [line('1930', 5000, 0), line('2420', 0, 5000)] }
    const back = may('back', [line('2420', 500, 0), line('1930', 0, 500)])
    expect(await over(books([april('verifikat', lines), back]))).toEqual([ruta05, 0])
    expect(await over(books([overpaid, april('verifikat', lines), back], [], [{ journal_entry_id: 'overpaid', reason: 'carried_opening_balance' }]))).toEqual([ruta05, 0])
  })
})

describe('moms on a sales account no ruta reads, beside money on 242x', () => {
  // The account needs its momskod, and REVENUE_ACCOUNT_WITHOUT_RUTA says so:
  // its moms makes no advance of an overpayment or a presentkort.
  it.each<[string, Line[], number]>([
    ['an invoice fee', [line('1930', 1812.5, 0), line('3001', 0, 1000), line('3540', 0, 50), line('2611', 0, 262.5), line('2420', 0, 500)], 1000],
    ['the whole sale', [line('1930', 1750, 0), line('3590', 0, 1000), line('2611', 0, 250), line('2420', 0, 500)], 0],
    ['part of a day of sales', [line('1910', 16000, 0), line('3001', 0, 10000), line('3590', 0, 2000), line('2611', 0, 3000), line('2421', 0, 1000)], 10000],
    ['as much as the presentkort sold with it', [line('1910', 2250, 0), line('3590', 0, 1000), line('2611', 0, 250), line('2421', 0, 1000)], 0],
    ['beside momsfri income no ruta reads either', [line('1930', 2250, 0), line('3590', 0, 1000), line('3990', 0, 500), line('2611', 0, 250), line('2420', 0, 500)], 0],
  ])('is not taken for an advance: %s', async (_, lines, ruta05) => {
    expect((await rutor(books([{ ...advance, lines }]), 4)).ruta05).toBe(ruta05)
  })

  it('leaves an advance with moms beside it as it is', async () => {
    const lines = [line('1930', 15000, 0), line('3590', 0, 5000), line('2420', 0, 8000), line('2611', 0, 2000)]
    expect((await rutor(books([{ ...advance, lines }]), 4)).ruta05).toBe(8000)
  })
})

describe('an anläggningstillgång sold with a deposit', () => {
  it('has the deposit in ruta 05 when it is paid and the rest at the sale', async () => {
    // Sold for 10 000 kr at a loss, 2 000 kr of it paid in April.
    const client = books([
      { ...advance, id: 'deposit', lines: [line('1930', 2500, 0), line('2420', 0, 2000), line('2611', 0, 500)] },
      inJune('sale', [line('1930', 10000, 0), line('2420', 2000, 0), line('1229', 5000, 0), line('7973', 5000, 0), line('1220', 0, 20000), line('2611', 0, 2000)]),
    ], [], [], [], [{ disposal_journal_entry_id: 'sale', disposed_proceeds: 12500, disposed_proceeds_vat: 2500, disposed_vat_treatment: 'standard_25' }])
    expect(await rutor(client, 4)).toEqual({ ruta05: 2000, ruta10: 500, ruta11: 0 })
    expect(await rutor(client, 6)).toEqual({ ruta05: 8000, ruta10: 2000, ruta11: 0 })
  })

  it.each<[string, Line[]]>([
    ['a loss', [line('2420', 8000, 0), line('1229', 5000, 0), line('7973', 7000, 0), line('1220', 0, 20000)]],
    ['a gain', [line('2420', 8000, 0), line('1229', 13000, 0), line('1220', 0, 20000), line('3973', 0, 1000)]],
    ['its whole cost written off', [line('2420', 8000, 0), line('1229', 20000, 0), line('1220', 0, 20000), line('3973', 0, 8000)]],
  ])('has the price paid in advance once when it is not sold through the register, at %s', async (_, sale) => {
    const client = books([advance, inJune('sale', sale)])
    expect([(await rutor(client, 4)).ruta05, (await rutor(client, 6)).ruta05]).toEqual([8000, 0])
  })

  it.each<[string, Line[], ChartRow[]]>([
    ['its gain on 3973 has a momskod', [line('2420', 8000, 0), line('1229', 13000, 0), line('1220', 0, 20000), line('3973', 0, 1000)],
      [{ account_number: '3973', account_name: 'Vinst', account_class: 3, default_vat_rate: 0.25, default_vat_treatment: 'standard_25' }]],
    ['its price is on 3001', [line('2420', 8000, 0), line('1229', 5000, 0), line('7973', 15000, 0), line('1220', 0, 20000), line('3001', 0, 8000)], []],
    ['goods are delivered in the same verifikat', [line('2420', 8000, 0), line('1229', 15000, 0), line('1220', 0, 20000), line('3001', 0, 3000)], []],
  ])('has it once when %s', async (_, sale, chart) => {
    const client = books([advance, inJune('sale', sale)], chart)
    expect([(await rutor(client, 4)).ruta05, (await rutor(client, 6)).ruta05]).toEqual([8000, 0])
  })

  it.each<[string, Line[], Line[]]>([
    ['avskrivning beside the payment', [line('7832', 1000, 0), line('1229', 0, 1000)], []],
    ['avskrivning beside the delivery', [], [line('7832', 1000, 0), line('1229', 0, 1000)]],
    ['nedskrivning beside the delivery', [], [line('7720', 1000, 0), line('1228', 0, 1000)]],
    ['an asset scrapped beside the delivery', [], [line('1229', 5000, 0), line('7973', 5000, 0), line('1220', 0, 10000)]],
  ])('is not what %s is', async (_, withPayment, withDelivery) => {
    const client = books([
      { ...advance, lines: [...advance.lines, ...withPayment] },
      inJune('delivery', [line('2420', 8000, 0), line('3001', 0, 8000), ...withDelivery]),
    ])
    expect([(await rutor(client, 4)).ruta05, (await rutor(client, 6)).ruta05]).toEqual([8000, 0])
  })

  it('has the price once when the register sold it and all of it, with its moms, was paid in advance', async () => {
    // The gain is in ruta 05 through the momskod on 3973, the price since the payment.
    const chart = [{ account_number: '3973', account_name: 'Vinst', account_class: 3, default_vat_rate: 0.25, default_vat_treatment: 'standard_25' }]
    const sale = [line('2420', 8000, 0), line('1229', 13000, 0), line('1220', 0, 20000), line('3973', 0, 1000)]
    const client = books([advance, inJune('sale', sale)], chart, [], [],
      [{ disposal_journal_entry_id: 'sale', disposed_proceeds: 10000, disposed_proceeds_vat: 2000, disposed_vat_treatment: 'standard_25' }])
    expect([(await rutor(client, 4)).ruta05, (await rutor(client, 6)).ruta05]).toEqual([8000, 0])
  })

  it.each([2000, 3000])('uses the deposit of %d kr, not money without moms beside it', async (deposit) => {
    const rest = 10000 - deposit
    const client = books([
      { id: 'overpaid', entry_date: '2026-03-10', lines: [line('1930', 5000, 0), line('2420', 0, 5000)] },
      { ...advance, id: 'deposit', lines: [line('1930', deposit * 1.25, 0), line('2420', 0, deposit), line('2611', 0, deposit / 4)] },
      { id: 'sale', entry_date: '2026-05-10', lines: [line('1930', rest * 1.25, 0), line('2420', deposit, 0), line('1229', 5000, 0), line('7973', 5000, 0), line('1220', 0, 20000), line('2611', 0, rest / 4)] },
      inJune('back', [line('2420', 5000, 0), line('1930', 0, 5000)]),
    ], [], [], [], [{ disposal_journal_entry_id: 'sale', disposed_proceeds: 12500, disposed_proceeds_vat: 2500, disposed_vat_treatment: 'standard_25' }])
    expect([(await rutor(client, 4)).ruta05, (await rutor(client, 5)).ruta05, (await rutor(client, 6)).ruta05]).toEqual([deposit, rest, 0])
  })
})

describe('the periods together', () => {
  /** A repeatable stream of numbers in [0, 1). */
  const stream = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }

  // The judge: what the sales accounts hold, and the advances with moms that
  // still wait for their delivery. No base is declared twice, none is lost.
  it('declare each sale once, whatever order advances are paid, used, moved, corrected and paid back in', async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const next = stream(seed)
      const entries: Entry[] = []
      const open: number[] = []
      let onSales = 0
      const post = (lines: Line[], more: Partial<Entry> = {}) => {
        const id = `e${entries.length}`
        const day = String(1 + Math.floor((entries.length % 14) * 2)).padStart(2, '0')
        entries.push({ id, entry_date: `2026-${String(1 + Math.floor(entries.length / 14)).padStart(2, '0')}-${day}`, lines, ...more })
        for (const l of lines) if (l.account_number === '3001') onSales += l.credit_amount - l.debit_amount
        return id
      }
      for (let n = 0; n < 40; n++) {
        const price = 100 * (1 + Math.floor(next() * 90))
        const paid = [line('1930', price * 1.25, 0), line('2420', 0, price), line('2611', 0, price / 4)]
        const what = next()
        if (what < 0.35 || open.length === 0) {
          const id = post(paid)
          if (next() < 0.15) post(undo(paid), { source_type: 'storno', reverses_id: id })
          else open.push(price)
          continue
        }
        const [used] = open.splice(Math.floor(next() * open.length), 1)
        const delivery = [line('2420', used, 0), line('3001', 0, used)]
        if (what < 0.55) {
          const id = post(delivery)
          if (next() < 0.3) {
            post(undo(delivery), { source_type: 'storno', reverses_id: id })
            open.push(used)
          }
        } else if (what < 0.65) post([line('1510', 1250, 0), line('2420', used, 0), line('3001', 0, used + 1000), line('2611', 0, 250)])
        else if (what < 0.75) post([line('2420', used, 0), line('2611', used / 4, 0), line('1930', 0, used * 1.25)])
        else if (what < 0.85) {
          const part = Math.floor(used / 2)
          post([line('2420', part, 0), line('3001', 0, part)])
          open.push(used - part)
        } else {
          post([line('2420', used, 0), line('2970', 0, used)])
          post([line('2970', used, 0), line('3001', 0, used)])
        }
      }
      const client = books(entries)
      let declared = 0
      let moms = 0
      for (let m = 1; m <= 6; m++) {
        const { ruta05, ruta10 } = await rutor(client, m)
        declared += ruta05
        moms += ruta10
      }
      const waiting = open.reduce((sum, price) => sum + price, 0)
      expect(declared, `seed ${seed}`).toBeCloseTo(onSales + waiting, 2)
      expect(declared, `seed ${seed}: the moms`).toBeCloseTo(moms * 4, 2)
    }
  })
})

describe('an advance whose price was booked by hand as well', () => {
  it('is named, also beside other sales too large for the comparison', async () => {
    const byHand: Entry = { id: 'by-hand', entry_date: '2026-04-30', lines: [line('3999', 8000, 0), line('3001', 0, 8000)] }
    const sales: Entry = { id: 'sales', entry_date: '2026-04-15', lines: [line('1930', 2500000, 0), line('3001', 0, 2000000), line('2611', 0, 500000)] }
    const client = books([advance, byHand, sales])
    expect((await rutor(client, 4)).ruta05).toBe(2016000)
    expect(await findings(client, 4)).toContainEqual(expect.objectContaining({
      code: 'SALES_OUTPUT_VAT_SHORTFALL', message: expect.stringContaining('A2 '),
    }))
  })

  const sales: Entry = { id: 'sales', entry_date: '2026-04-15', lines: [line('1930', 2500000, 0), line('3001', 0, 2000000), line('2611', 0, 500000)] }

  it('is not what the sale is that the advance was moved to 2970 for and recognised as in the same period', async () => {
    const client = books([
      sales, { ...advance, entry_date: '2026-04-05' },
      { id: 'move', entry_date: '2026-04-10', lines: [line('2420', 8000, 0), line('2970', 0, 8000)] },
      { id: 'income', entry_date: '2026-04-20', lines: [line('2970', 8000, 0), line('3001', 0, 8000)] },
    ])
    expect((await rutor(client, 4)).ruta05).toBe(2008000)
    expect((await month(client, 4)).assetSalesBookedTwice).toBeUndefined()
  })

  it('is still named when another advance of the same price was moved out of ruta 05', async () => {
    const client = books([
      sales, { ...advance, entry_date: '2026-04-05' }, { ...advance, id: 'other', entry_date: '2026-04-06' },
      { id: 'move', entry_date: '2026-04-10', lines: [line('2420', 8000, 0), line('2970', 0, 8000)] },
      { id: 'by-hand', entry_date: '2026-04-30', lines: [line('3999', 8000, 0), line('3001', 0, 8000)] },
    ])
    expect((await month(client, 4)).assetSalesBookedTwice).toEqual([{ voucher: 'A5', amount: 8000 }])
  })

  it('is not what a delivery is that used money the ingående balans carried', async () => {
    const client = books([
      sales,
      { id: 'ib', entry_date: '2026-01-01', lines: [line('1930', 8000, 0), line('2420', 0, 8000)], source_type: 'opening_balance' },
      { id: 'delivery', entry_date: '2026-04-10', lines: DELIVERY }, advance,
    ], [], [{ journal_entry_id: 'ib', reason: 'carried_opening_balance' }])
    expect((await rutor(client, 4)).ruta05).toBe(2016000)
    expect((await month(client, 4)).assetSalesBookedTwice).toBeUndefined()
  })
})

describe('calculateVatDeclaration with a corrected advance', () => {
  it('nets a storno of the advance to nothing', async () => {
    const client = books([
      { ...advance, status: 'reversed' },
      { id: 'storno', entry_date: '2026-04-29', lines: undo(ADVANCE), source_type: 'storno', reverses_id: 'advance' },
    ])
    expect(await rutor(client, 4)).toEqual({ ruta05: 0, ruta10: 0, ruta11: 0 })
  })

  it('takes the price back with the moms when the payment is stornoed before the delivery that used it', async () => {
    const client = books([
      advance, { id: 'delivery', entry_date: '2026-05-10', lines: DELIVERY },
      { ...inJune('advance-back', undo(ADVANCE)), source_type: 'storno', reverses_id: 'advance' },
      { id: 'delivery-back', entry_date: '2026-07-10', lines: undo(DELIVERY), source_type: 'storno', reverses_id: 'delivery' },
    ])
    expect([await rutor(client, 6), await rutor(client, 7)]).toEqual([
      { ruta05: -8000, ruta10: -2000, ruta11: 0 }, { ruta05: 0, ruta10: 0, ruta11: 0 },
    ])
  })

  it('reads a rättelse of the delivery on the same day once', async () => {
    const client = books([
      advance,
      { id: 'delivery', entry_date: '2026-06-10', lines: DELIVERY, status: 'reversed' },
      { id: 'storno', entry_date: '2026-06-10', lines: undo(DELIVERY), source_type: 'storno', reverses_id: 'delivery' },
      { id: 'rattelse', entry_date: '2026-06-10', lines: [line('2420', 8000, 0), line('3002', 0, 8000)], source_type: 'correction', correction_of_id: 'delivery' },
    ])
    expect((await rutor(client, 6)).ruta05).toBe(0)
  })

  it('reads an advance corrected and delivered on the day it was paid once', async () => {
    const gross = [line('1930', 10000, 0), line('2420', 0, 10000)]
    const day = '2026-04-29'
    const client = books([
      { id: 'gross', entry_date: day, lines: gross, status: 'reversed' },
      { id: 'delivery', entry_date: day, lines: DELIVERY },
      { id: 'storno', entry_date: day, lines: undo(gross), source_type: 'storno', reverses_id: 'gross' },
      { id: 'rattelse', entry_date: day, lines: ADVANCE, source_type: 'correction', correction_of_id: 'gross' },
    ])
    expect(await rutor(client, 4)).toEqual({ ruta05: 8000, ruta10: 2000, ruta11: 0 })
  })

  it.each(['2026-06-10', '2026-06-11'])('reads a delivery taken back on %s by a verifikat without a link as no delivery', async (entry_date) => {
    const client = books([
      advance, inJune('delivery', DELIVERY), { id: 'back', entry_date, lines: undo(DELIVERY) },
      { id: 'later', entry_date: '2026-07-10', lines: DELIVERY },
    ])
    expect([(await rutor(client, 4)).ruta05, (await rutor(client, 6)).ruta05, (await rutor(client, 7)).ruta05]).toEqual([8000, 0, 0])
  })

  // The two change no account between them, so the advance beside them is where it was.
  it.each<[string, Line[]]>([
    ['an overpayment paid back', [line('2420', 1000, 0), line('1930', 0, 1000)]],
    ['a set-off undone', [line('2420', 1000, 0), line('1510', 0, 1000)]],
    ['a move to another liability and back', [line('2420', 8000, 0), line('2990', 0, 8000)]],
    ['a repayment that bounced', [line('2420', 8000, 0), line('1930', 0, 8000)]],
    ['a forfeited advance undone', [line('2420', 8000, 0), line('3990', 0, 8000)]],
    ['a refund with its moms undone', undo(ADVANCE)],
    ['a final invoice taken back', [line('1510', 15000, 0), line('2420', 8000, 0), line('3001', 0, 20000), line('2611', 0, 3000)]],
  ])('reads %s the same day as nothing, whichever has the lower number', async (_, lines) => {
    for (const pair of [[lines, undo(lines)], [undo(lines), lines]]) {
      const client = books([
        advance, ...pair.map((l, i) => inJune(`pair-${i}`, l)), { id: 'delivery', entry_date: '2026-07-10', lines: DELIVERY },
      ])
      expect([(await rutor(client, 4)).ruta05, (await rutor(client, 6)).ruta05, (await rutor(client, 7)).ruta05]).toEqual([8000, 0, 0])
    }
  })

  it('reads an advance taken back the same day as nothing beside money without moms', async () => {
    const without: Entry = { id: 'without', entry_date: '2026-04-29', lines: [line('1930', 500, 0), line('2420', 0, 500)] }
    expect((await rutor(books([without, inJune('paid', ADVANCE), inJune('back', undo(ADVANCE))]), 6)).ruta05).toBe(0)
  })

  it('takes the price back when a payment that a verifikat without a link took back the same day is stornoed as well', async () => {
    const client = books([
      advance, { id: 'back', entry_date: '2026-04-29', lines: undo(ADVANCE) },
      { ...inJune('storno', undo(ADVANCE)), source_type: 'storno', reverses_id: 'advance' },
    ])
    expect(await rutor(client, 4)).toEqual({ ruta05: 0, ruta10: 0, ruta11: 0 })
    expect(await rutor(client, 6)).toEqual({ ruta05: -8000, ruta10: -2000, ruta11: 0 })
  })

  it('delivers the advance again when what took its delivery back the same day is stornoed', async () => {
    const client = books([
      advance, inJune('delivery', DELIVERY), inJune('back', undo(DELIVERY)),
      { id: 'storno', entry_date: '2026-07-10', lines: DELIVERY, source_type: 'storno', reverses_id: 'back' },
    ])
    expect([(await rutor(client, 4)).ruta05, (await rutor(client, 6)).ruta05, (await rutor(client, 7)).ruta05]).toEqual([8000, 0, 0])
  })

  it('takes the whole base back when a sale and an advance paid together are, by a verifikat without a link', async () => {
    const both = [line('1930', 12500, 0), line('3001', 0, 2000), line('2420', 0, 8000), line('2611', 0, 2500)]
    const paid: Entry = { id: 'paid', entry_date: '2026-04-29', lines: both }
    expect(await rutor(books([paid, inJune('back', undo(both))]), 6)).toEqual({ ruta05: -10000, ruta10: -2500, ruta11: 0 })
    // Taken back the same day, and once more by a storno in the next month.
    const twice = books([paid, { ...paid, id: 'back', lines: undo(both) }, { ...inJune('storno', undo(both)), source_type: 'storno', reverses_id: 'paid' }])
    expect([(await rutor(twice, 4)).ruta05, (await rutor(twice, 6)).ruta05]).toEqual([0, -10000])
    expect((await calculateVatDeclaration(twice, COMPANY, 'quarterly', 2026, 2)).rutor).toMatchObject({ ruta05: -10000, ruta10: -2500 })
  })

  it('reads moms moved off 242x and back the same day as nothing', async () => {
    const split = [line('2420', 2000, 0), line('2611', 0, 2000)]
    expect((await rutor(books([advance, inJune('split', split), inJune('back', undo(split))]), 6)).ruta05).toBe(0)
  })

  it('puts an advance on the account that has a line of its price, not on the overpayment on another', async () => {
    const paid = [line('1930', 10800, 0), line('2420', 0, 500), line('2421', 0, 8000), line('2421', 0, 300), line('2611', 0, 2000)]
    const client = books([
      { id: 'paid', entry_date: '2026-04-29', lines: paid },
      { id: 'overpayment back', entry_date: '2026-05-10', lines: [line('2420', 500, 0), line('1930', 0, 500)] },
      { id: 'delivery', entry_date: '2026-06-10', lines: [line('2421', 8000, 0), line('3001', 0, 8000)] },
    ])
    expect([(await rutor(client, 4)).ruta05, (await rutor(client, 5)).ruta05, (await rutor(client, 6)).ruta05]).toEqual([8000, 0, 0])
  })

  it('nets a set-off and its storno of the same day to nothing, beside money without moms', async () => {
    const setOff = [line('2420', 1000, 0), line('1510', 0, 1000)]
    const client = books([
      { id: 'paid', entry_date: '2026-04-29', lines: [line('1930', 1250, 0), line('2420', 0, 1000), line('2611', 0, 250)] },
      { id: 'without', entry_date: '2026-04-29', lines: [line('1930', 1000, 0), line('2420', 0, 1000)] },
      { id: 'set-off', entry_date: '2026-05-10', lines: setOff, status: 'reversed' },
      { id: 'storno', entry_date: '2026-05-10', lines: undo(setOff), source_type: 'storno', reverses_id: 'set-off' },
      { id: 'delivery', entry_date: '2026-06-10', lines: [line('2420', 1000, 0), line('3001', 0, 1000)] },
    ])
    expect([(await rutor(client, 4)).ruta05, (await rutor(client, 5)).ruta05, (await rutor(client, 6)).ruta05]).toEqual([1000, 0, 0])
  })

  it('nets a delivery without an advance, and its storno, to nothing', async () => {
    const client = books([
      { id: 'delivery', entry_date: '2026-06-10', lines: DELIVERY, status: 'reversed' },
      { id: 'storno', entry_date: '2026-06-12', lines: undo(DELIVERY), source_type: 'storno', reverses_id: 'delivery' },
    ])
    expect((await rutor(client, 6)).ruta05).toBe(0)
  })

  // Nothing in the move says whether the income had moms, so it is read as the accounts say.
  it('reads a booked sale that is moved to an advance and back by its accounts, once in all', async () => {
    const client = books([
      { id: 'sale', entry_date: '2026-04-20', lines: [line('1930', 10000, 0), line('3001', 0, 8000), line('2611', 0, 2000)] },
      { id: 'defer', entry_date: '2026-04-30', lines: undo(DELIVERY) },
      { id: 'delivery', entry_date: '2026-06-10', lines: DELIVERY },
    ])
    expect(await rutor(client, 4)).toEqual({ ruta05: 0, ruta10: 2000, ruta11: 0 })
    expect((await rutor(client, 6)).ruta05).toBe(8000)
  })
})

describe('an advance whose period can have been filed without its price', () => {
  const december = (id: string, lines: Line[], more: Partial<Entry> = {}): Entry => ({ id, entry_date: '2026-12-10', lines, ...more })
  const part = (amount: number) => [line('2420', amount, 0), line('3001', 0, amount)]
  type Declared = Awaited<ReturnType<typeof month>>
  const sumOf = ({ advancesPaidEarlier }: Declared) => advancesPaidEarlier?.reduce((sum, { amount }) => sum + amount, 0)
  const earlier = async (client: SupabaseClient, period = 12) => sumOf(await month(client, period))
  const inJanuary = (client: SupabaseClient) => calculateVatDeclaration(client, COMPANY, 'monthly', 2027, 1)

  it('is said when it is used', async () => {
    const client = books([advance, december('delivery', DELIVERY)])
    expect(await earlier(client)).toBe(8000)
    expect(await findings(client, 12)).toEqual([
      expect.objectContaining({ code: 'ADVANCE_PAID_EARLIER', status: 'WARNING', message: expect.stringContaining('8\u00a0000 kr') }),
    ])
    expect(await earlier(books([advance, december('refund', undo(ADVANCE))]))).toBe(8000)
  })

  it('is said of what is left of it only', async () => {
    const client = books([advance, inJune('first', part(3000)), december('rest', part(5000))])
    expect(await earlier(client, 6)).toBeUndefined()
    expect(await earlier(client)).toBe(5000)
  })

  it('is said from November on, whose return was still open when the reading changed', async () => {
    const delivered = (entry_date: string) => books([advance, { id: 'delivery', entry_date, lines: DELIVERY }])
    expect(await earlier(delivered('2026-11-20'), 11)).toBe(8000)
    expect(await earlier(delivered('2026-10-20'), 10)).toBeUndefined()
  })

  it('goes by the period the advance was paid in, at the length the company declares by', async () => {
    const paidEarlier = async (paid: string, type: 'monthly' | 'quarterly' | 'yearly') => {
      const client = books([{ ...advance, entry_date: paid }, { id: 'delivery', entry_date: '2027-01-10', lines: DELIVERY }])
      return sumOf(await calculateVatDeclaration(client, COMPANY, type, 2027, 1))
    }
    // Paid in a period that had not ended when the reading changed.
    expect(await paidEarlier('2026-12-10', 'monthly')).toBeUndefined()
    expect(await paidEarlier('2026-11-10', 'quarterly')).toBeUndefined()
    expect(await paidEarlier('2026-04-29', 'yearly')).toBeUndefined()
    expect(await paidEarlier('2026-11-10', 'monthly')).toBe(8000)
    expect(await paidEarlier('2026-09-10', 'quarterly')).toBe(8000)
    expect(await paidEarlier('2025-12-10', 'yearly')).toBe(8000)
  })

  it('counts a storno with the delivery it takes back', async () => {
    const back = december('back', undo(DELIVERY), { source_type: 'storno', reverses_id: 'delivery' })
    const delivery = december('delivery', DELIVERY)
    expect(await earlier(books([advance, delivery, back]))).toBeUndefined()
    expect(await earlier(books([advance, delivery, back, december('part', part(3000))]))).toBe(3000)
    const later = books([advance, delivery, back, { id: 'later', entry_date: '2027-01-10', lines: DELIVERY }])
    expect(sumOf(await inJanuary(later))).toBe(8000)
  })

  it('is not said of one paid since, in the same period or taken back in it', async () => {
    expect(await earlier(books([december('paid', ADVANCE), december('delivery', DELIVERY)]))).toBeUndefined()
    expect(await earlier(books([advance, december('paid', ADVANCE), december('back', undo(ADVANCE), { source_type: 'storno', reverses_id: 'paid' })]))).toBeUndefined()
    const next = books([december('paid', ADVANCE), { id: 'delivery', entry_date: '2027-01-10', lines: DELIVERY }])
    const january = await inJanuary(next)
    expect([january.rutor.ruta05, january.advancesPaidEarlier]).toEqual([0, undefined])
  })

  it('counts a delivery that a verifikat without a link takes back', async () => {
    const back = december('back', undo(DELIVERY))
    expect(await earlier(books([advance, december('delivery', DELIVERY), back]))).toBeUndefined()
    const nextMonth = (id: string, lines: Line[]): Entry => ({ id, entry_date: '2027-01-10', lines })
    const client = books([advance, nextMonth('delivery', DELIVERY), { ...nextMonth('back', undo(DELIVERY)), entry_date: '2027-01-11' }])
    expect(sumOf(await inJanuary(client))).toBeUndefined()
  })

  describe('on more than one account', () => {
    const on2421 = (lines: Line[]) => lines.map((l) => (l.account_number === '2420' ? { ...l, account_number: '2421' } : l))
    const newer = [december('newer', on2421(ADVANCE))]

    it('is not used up by an advance on another account', async () => {
      const client = books([
        advance, ...newer, december('newer delivered', on2421(DELIVERY)),
        { id: 'delivery', entry_date: '2027-01-10', lines: DELIVERY },
      ])
      expect(await earlier(client)).toBeUndefined()
      expect((await inJanuary(client)).advancesPaidEarlier).toEqual([{ voucher: 'A1', paid: '2026-04-29', amount: 8000 }])
    })

    it('is not said when the other one is delivered', async () => {
      const client = books([advance, ...newer, { id: 'delivery', entry_date: '2027-01-10', lines: on2421(DELIVERY) }])
      expect((await inJanuary(client)).advancesPaidEarlier).toBeUndefined()
    })

    it('is said once when the advance is moved in beside a newer one, and the move is taken back after a delivery there', async () => {
      const move = [line('2420', 8000, 0), line('2421', 0, 8000)]
      const client = books([
        advance, ...newer, december('moved', move), december('newer delivered', on2421(DELIVERY)),
        { id: 'move back', entry_date: '2026-12-20', lines: undo(move), source_type: 'storno', reverses_id: 'moved' },
        { id: 'delivery', entry_date: '2027-01-10', lines: DELIVERY },
      ])
      expect(await earlier(client)).toBeUndefined()
      expect((await inJanuary(client)).advancesPaidEarlier).toEqual([{ voucher: 'A1', paid: '2026-04-29', amount: 8000 }])
    })

    it('is said in full when a verifikat moves the advance and adds a payment to it', async () => {
      const more = [line('1930', 2500, 0), line('2420', 8000, 0), line('2421', 0, 10000), line('2611', 0, 500)]
      const client = books([advance, december('more', more), { ...december('delivery', on2421(DELIVERY)), entry_date: '2026-12-15' }])
      expect((await month(client, 12)).rutor.ruta05).toBe(2000)
      expect((await month(client, 12)).advancesPaidEarlier).toEqual([{ voucher: 'A1', paid: '2026-04-29', amount: 8000 }])
    })

    it('goes with an advance that is moved between them', async () => {
      const client = books([
        advance, december('moved', [line('2420', 8000, 0), line('2421', 0, 8000)]),
        { id: 'delivery', entry_date: '2027-01-10', lines: on2421(DELIVERY) },
      ])
      expect(await earlier(client)).toBeUndefined()
      expect((await inJanuary(client)).advancesPaidEarlier).toEqual([{ voucher: 'A1', paid: '2026-04-29', amount: 8000 }])
    })
  })

  it.each(['2026-11-10', '2026-11-11'])('is not said of a payment corrected on %s, after its delivery', async (entry_date) => {
    const client = books([
      advance, inJune('delivery', DELIVERY),
      { id: 'storno', entry_date: '2026-11-10', lines: undo(ADVANCE), source_type: 'storno', reverses_id: 'advance' },
      { id: 'corrected', entry_date, lines: [line('1930', 10000, 0), ...ADVANCE.slice(1)] },
      december('newer', ADVANCE), { id: 'newer delivered', entry_date: '2027-01-10', lines: DELIVERY },
    ])
    expect((await inJanuary(client)).advancesPaidEarlier).toBeUndefined()
  })

  it('names the payment, the oldest as used first', async () => {
    const second: Entry = { id: 'second', entry_date: '2026-06-10', lines: ADVANCE }
    expect((await month(books([advance, second, december('delivery', part(10000))]), 12)).advancesPaidEarlier).toEqual([
      { voucher: 'A1', paid: '2026-04-29', amount: 8000 }, { voucher: 'A2', paid: '2026-06-10', amount: 2000 },
    ])
  })

  it('goes by the räkenskapsår the advance was paid in, whatever its length', async () => {
    const years = [
      { id: 'first', period_start: '2025-03-01', period_end: '2026-02-28' },
      { id: 'second', period_start: '2026-03-01', period_end: '2027-02-28' },
      { id: 'short', period_start: '2027-03-01', period_end: '2027-12-31' },
    ]
    const paid = async (entry_date: string) => {
      const client = books([{ ...advance, entry_date }, { id: 'delivery', entry_date: '2027-04-10', lines: DELIVERY }], [], [], [], [], years)
      return sumOf(await calculateVatDeclaration(client, COMPANY, 'yearly', 2027, 1, { fiscalPeriodId: 'short' }))
    }
    expect(await paid('2026-03-15')).toBeUndefined()
    expect(await paid('2026-02-15')).toBe(8000)
  })

  // SFL 26 kap. 33 b §: helårsmoms of a year that ends in May or June is due in January, one that ends in April in December.
  it.each([
    ['2026-04-30', undefined],
    ['2026-05-31', 8000],
    ['2026-08-31', 8000],
  ])('is said of helårsmoms for a räkenskapsår that ended %s when its return was still open then', async (period_end, amount) => {
    const month = Number(period_end.slice(5, 7)) + 1
    const from = (year: number) => `${year}-${String(month).padStart(2, '0')}-01`
    const years = [
      { id: 'paid', period_start: from(2024), period_end: `2025${period_end.slice(4)}` },
      { id: 'delivered', period_start: from(2025), period_end },
    ]
    const client = books([{ ...advance, entry_date: '2025-03-10' }, { id: 'delivery', entry_date: '2025-11-10', lines: DELIVERY }], [], [], [], [], years)
    const declaration = await calculateVatDeclaration(client, COMPANY, 'yearly', 2026, 1, { fiscalPeriodId: 'delivered' })
    expect([declaration.rutor.ruta05, sumOf(declaration)]).toEqual([0, amount])
  })
})
