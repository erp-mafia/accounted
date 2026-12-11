/**
 * gnubok_vat_close_check against the periodisk sammanställning (crm#1362).
 *
 * The reported case: a quarterly filer with one EU service sale in ruta 39
 * that no invoice names a buyer for (a bank-booked sale corrected onto 3308).
 * The PS reported it, yet the close check answered ready_to_close with no
 * finding at all, because it never read the PS. It now reads the PS's own
 * UNATTRIBUTED_EU_SALE findings for the momsperiod, with the PS's severity:
 * ruta 35/38 block, ruta 39 warns.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/reconciliation/bank-reconciliation', () => ({
  getReconciliationStatus: vi.fn(async () => ({
    is_reconciled: true,
    difference: 0,
    unmatched_transaction_count: 0,
    unmatched_gl_line_count: 0,
  })),
}))

const findEuSaleFindings = vi.hoisted(() => vi.fn())
vi.mock('@/lib/reports/periodisk-sammanstallning', async (orig) => ({
  ...(await orig<typeof import('@/lib/reports/periodisk-sammanstallning')>()),
  findEuSaleFindings,
}))

import { computeVatCloseCheck, INVALID_BUYER_VAT_NUMBER_HINT, UNATTRIBUTED_EU_SALE_HINT } from '@/lib/reports/vat-close-check'
import type { PsWarning } from '@/lib/reports/periodisk-sammanstallning'

type Totals = Array<{ account_number: string; debit: number; credit: number }>

function mockSupabase(settings: Record<string, unknown>, totals: Totals) {
  const makeChain = (rows: unknown[]): Record<string, unknown> => {
    const chain: Record<string, unknown> = {}
    const settled = { data: rows, error: null, count: rows.length }
    chain.range = () => settled
    chain.single = async () => ({ data: rows[0] ?? null, error: null })
    chain.maybeSingle = async () => ({ data: rows[0] ?? null, error: null })
    chain.then = (resolve: (v: unknown) => void) => resolve(settled)
    for (const m of [
      'order', 'lte', 'gte', 'neq', 'in', 'eq', 'is', 'select',
      'limit', 'contains', 'filter', 'not', 'or',
    ]) {
      chain[m] = () => chain
    }
    return chain
  }
  return {
    from: (table: string) => {
      if (table === 'company_settings') return makeChain([settings])
      if (table === 'fiscal_periods') return makeChain([{ period_start: '2025-10-01', period_end: '2026-09-30' }])
      return makeChain([])
    },
    rpc: (fn: string) => {
      if (fn === 'get_vat_declaration_totals') {
        return Promise.resolve({
          data: { totals, settlement_shaped_entries: [], source_type_counts: {} },
          error: null,
        })
      }
      if (fn === 'verifikat_without_documents') {
        return Promise.resolve({ data: { ok: true, total_count: 0, verifikat: [] }, error: null })
      }
      return makeChain([])
    },
  } as never
}

const QUARTERLY = { moms_period: 'quarterly', vat_taxable_base_over_40m: false, entity_type: 'enskild_firma' }
const Q3 = { period_type: 'quarterly', year: 2026, period: 3 }
const EU_SERVICE_SALE: Totals = [{ account_number: '3308', debit: 0, credit: 1501.71 }]
const EU_GOODS_SALES: Totals = [{ account_number: '3108', debit: 0, credit: 7000 }]

function sale(level: PsWarning['level'], journalEntryId: string, amount: number, message: string): PsWarning {
  return { level, code: 'UNATTRIBUTED_EU_SALE', journalEntryId, amount, message }
}

/** The PS's finding on a customer card whose VAT number cannot be right. */
function badNumber(customerId: string, customerName: string): PsWarning {
  return {
    level: 'error',
    code: 'INVALID_VAT_NUMBER',
    customerId,
    customerName,
    message: `Kund "${customerName}" har VAT-nummer "DE12345678", som inte kan stämma: det ska vara DE följt av 9 siffror.`,
    messageEn: `Customer "${customerName}" has VAT number "DE12345678", which cannot be right: it should be DE followed by 9 digits.`,
  }
}

beforeEach(() => {
  findEuSaleFindings.mockReset()
})

describe('gnubok_vat_close_check: EU sales the periodisk sammanställning has no buyer for (crm#1362)', () => {
  it('the reported case: a ruta 39 sale without a buyer is a warning, and the summary says so', async () => {
    const message = 'Verifikat A210 (2026-07-22) bokför 1 501,71 kr på konto 3308 (ruta 39) utan någon köpare med VAT-nummer, så sammanställningen kan vara ofullständig.'
    findEuSaleFindings.mockResolvedValue([sale('warning', 'je-a210', 1501.71, message)])
    const supabase = mockSupabase(QUARTERLY, EU_SERVICE_SALE)

    const result = await computeVatCloseCheck(Q3, 'company-1', supabase)

    // Read for exactly the momsperiod the declaration was computed for.
    expect(findEuSaleFindings).toHaveBeenCalledWith(supabase, 'company-1', '2026-07-01', '2026-09-30')
    const finding = result.blockers.find((b) => b.kind === 'unattributed_eu_sale')
    expect(finding).toEqual({
      kind: 'unattributed_eu_sale',
      severity: 'medium',
      count: 1,
      message,
      hint: UNATTRIBUTED_EU_SALE_HINT,
      eu_sales: [{ journal_entry_id: 'je-a210', amount: 1501.71, message }],
    })
    // A service is owed a PS row only when the buyer has a VAT number and it
    // is taxed in the buyer's country: the close is not stopped...
    expect(result.ready_to_close).toBe(true)
    // ...but "klart" no longer reads as "nothing for the PS".
    expect(result.summary).toContain('Periodisk sammanställning: 1 EU-försäljning i ruta 39 saknar köpare.')
  })

  it('ruta 35/38 sales without a buyer block the close, summed in one finding with every verifikat listed', async () => {
    findEuSaleFindings.mockResolvedValue([
      sale('error', 'je-a9', 2500, 'Verifikat A9 ...'),
      sale('error', 'je-a10', 4500, 'Verifikat A10 ...'),
    ])

    const result = await computeVatCloseCheck(
      { period_type: 'monthly', year: 2026, period: 9 },
      'company-1',
      mockSupabase({ ...QUARTERLY, moms_period: 'monthly' }, EU_GOODS_SALES),
    )

    const finding = result.blockers.find((b) => b.kind === 'unattributed_eu_sale')
    expect(finding).toMatchObject({ severity: 'high', count: 2 })
    expect(finding?.message).toContain('2 verifikat bokför EU-försäljning av varor eller trepartshandel (ruta 35/38)')
    expect(finding?.message).toMatch(/sammanlagt 7\s000\s*kr/)
    expect(finding?.message).toContain('ska alltid redovisas per köpare')
    expect(finding?.eu_sales?.map((s) => s.journal_entry_id)).toEqual(['je-a9', 'je-a10'])
    expect(result.ready_to_close).toBe(false)
    expect(result.summary).not.toContain('Klart för stängning')
  })

  it('a period with no EU sales in rutor 35/38/39 does not read the PS', async () => {
    const result = await computeVatCloseCheck(
      Q3,
      'company-1',
      mockSupabase(QUARTERLY, [{ account_number: '3001', debit: 0, credit: 1000 }, { account_number: '2611', debit: 0, credit: 250 }]),
    )

    expect(findEuSaleFindings).not.toHaveBeenCalled()
    expect(result.blockers.find((b) => b.kind === 'unattributed_eu_sale')).toBeUndefined()
  })

  it('every EU sale filed under a buyer: no finding', async () => {
    findEuSaleFindings.mockResolvedValue([])

    const result = await computeVatCloseCheck(Q3, 'company-1', mockSupabase(QUARTERLY, EU_SERVICE_SALE))

    expect(findEuSaleFindings).toHaveBeenCalledTimes(1)
    expect(result.blockers.find((b) => b.kind === 'unattributed_eu_sale')).toBeUndefined()
    expect(result.summary).not.toContain('Periodisk sammanställning')
  })

  it('a buyer whose VAT number cannot be right is named in both languages, and does not hold back the momsdeklaration', async () => {
    const finding = badNumber('cust-x', 'Köpare X')
    findEuSaleFindings.mockResolvedValue([finding])

    const result = await computeVatCloseCheck(Q3, 'company-1', mockSupabase(QUARTERLY, EU_GOODS_SALES))

    expect(result.blockers.find((b) => b.kind === 'invalid_buyer_vat_number')).toEqual({
      kind: 'invalid_buyer_vat_number',
      severity: 'medium',
      count: 1,
      // The PS's own words: the card, the number and what it should be.
      message: finding.message,
      hint: INVALID_BUYER_VAT_NUMBER_HINT,
      customers: [{ customer_id: 'cust-x', customer_name: 'Köpare X', message: finding.message, message_en: finding.messageEn }],
    })
    // It has a buyer, so it is not counted as a sale without one.
    expect(result.blockers.find((b) => b.kind === 'unattributed_eu_sale')).toBeUndefined()
    // The momsdeklaration is a filing of its own...
    expect(result.ready_to_close).toBe(true)
    // ...but "klart" does not read as "nothing for the PS".
    expect(result.summary).toContain('Periodisk sammanställning: 1 kund har ett VAT-nummer som inte kan stämma.')
  })

  it('several such buyers are one finding naming them all, beside a sale without a buyer', async () => {
    findEuSaleFindings.mockResolvedValue([
      sale('warning', 'je-a210', 1501.71, 'Verifikat A210 ...'),
      badNumber('cust-x', 'Köpare X'),
      badNumber('cust-y', 'Köpare Y'),
    ])

    const result = await computeVatCloseCheck(Q3, 'company-1', mockSupabase(QUARTERLY, EU_SERVICE_SALE))

    const finding = result.blockers.find((b) => b.kind === 'invalid_buyer_vat_number')
    expect(finding).toMatchObject({ severity: 'medium', count: 2 })
    expect(finding?.message).toBe(
      '2 kunder med EU-försäljning i perioden har ett VAT-nummer som inte kan stämma: Köpare X, Köpare Y. ' +
      'Gå igenom dem innan periodisk sammanställning lämnas.',
    )
    expect(finding?.customers?.map((c) => c.customer_id)).toEqual(['cust-x', 'cust-y'])
    expect(result.blockers.find((b) => b.kind === 'unattributed_eu_sale')).toMatchObject({ severity: 'medium', count: 1 })
    expect(result.summary).toContain('1 EU-försäljning i ruta 39 saknar köpare.')
    expect(result.summary).toContain('2 kunder har ett VAT-nummer som inte kan stämma.')
  })

  it('a failed PS read is said, never read as "every sale has a buyer"', async () => {
    findEuSaleFindings.mockRejectedValue(new Error('get_vat_ruta_source_lines failed: boom'))

    const result = await computeVatCloseCheck(Q3, 'company-1', mockSupabase(QUARTERLY, EU_SERVICE_SALE))

    const finding = result.blockers.find((b) => b.kind === 'unattributed_eu_sale')
    expect(finding).toMatchObject({ severity: 'medium', count: 0 })
    expect(result.blockers.find((b) => b.kind === 'invalid_buyer_vat_number')).toBeUndefined()
    expect(finding?.message).toContain('kunde inte stämmas av mot rutorna 35, 38 och 39')
    expect(result.ready_to_close).toBe(true)
    expect(result.summary).toContain('Periodisk sammanställning kunde inte stämmas av.')
  })
})
