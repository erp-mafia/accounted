import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase } from '@/tests/helpers'
import { buildAssetDisposalPlan, type DisposeAssetInput } from '@/lib/bokslut/assets/asset-service'
import type { Asset } from '@/types'
import { assetSaleUnderlag, calculateVatDeclaration, computeVatDeclaration } from '../vat-declaration'
import { runVatDeclarationChecks } from '../vat-declaration-checks'

/**
 * A sold anläggningstillgång in the momsdeklaration. The avyttring books the
 * moms of the whole price but only the gain or the loss, so ruta 05 is read
 * from the moms: the price without moms, in the period of the moms. The judge
 * is the form's own rule: ruta 05 at 25 % is ruta 10.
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
type SoldAsset = { id: string; disposal_journal_entry_id: string | null; disposed_proceeds: number; disposed_proceeds_vat: number; disposed_vat_treatment: string }
type ChartRow = { account_number: string; account_name: string; account_class: number; default_vat_rate: number | null; default_vat_treatment: string | null }

const COMPANY = 'company-1'
const line = (account_number: string, debit_amount: number, credit_amount: number): Line => ({ account_number, debit_amount, credit_amount })
const undo = (lines: Line[]): Line[] => lines.map((l) => line(l.account_number, l.credit_amount, l.debit_amount))
const GAIN_ACCOUNT: ChartRow = {
  account_number: '3973',
  account_name: 'Vinst vid avyttring av maskiner och inventarier',
  account_class: 3,
  default_vat_rate: null,
  default_vat_treatment: null,
}

/** The lines the asset register books for equipment with this book value and price including moms. */
function disposalLines(bookValue: number, gross: number, treatment: DisposeAssetInput['vat_treatment'] = 'standard_25'): Line[] {
  const asset = {
    id: 'asset-1', company_id: COMPANY, name: 'Bord', category: 'equipment',
    acquisition_date: '2026-04-01', acquisition_cost: bookValue, salvage_value: bookValue,
    useful_life_months: 60, depreciation_method: 'linear',
    bas_asset_account: '1220', bas_accumulated_account: '1229', bas_expense_account: '7832',
    disposed_at: null, k3_components: null,
  } as unknown as Asset
  return buildAssetDisposalPlan({
    asset,
    proceedsAccount: '1930',
    input: { disposal_type: 'sale', disposed_at: '2026-04-22', disposed_proceeds: gross, fiscal_period_id: 'fy', vat_treatment: treatment },
    fiscalPeriod: { id: 'fy', period_start: '2026-01-01', period_end: '2026-12-31' },
    periods: [{ id: 'fy', period_start: '2026-01-01' }],
    schedules: [],
  }).lines.map((l) => line(l.account_number, l.debit_amount ?? 0, l.credit_amount ?? 0))
}

/** What the SQL says about the entries: which are shaped as a momsredovisning, and which book a deferred sale. */
type Decided = { settlementShaped?: string[]; deferral?: string[] }

/** The books of the entries. */
function books(entries: Entry[], sold: SoldAsset[], chart: ChartRow[] = [], decided: Decided = {}): SupabaseClient {
  const rows = entries.map((entry, i) => ({
    company_id: COMPANY, status: 'posted', reverses_id: null, correction_of_id: null,
    voucher_series: 'A', voucher_number: i + 1, description: entry.id, ...entry,
  }))
  const { supabase } = createRowsMockSupabase({
    assets: sold.map((asset) => ({ company_id: COMPANY, ...asset })),
    journal_entries: rows,
    chart_of_accounts: chart.map((account) => ({ company_id: COMPANY, vat_box: null, ...account })),
    invoice_write_offs: [],
  })
  const deferralShares = (decided.deferral ?? []).map((journal_entry_id) => ({ journal_entry_id, target_account: '3001', share: 1, accrued_share: 0 }))
  const paged = { order: () => paged, range: async () => ({ data: deferralShares, error: null }) }
  const answer = async (name: string, args: { p_start: string; p_end: string; p_accounts: string[]; p_statuses: string[] }) => {
    if (name === 'get_entries_with_account_lines') {
      return {
        data: rows
          .filter((row) => args.p_statuses.includes(row.status) && row.entry_date >= args.p_start && row.entry_date <= args.p_end)
          .map((row) => ({ ...row, lines: row.lines.filter((l) => args.p_accounts.includes(l.account_number)) }))
          .filter((row) => row.lines.length > 0),
        error: null,
      }
    }
    if (name !== 'get_vat_declaration_totals') return { data: null, error: null }
    const totals = new Map<string, { debit: number; credit: number }>()
    for (const row of rows) {
      if (row.entry_date < args.p_start || row.entry_date > args.p_end || decided.settlementShaped?.includes(row.id)) continue
      for (const l of row.lines) {
        if (!args.p_accounts.includes(l.account_number)) continue
        const t = totals.get(l.account_number) ?? { debit: 0, credit: 0 }
        totals.set(l.account_number, { debit: t.debit + l.debit_amount, credit: t.credit + l.credit_amount })
      }
    }
    return {
      data: {
        totals: [...totals].map(([account_number, t]) => ({ account_number, ...t })),
        settlement_shaped_entries: (decided.settlementShaped ?? []).map((id) => ({ id })),
        source_type_counts: {},
      },
      error: null,
    }
  }
  const rpc = (name: string, args: Parameters<typeof answer>[1]) => (name === 'vat_invoice_deferral_shares' ? paged : answer(name, args))
  return { from: (supabase as unknown as SupabaseClient).from, rpc } as unknown as SupabaseClient
}

const april = (client: SupabaseClient) => calculateVatDeclaration(client, COMPANY, 'monthly', 2026, 4)
const may = (client: SupabaseClient) => calculateVatDeclaration(client, COMPANY, 'monthly', 2026, 5)
const SOLD: SoldAsset = { id: 'asset-1', disposal_journal_entry_id: 'sale', disposed_proceeds: 5000, disposed_proceeds_vat: 1000, disposed_vat_treatment: 'standard_25' }

describe('calculateVatDeclaration with a sold anläggningstillgång', () => {
  it('declares the price without moms in ruta 05 when the asset was sold at a loss', async () => {
    const lines = disposalLines(4100, 5000)
    expect(lines.find((l) => l.account_number === '7973')?.debit_amount).toBe(100)
    const declaration = await april(books([{ id: 'sale', entry_date: '2026-04-22', lines }], [SOLD]))
    expect(declaration.rutor.ruta10).toBe(1000)
    expect(declaration.rutor.ruta05).toBe(4000)
    expect(declaration.breakdown.invoices.base25).toBe(4000)
    // Skatteverket refuses moms in ruta 10 with no underlag (FK002).
    expect(runVatDeclarationChecks(declaration.rutor)).toEqual([])
  })

  it('declares the price, not the gain, when it was sold at a gain, and asks for no momskod on 3973', async () => {
    const lines = disposalLines(1500, 5000)
    expect(lines.find((l) => l.account_number === '3973')?.credit_amount).toBe(2500)
    const { declaration } = await computeVatDeclaration(
      books([{ id: 'sale', entry_date: '2026-04-22', lines }], [SOLD], [GAIN_ACCOUNT]), COMPANY, 'monthly', 2026, 4,
    )
    expect(declaration.rutor.ruta05).toBe(4000)
    expect(declaration.revenueAccountsWithoutRuta).toEqual([])
  })

  it('counts the price once when the company has given 3973 the momskod for 25 %', async () => {
    const chart = [{ ...GAIN_ACCOUNT, default_vat_rate: 0.25, default_vat_treatment: 'standard_25' }]
    const declaration = await april(books([{ id: 'sale', entry_date: '2026-04-22', lines: disposalLines(1500, 5000) }], [SOLD], chart))
    expect(declaration.rutor.ruta05).toBe(4000)
    expect(declaration.breakdown.invoices.base25).toBe(4000)
  })

  it('keeps warning about 3973 booked by hand beside the sale', async () => {
    const entries = [
      { id: 'sale', entry_date: '2026-04-22', lines: disposalLines(1500, 5000) },
      { id: 'by-hand', entry_date: '2026-04-23', lines: [line('1930', 700, 0), line('3973', 0, 700)] },
    ]
    const declaration = await april(books(entries, [SOLD], [GAIN_ACCOUNT]))
    expect(declaration.revenueAccountsWithoutRuta).toEqual([
      { account_number: '3973', account_name: GAIN_ACCOUNT.account_name, amount: 700 },
    ])
  })

  it('declares the sale once when an invoice of the same sale was booked too and then reversed', async () => {
    const invoice = [line('1510', 5000, 0), line('3001', 0, 4000), line('2611', 0, 1000)]
    const entries = [
      { id: 'sale', entry_date: '2026-04-22', lines: disposalLines(4100, 5000) },
      { id: 'invoice', entry_date: '2026-04-25', lines: invoice },
      { id: 'invoice-back', entry_date: '2026-04-26', lines: undo(invoice) },
    ]
    const declaration = await april(books(entries, [SOLD]))
    expect(declaration.rutor.ruta05).toBe(4000)
    expect(declaration.rutor.ruta10).toBe(1000)
  })

  it('takes the sale back in the period of its storno, and reads a rättelse at its own moms', async () => {
    const lines = disposalLines(4100, 5000)
    // The price was 6 000 kr with moms, not 5 000.
    const corrected = [line('1930', 6000, 0), line('2611', 0, 1200), line('1220', 0, 4100), line('3973', 0, 700)]
    const entries: Entry[] = [
      { id: 'sale', entry_date: '2026-04-22', lines, status: 'reversed' },
      { id: 'storno', entry_date: '2026-05-02', lines: undo(lines), reverses_id: 'sale' },
      { id: 'rattelse', entry_date: '2026-05-02', lines: corrected, correction_of_id: 'sale' },
    ]
    const client = books(entries, [SOLD])
    expect((await april(client)).rutor.ruta05).toBe(4000)
    const inMay = (await may(client)).rutor
    expect(inMay.ruta10).toBe(200)
    expect(inMay.ruta05).toBe(800)
  })

  it('adds nothing for a sale without moms, or for books with no sold asset', async () => {
    const exempt = disposalLines(1500, 5000, 'exempt')
    const sold = { ...SOLD, disposed_proceeds_vat: 0, disposed_vat_treatment: 'exempt' }
    expect((await april(books([{ id: 'sale', entry_date: '2026-04-22', lines: exempt }], [sold]))).rutor.ruta05).toBe(0)
    const invoice = [line('1510', 5000, 0), line('3001', 0, 4000), line('2611', 0, 1000)]
    expect((await april(books([{ id: 'invoice', entry_date: '2026-04-25', lines: invoice }], []))).rutor.ruta05).toBe(4000)
  })
})

describe('calculateVatDeclaration when the sale turns out not to be one with moms in ruta 05', () => {
  const GAIN = disposalLines(1500, 5000)
  const rattat = (lines: Line[]): Entry[] => [
    { id: 'sale', entry_date: '2026-04-22', lines: GAIN, status: 'reversed' },
    { id: 'storno', entry_date: '2026-04-22', lines: undo(GAIN), reverses_id: 'sale' },
    { id: 'rattelse', entry_date: '2026-04-22', lines, correction_of_id: 'sale' },
  ]

  it('keeps warning about the gain on 3973 when a rättelse made the sale momsfri', async () => {
    const declaration = await april(books(rattat(disposalLines(1500, 5000, 'exempt')), [SOLD], [GAIN_ACCOUNT]))
    expect(declaration.rutor.ruta05).toBe(0)
    expect(declaration.revenueAccountsWithoutRuta).toEqual([
      { account_number: '3973', account_name: GAIN_ACCOUNT.account_name, amount: 3500 },
    ])
  })

  it('adds nothing when a rättelse books the moms as that of an uttag', async () => {
    const uttag = [line('2013', 5000, 0), line('2612', 0, 1000), line('1220', 0, 1500), line('3973', 0, 2500)]
    const { rutor } = await april(books(rattat(uttag), [SOLD]))
    expect(rutor).toMatchObject({ ruta05: 0, ruta10: 1000 })
  })

  it('declares the underlag once, in ruta 06, when a rättelse books an uttag on 3401 with its moms on 2611', async () => {
    const uttag = [line('2013', 5000, 0), line('3401', 0, 4000), line('2611', 0, 1000), line('7973', 1500, 0), line('1220', 0, 1500)]
    const { rutor } = await april(books(rattat(uttag), [SOLD]))
    expect(rutor).toMatchObject({ ruta05: 0, ruta06: 4000, ruta10: 1000 })
  })

  it('puts the underlag in the base of the sats a rättelse books', async () => {
    const at12 = [line('1930', 5000, 0), line('2621', 0, 535.71), line('1220', 0, 1500), line('3973', 0, 2964.29)]
    const declaration = await april(books(rattat(at12), [SOLD]))
    expect(declaration.rutor).toMatchObject({ ruta05: 4464.25, ruta10: 0, ruta11: 535.71 })
    expect(declaration.breakdown.invoices).toMatchObject({ base25: 0, base12: 4464.25 })
  })

  it('splits the underlag per sats when a rättelse books two', async () => {
    // 1 000 kr at 25 %, and 2 000 kr at 12 % written out on 3002.
    const mixed = [line('1930', 3490, 0), line('2611', 0, 250), line('2621', 0, 240), line('3002', 0, 2000), line('7973', 500, 0), line('1220', 0, 1500)]
    const declaration = await april(books(rattat(mixed), [SOLD]))
    expect(declaration.rutor).toMatchObject({ ruta05: 3000, ruta10: 250, ruta11: 240 })
    expect(declaration.breakdown.invoices).toMatchObject({ base25: 1000, base12: 2000, base6: 0 })
  })

  it.each([[1000, 2000], [4000, 1000]])('takes an uttag at another sats off that sats, not off the sale (%i and %i kr)', async (price, uttag) => {
    const both = [line('2611', 0, price * 0.25), line('2621', 0, uttag * 0.12), line('3402', 0, uttag), line('1930', price * 1.25 + uttag * 1.12, 0), line('7973', 1500 - price, 0), line('1220', 0, 1500)]
    const declaration = await april(books(rattat(both), [SOLD]))
    expect(declaration.rutor).toMatchObject({ ruta05: price, ruta06: uttag })
    expect(declaration.breakdown.invoices).toMatchObject({ base25: price, base12: 0, base6: 0 })
  })

  it('leaves a price that a rättelse put on 3001 without moms in ruta 05, where the check finds it', async () => {
    const noMoms = [line('1930', 4000, 0), line('3001', 0, 4000), line('7973', 1500, 0), line('1220', 0, 1500)]
    const { rutor } = await april(books(rattat(noMoms), [SOLD]))
    expect(rutor).toMatchObject({ ruta05: 4000, ruta10: 0 })
    expect(runVatDeclarationChecks(rutor).map((f) => f.code)).toEqual(['TAXABLE_SALES_WITHOUT_OUTPUT'])
  })

  it('leaves the split at 0 when the underlag is in ruta 06', async () => {
    const uttag = [line('2013', 5000, 0), line('3401', 0, 4000), line('2611', 0, 1000), line('7973', 1500, 0), line('1220', 0, 1500)]
    const declaration = await april(books(rattat(uttag), [SOLD]))
    expect(declaration.breakdown.invoices).toMatchObject({ base25: 0, base12: 0, base6: 0 })
  })

  it('does not declare the gain twice when 3973 has a momskod for momsfri försäljning', async () => {
    const chart = [{ ...GAIN_ACCOUNT, default_vat_rate: 0, default_vat_treatment: 'exempt' }]
    const { rutor } = await april(books([{ id: 'sale', entry_date: '2026-04-22', lines: GAIN }], [SOLD], chart))
    expect(rutor).toMatchObject({ ruta05: 0, ruta42: 2500 })
    expect(runVatDeclarationChecks(rutor).map((f) => f.code)).toEqual(['OUTPUT_VAT_WITHOUT_SALES_BASE'])
  })
})

describe('calculateVatDeclaration with a sold asset beside verifikat that are not its own', () => {
  // The register's sale is 4 000 kr and 1 000 kr moms. Every other verifikat is
  // read as in books with no sold asset, also on the gain and loss accounts.
  const LOSS = disposalLines(4100, 5000)
  const sale: Entry = { id: 'sale', entry_date: '2026-04-22', lines: LOSS }
  const momsfri = [
    { id: 'momsfri', entry_date: '2026-04-03', lines: [line('1930', 50000, 0), line('3001', 0, 50000)] },
    { id: 'momsfri-moved', entry_date: '2026-04-04', lines: [line('3001', 50000, 0), line('3973', 0, 50000)] },
  ]
  const bokslut = [line('3001', 100000, 0), line('7973', 0, 100), line('2099', 0, 99900)]

  it.each<[string, Entry[]]>([
    ['a momsfri sale moved from 3001 to 3973', momsfri],
    ['a bokslut that was reopened', [
      { id: 'bokslut', entry_date: '2026-04-30', lines: bokslut, status: 'reversed' },
      { id: 'reopened', entry_date: '2026-04-30', lines: undo(bokslut), reverses_id: 'bokslut' },
    ]],
    ['a month in one verifikat with a scrapped asset in it', [
      { id: 'month', entry_date: '2026-04-30', lines: [line('1930', 500000, 0), line('3002', 0, 446520), line('2621', 0, 53480), line('7973', 500, 0), line('1220', 0, 500)] },
    ]],
    ['a sale outside the register', [
      { id: 'outside', entry_date: '2026-04-10', lines: [line('1930', 12500, 0), line('2611', 0, 2500), line('3973', 0, 10000)] },
    ]],
  ])('adds its price and nothing else beside %s', async (_case, others) => {
    const without = (await april(books(others, []))).rutor
    const { rutor } = await april(books([sale, ...others], [SOLD]))
    expect(rutor).toEqual({ ...without, ruta05: without.ruta05 + 4000, ruta10: without.ruta10 + 1000, ruta49: without.ruta49 + 1000 })
  })

  it('declares a price twice that a verifikat of its own also put on 3001, and says so', async () => {
    const byHand = { id: 'by-hand', entry_date: '2026-04-30', lines: [line('7973', 4000, 0), line('3001', 0, 4000)] }
    const { rutor } = await april(books([sale, byHand], [SOLD]))
    expect(rutor).toMatchObject({ ruta05: 8000, ruta10: 1000 })
    expect(runVatDeclarationChecks(rutor).map((f) => f.code)).toEqual(['SALES_OUTPUT_VAT_SHORTFALL'])
  })

  describe('and other sales large enough to hide a price declared twice', () => {
    const big: Entry = { id: 'big', entry_date: '2026-04-05', lines: [line('1510', 1250000, 0), line('3001', 0, 1000000), line('2611', 0, 250000)] }
    const DUPLICATE = [line('7973', 4000, 0), line('3001', 0, 4000)]
    const withByHand = async (byHand: Pick<Entry, 'lines' | 'status' | 'source_type'>, decided: Decided = {}, storno?: string) => {
      const entries: Entry[] = [sale, big, { id: 'by-hand', entry_date: '2026-04-30', ...byHand }]
      if (storno) entries.push({ id: 'by-hand-back', entry_date: storno, lines: undo(byHand.lines), reverses_id: 'by-hand' })
      const { rutor, assetSalesBookedTwice } = await april(books(entries, [SOLD], [], decided))
      return { rutor, assetSalesBookedTwice, findings: runVatDeclarationChecks(rutor, undefined, { assetSalesBookedTwice }) }
    }

    it('names the verifikat that put the price on 3001 as well', async () => {
      const { rutor, assetSalesBookedTwice, findings } = await withByHand({ lines: DUPLICATE })
      expect(rutor).toMatchObject({ ruta05: 1008000, ruta10: 251000 })
      expect(assetSalesBookedTwice).toEqual([{ voucher: 'A3', amount: 4000 }])
      expect(findings.map((f) => [f.code, f.status])).toEqual([['SALES_OUTPUT_VAT_SHORTFALL', 'WARNING']])
      expect(findings[0].message).toContain('A3')
    })

    it('says that it could not be checked when the verifikat cannot be read', async () => {
      const client = books([sale, big, { id: 'by-hand', entry_date: '2026-04-30', lines: DUPLICATE }], [SOLD])
      const answer = client.rpc.bind(client) as unknown as (name: string, args: { p_accounts?: string[] }) => unknown
      // This read alone asks for the försäljningskonton.
      const unread = (name: string, args: { p_accounts?: string[] }) =>
        name === 'get_entries_with_account_lines' && args.p_accounts?.includes('3001')
          ? Promise.resolve({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
          : answer(name, args)
      const { rutor, assetSalesBookedTwice } = await april({ from: client.from, rpc: unread } as unknown as SupabaseClient)
      const findings = runVatDeclarationChecks(rutor, undefined, { assetSalesBookedTwice })

      expect(rutor).toMatchObject({ ruta05: 1008000, ruta10: 251000 })
      expect(findings.map((f) => [f.code, f.status])).toEqual([['SALES_OUTPUT_VAT_SHORTFALL', 'WARNING']])
      expect(findings[0].message).toContain('kunde inte kontrolleras')
    })

    it('still names it when a rättelse has changed the price since', async () => {
      const entries: Entry[] = [
        { ...sale, status: 'reversed' },
        { id: 'storno', entry_date: '2026-04-23', lines: undo(LOSS), reverses_id: 'sale' },
        { id: 'rattelse', entry_date: '2026-04-23', lines: [line('1930', 7500, 0), line('2611', 0, 1500), line('1220', 0, 4100), line('3973', 0, 1900)], correction_of_id: 'sale' },
        big,
        { id: 'by-hand', entry_date: '2026-04-30', lines: [line('7973', 4000, 0), line('3001', 0, 4000)] },
      ]
      const { rutor, assetSalesBookedTwice } = await april(books(entries, [SOLD]))
      expect(rutor).toMatchObject({ ruta05: 1010000, ruta10: 251500 })
      expect(assetSalesBookedTwice).toEqual([{ voucher: 'A5', amount: 4000 }])
    })

    it('says nothing when the sale itself is taken back in the period', async () => {
      const storno: Entry = { id: 'storno', entry_date: '2026-04-23', lines: undo(LOSS), reverses_id: 'sale' }
      const byHand: Entry = { id: 'by-hand', entry_date: '2026-04-30', lines: [line('1930', 4000, 0), line('3001', 0, 4000)] }
      const declaration = await april(books([{ ...sale, status: 'reversed' }, storno, big, byHand], [SOLD]))
      expect(declaration.rutor).toMatchObject({ ruta05: 1004000, ruta10: 250000 })
      expect(declaration.assetSalesBookedTwice).toBeUndefined()
    })

    it.each<[string, Pick<Entry, 'lines' | 'status'>]>([
      ['an invoice of the same amount with its moms', { lines: [line('1510', 5000, 0), line('3001', 0, 4000), line('2611', 0, 1000)] }],
      ['another amount', { lines: [line('7973', 3900, 0), line('3001', 0, 3900)] }],
      ['the amount on an account outside ruta 05', { lines: [line('1510', 4000, 0), line('3004', 0, 4000)] }],
    ])('says nothing about %s', async (_case, byHand) => {
      const { assetSalesBookedTwice, findings } = await withByHand(byHand)
      expect(assetSalesBookedTwice).toBeUndefined()
      expect(findings).toEqual([])
    })

    it.each<[string, Pick<Entry, 'lines' | 'status' | 'source_type'>, Decided, string?]>([
      ['a verifikat that is reversed in the period', { lines: DUPLICATE, status: 'reversed' }, {}, '2026-04-30'],
      ['a verifikat shaped as a momsredovisning', { lines: [line('2650', 4000, 0), line('3001', 0, 4000)] }, { settlementShaped: ['by-hand'] }],
      ['a tagged momsredovisning', { lines: DUPLICATE, source_type: 'vat_settlement' }, {}],
      ['a month of a periodiserad invoice', { lines: [line('2990', 4000, 0), line('3001', 0, 4000)] }, { deferral: ['by-hand'] }],
    ])('says nothing about %s, which the rutor do not count', async (_case, byHand, decided, storno) => {
      const { assetSalesBookedTwice, findings } = await withByHand(byHand, decided, storno)
      expect(assetSalesBookedTwice).toBeUndefined()
      expect(findings).toEqual([])
    })

    // A storno moved out of a locked period leaves its original posted.
    it.each(['reversed', 'posted'])('names a verifikat (%s) that is reversed only in a later period, which this one still counts', async (status) => {
      const { rutor, assetSalesBookedTwice, findings } = await withByHand({ lines: DUPLICATE, status }, {}, '2026-05-02')
      expect(rutor.ruta05).toBe(1008000)
      expect(assetSalesBookedTwice).toEqual([{ voucher: 'A3', amount: 4000, reversedElsewhere: true }])
      expect(findings.map((f) => f.code)).toEqual(['SALES_OUTPUT_VAT_SHORTFALL'])
      expect(findings[0].message).toContain('Redan vänt, men i en annan period, så beloppet räknas med i den här: A3.')
      expect(findings[0].message).not.toContain('vänd den bokningen')
    })

    // The gain is 2 500 kr on a coded 3973, so the register adds 1 500 of the 4 000 kr.
    it.each([[4000, 'the whole price'], [1500, 'what the gain left out']])('names a verifikat of %i kr, %s, when 3973 has a momskod', async (amount) => {
      const chart = [{ ...GAIN_ACCOUNT, default_vat_rate: 0.25, default_vat_treatment: 'standard_25' }]
      const entries: Entry[] = [
        { ...sale, lines: disposalLines(1500, 5000) },
        big,
        { id: 'by-hand', entry_date: '2026-04-30', lines: [line('7973', amount, 0), line('3001', 0, amount)] },
      ]
      const { rutor, assetSalesBookedTwice } = await april(books(entries, [SOLD], chart))
      expect(rutor.ruta05).toBe(1004000 + amount)
      expect(assetSalesBookedTwice).toEqual([{ voucher: 'A3', amount }])
    })
  })

  it('follows a storno of a storno, each in its own period', async () => {
    const entries: Entry[] = [
      { ...sale, status: 'reversed' },
      { id: 'back', entry_date: '2026-05-02', lines: undo(LOSS), reverses_id: 'sale', status: 'reversed' },
      { id: 'again', entry_date: '2026-06-02', lines: LOSS, reverses_id: 'back' },
    ]
    const client = books(entries, [SOLD])
    expect((await april(client)).rutor).toMatchObject({ ruta05: 4000, ruta10: 1000 })
    expect((await may(client)).rutor).toMatchObject({ ruta05: -4000, ruta10: -1000 })
    expect((await calculateVatDeclaration(client, COMPANY, 'monthly', 2026, 6)).rutor).toMatchObject({ ruta05: 4000, ruta10: 1000 })
  })
})

describe('calculateVatDeclaration with a sale recorded at 12 %', () => {
  it('puts the price in ruta 05 and in the 12 % base', async () => {
    const lines = [line('1930', 5600, 0), line('2621', 0, 600), line('1220', 0, 5200), line('7973', 200, 0)]
    const sold = { ...SOLD, disposed_proceeds: 5600, disposed_proceeds_vat: 600, disposed_vat_treatment: 'reduced_12' }
    const declaration = await april(books([{ id: 'sale', entry_date: '2026-04-22', lines }], [sold]))
    expect(declaration.rutor.ruta11).toBe(600)
    expect(declaration.rutor.ruta05).toBe(5000)
    expect(declaration.breakdown.invoices).toMatchObject({ base25: 0, base12: 5000 })
  })
})

describe('assetSaleUnderlag', () => {
  const sales = new Map([['sale', { price: 800.01, moms: 200, base: 'base25' as const }]])

  it('gives the recorded price to the öre when the moms was rounded', () => {
    expect(assetSaleUnderlag('sale', [line('1930', 1000.01, 0), line('2611', 0, 200)], sales)).toBe(800.01)
    expect(assetSaleUnderlag('sale', [line('1930', 0, 1000.01), line('2611', 200, 0)], sales)).toBe(-800.01)
  })

  it('reads another price or another sats off the moms the verifikat books', () => {
    expect(assetSaleUnderlag('sale', [line('1930', 1500, 0), line('2611', 0, 300)], sales)).toBe(1200)
    expect(assetSaleUnderlag('sale', [line('1930', 1120, 0), line('2621', 0, 120)], sales)).toBe(1000)
    // The same kronor of moms at another sats is another underlag.
    expect(assetSaleUnderlag('sale', [line('1930', 1866.67, 0), line('2621', 0, 200)], sales)).toBe(1666.67)
  })

  it('is 0 for a verifikat that sells no asset, whatever moms it books', () => {
    expect(assetSaleUnderlag('other', [line('2611', 0, 200)], sales)).toBe(0)
  })

  it('is 0 when a rättelse wrote the sale out on 3001 in the same verifikat', () => {
    expect(assetSaleUnderlag('sale', [line('2611', 0, 200), line('3001', 0, 800.01), line('3973', 800.01, 0)], sales)).toBe(0)
  })

  it('is 0 when the verifikat is read as a momsredovisning (a line on 2650)', () => {
    expect(assetSaleUnderlag('sale', [line('2650', 1000.01, 0), line('2611', 0, 200)], sales)).toBe(0)
  })
})
