/**
 * Ruta 07 under vinstmarginalbeskattning on the BAS accounts: the
 * beskattningsunderlag is the balance of 3211 less the balance of 4211
 * (Skatteverket, Handledning för mervärdesskatt 2014, avsnitt 42.3.2), and the
 * negative-margin pair 3212/4212 reaches no ruta. The figures are the
 * handbook's own examples and invented round numbers.
 */
import { describe, it, expect } from 'vitest'
import { dynamicVatAccountsFromRows, type DynamicVatAccountRow } from '../vat-revenue-accounts'
import { rutorFromTotals, vmbOutputVatByRate } from '../vat-declaration'
import { passedVatDeclarationChecks, runVatDeclarationChecks } from '../vat-declaration-checks'
import { rutorChangeOfLines } from '@/lib/vat/voucher-vat-impact'
import { fortnoxVatCodeToTreatment } from '@/lib/providers/fortnox/vat-codes'
import { spirisVatTreatment } from '@/lib/import/source-chart/spiris-vat-codes'

function row(
  account_number: string,
  account_name: string,
  default_vat_treatment: string | null = null,
): DynamicVatAccountRow {
  return {
    account_number,
    account_name,
    account_class: Number(account_number.charAt(0)),
    default_vat_rate: null,
    default_vat_treatment,
    vat_box: null,
  }
}

type Totals = Map<string, { debit: number; credit: number }>

function totalsOf(lines: Array<[string, number, number]>): Totals {
  const totals: Totals = new Map()
  for (const [account, debit, credit] of lines) {
    const t = totals.get(account) ?? { debit: 0, credit: 0 }
    totals.set(account, { debit: t.debit + debit, credit: t.credit + credit })
  }
  return totals
}

/** The BAS VMB accounts as a Fortnox chart arrives: VMB momskod on 3200, 3211 and 3212, none on class 4. */
const BAS_VMB_CHART = [
  row('3200', 'Försäljning VMB och omvänd moms', 'vmb'),
  row('3211', 'Försäljning positiv VMB 25 %', 'vmb'),
  row('3212', 'Försäljning negativ VMB 25 %', 'vmb'),
  row('4211', 'Sålda varor positiv VMB 25 %'),
  row('4212', 'Sålda varor negativ VMB 25 %'),
]

describe('ruta 07 is the margin less its moms', () => {
  it('reads 4211 into ruta 07 beside a 3211 with the VMB momskod, on the credit side', () => {
    const dynamic = dynamicVatAccountsFromRows(BAS_VMB_CHART)
    expect(dynamic.mappingByAccount.get('3211')).toEqual({ box: 'ruta07', side: 'credit' })
    expect(dynamic.mappingByAccount.get('4211')).toEqual({ box: 'ruta07', side: 'credit' })
    expect(dynamic.accounts).toContain('4211')
  })

  it('files the handbook example: sold for 80 000, bought for 70 000, underlag 8 000', () => {
    const dynamic = dynamicVatAccountsFromRows(BAS_VMB_CHART)
    const totals = totalsOf([
      ['1910', 80_000, 0],
      ['3211', 0, 80_000],
      // The moms on the 10 000 margin: 25 % of 8 000.
      ['3211', 2_000, 0],
      ['2616', 0, 2_000],
      // The purchase price moves from the VMB stock to the cost of sold goods.
      ['4211', 70_000, 0],
      ['1465', 0, 70_000],
    ])
    const rutor = rutorFromTotals(totals, dynamic)
    expect(rutor.ruta07).toBe(8_000)
    expect(rutor.ruta10).toBe(2_000)
    expect(rutor.ruta49).toBe(2_000)
  })

  it('files 2 400 for a sale of 8 000 with 600 moms and 5 000 purchase price, not 7 400', () => {
    const dynamic = dynamicVatAccountsFromRows(BAS_VMB_CHART)
    const totals = totalsOf([
      ['3211', 0, 8_000],
      ['3211', 600, 0],
      ['2616', 0, 600],
      ['4211', 5_000, 0],
    ])
    expect(rutorFromTotals(totals, dynamic).ruta07).toBe(2_400)
  })

  it('leaves a sale at a loss out of every ruta: 3212 and 4212 reach no ruta, VMB momskod or not', () => {
    const dynamic = dynamicVatAccountsFromRows(BAS_VMB_CHART)
    expect(dynamic.mappingByAccount.has('3212')).toBe(false)
    expect(dynamic.mappingByAccount.has('4212')).toBe(false)
    // Classified by the company (VMB momskod), so no warning asks for a momskod.
    expect(dynamic.explicitAccounts.has('3212')).toBe(true)
    expect(dynamic.unconfiguredRevenueAccounts.has('3212')).toBe(false)
    const rutor = rutorFromTotals(
      totalsOf([
        ['3212', 0, 60_000],
        ['4212', 70_000, 0],
      ]),
      dynamic,
    )
    expect(rutor.ruta07).toBe(0)
  })

  it('does not set a loss off against a gain in the same period', () => {
    const dynamic = dynamicVatAccountsFromRows(BAS_VMB_CHART)
    const rutor = rutorFromTotals(
      totalsOf([
        ['3211', 2_000, 80_000],
        ['2616', 0, 2_000],
        ['4211', 70_000, 0],
        ['3212', 0, 60_000],
        ['4212', 70_000, 0],
      ]),
      dynamic,
    )
    expect(rutor.ruta07).toBe(8_000)
  })

  it('reads no 4211 when 3211 has no VMB momskod', () => {
    const dynamic = dynamicVatAccountsFromRows([
      row('3211', 'Försäljning positiv VMB 25 %'),
      row('4211', 'Sålda varor positiv VMB 25 %'),
    ])
    expect(dynamic.mappingByAccount.has('3211')).toBe(false)
    expect(dynamic.mappingByAccount.has('4211')).toBe(false)
  })

  it('keeps a momskod the company set on 4211 itself', () => {
    const dynamic = dynamicVatAccountsFromRows([
      row('3211', 'Försäljning positiv VMB 25 %', 'vmb'),
      row('4211', 'Inköp tjänster EU', 'reverse_charge_eu_services'),
    ])
    expect(dynamic.mappingByAccount.get('4211')).toEqual({ box: 'ruta21', side: 'debit' })
  })

  it('brings no cost account for a VMB account BAS pairs with none', () => {
    const dynamic = dynamicVatAccountsFromRows([
      row('3020', 'Försäljning begagnade varor', 'vmb'),
      row('4010', 'Inköp handelsvaror'),
    ])
    expect(dynamic.mappingByAccount.get('3020')).toEqual({ box: 'ruta07', side: 'credit' })
    expect(dynamic.mappingByAccount.has('4010')).toBe(false)
    expect(rutorFromTotals(totalsOf([['3020', 0, 12_000], ['4010', 9_000, 0]]), dynamic).ruta07).toBe(12_000)
  })

  it('moves a filed period by the same margin, one verifikat at a time', () => {
    const dynamic = dynamicVatAccountsFromRows(BAS_VMB_CHART)
    const sale = [
      { account_number: '1910', debit_amount: 80_000, credit_amount: 0 },
      { account_number: '3211', debit_amount: 0, credit_amount: 80_000 },
      { account_number: '3211', debit_amount: 2_000, credit_amount: 0 },
      { account_number: '2616', debit_amount: 0, credit_amount: 2_000 },
    ]
    const costTransfer = [
      { account_number: '4211', debit_amount: 70_000, credit_amount: 0 },
      { account_number: '1465', debit_amount: 0, credit_amount: 70_000 },
    ]
    expect(rutorChangeOfLines(sale, dynamic)).toEqual({ ruta07: 78_000, ruta10: 2_000, ruta49: 2_000 })
    expect(rutorChangeOfLines(costTransfer, dynamic)).toEqual({ ruta07: -70_000 })
  })
})

describe('VMB_BASE_VAT_MISMATCH: ruta 07 against the VMB moms', () => {
  const dynamic = dynamicVatAccountsFromRows(BAS_VMB_CHART)

  function checksOf(lines: Array<[string, number, number]>) {
    const totals = totalsOf(lines)
    const rutor = rutorFromTotals(totals, dynamic)
    const vmb = vmbOutputVatByRate(totals, dynamic)
    return { rutor, vmb, findings: runVatDeclarationChecks(rutor, undefined, { vmbOutputVatByRate: vmb }) }
  }

  it('stays silent when ruta 07 is the underlag the VMB moms was computed on', () => {
    const { rutor, vmb, findings } = checksOf([
      ['3211', 2_000, 80_000],
      ['2616', 0, 2_000],
      ['4211', 70_000, 0],
    ])
    expect(vmb).toEqual({ r25: 2_000, r12: 0, r6: 0 })
    expect(findings.map((f) => f.code)).not.toContain('VMB_BASE_VAT_MISMATCH')
    expect(passedVatDeclarationChecks(rutor, findings, { ledger: false, rcBasisScanned: false })).toContain('sales')
  })

  it('warns when the purchase price never reached 4211, so ruta 07 holds the sales price', () => {
    const { findings } = checksOf([
      ['3211', 2_000, 80_000],
      ['2616', 0, 2_000],
      ['4010', 70_000, 0],
    ])
    const finding = findings.find((f) => f.code === 'VMB_BASE_VAT_MISMATCH')
    expect(finding?.status).toBe('WARNING')
    expect(finding?.message).toMatch(/ruta 07 \(78\s000 kr\)/)
    expect(finding?.message).toMatch(/cirka 8\s000 kr/)
    expect(finding?.rutor).toEqual(['ruta07', 'ruta10', 'ruta11', 'ruta12'])
  })

  it('names the ordinary-sale case when ruta 07 has an underlag and no VMB moms exists', () => {
    const vmbTagged = dynamicVatAccountsFromRows([row('3020', 'Försäljning varor', 'vmb')])
    const totals = totalsOf([
      ['3020', 0, 12_000],
      ['2611', 0, 3_000],
    ])
    const rutor = rutorFromTotals(totals, vmbTagged)
    const findings = runVatDeclarationChecks(rutor, undefined, {
      vmbOutputVatByRate: vmbOutputVatByRate(totals, vmbTagged),
    })
    const finding = findings.find((f) => f.code === 'VMB_BASE_VAT_MISMATCH')
    expect(finding?.message).toContain('ruta 05')
    expect(finding?.message).toContain('2616/2626/2636')
  })

  it('absorbs öre rounding across the rates', () => {
    const { findings } = checksOf([
      ['3211', 333.33, 6_333.33],
      ['2616', 0, 333.33],
      ['4211', 4_666.67, 0],
    ])
    // 6 000 - 4 666.67 = 1 333.33; the moms implies 1 333.32.
    expect(findings.map((f) => f.code)).not.toContain('VMB_BASE_VAT_MISMATCH')
  })

  it('stays silent without the VMB moms (an older response), and without a ruta 07', () => {
    const totals = totalsOf([['3211', 0, 80_000], ['2616', 0, 2_000]])
    const rutor = rutorFromTotals(totals, dynamic)
    expect(runVatDeclarationChecks(rutor).map((f) => f.code)).not.toContain('VMB_BASE_VAT_MISMATCH')
    const noBase = rutorFromTotals(totalsOf([['2616', 0, 2_000]]), dynamic)
    expect(
      runVatDeclarationChecks(noBase, undefined, { vmbOutputVatByRate: { r25: 2_000, r12: 0, r6: 0 } })
        .map((f) => f.code),
    ).not.toContain('VMB_BASE_VAT_MISMATCH')
  })

  it('reads no VMB moms off a 2616 the company routed to another ruta', () => {
    const routed = dynamicVatAccountsFromRows([
      ...BAS_VMB_CHART,
      { ...row('2616', 'Utgående moms import 25 %'), account_class: 2, vat_box: '60' },
    ])
    expect(vmbOutputVatByRate(totalsOf([['2616', 0, 2_000]]), routed)).toEqual({ r25: 0, r12: 0, r6: 0 })
  })
})

describe('a VMB code on the negative-margin account still translates on import', () => {
  it('Fortnox BVMB and Spiris 07 on 3212 give the VMB momskod, which files no ruta', () => {
    expect(fortnoxVatCodeToTreatment('BVMB', '3212')).toBe('vmb')
    expect(fortnoxVatCodeToTreatment('BVMB', '3211')).toBe('vmb')
    expect(spirisVatTreatment('07', '3212')).toBe('vmb')
  })
})
