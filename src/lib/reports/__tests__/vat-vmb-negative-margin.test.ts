/**
 * MOMS-07. A negative vinstmarginal is declared as 0 in ruta 07: "Beskattnings-
 * underlaget är det belopp som momsen beräknas på. Om vinstmarginalen är
 * negativ skriver du 0 kronor." (Skatteverket, Fylla i momsdeklarationen, Fält
 * 07). The margin left out is shown as VMB_NEGATIVE_MARGIN, and nothing is
 * carried into a later period: ML 2023:200 20 kap. 15 § allows that only at
 * förenklad vinstmarginalbeskattning, which the books do not say.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dynamicVatAccountsFromRows, type DynamicVatAccountRow } from '../vat-revenue-accounts'
import { calculateVatDeclaration, declareVinstmarginal, rutorFromTotals } from '../vat-declaration'
import { passedVatDeclarationChecks, runVatDeclarationChecks } from '../vat-declaration-checks'
import { buildFiledAmounts } from '../vat-manual-filing'
import { vatCheckFingerprint } from '@/lib/vat/check-reviews'

function row(account_number: string, account_name: string, default_vat_treatment: string | null = null): DynamicVatAccountRow {
  return {
    account_number,
    account_name,
    account_class: Number(account_number.charAt(0)),
    default_vat_rate: null,
    default_vat_treatment,
    vat_box: null,
  }
}

const BAS_VMB_CHART = [
  row('3211', 'Försäljning positiv VMB 25 %', 'vmb'),
  row('4211', 'Sålda varor positiv VMB 25 %'),
]

type Totals = Map<string, { debit: number; credit: number }>

function totalsOf(lines: Array<[string, number, number]>): Totals {
  const totals: Totals = new Map()
  for (const [account, debit, credit] of lines) {
    const t = totals.get(account) ?? { debit: 0, credit: 0 }
    totals.set(account, { debit: t.debit + debit, credit: t.credit + credit })
  }
  return totals
}

// The audit's probe: VMB sales of 10 000 on 3211, purchase price of 12 000 on 4211.
const NEGATIVE_PERIOD: Array<[string, number, number]> = [
  ['3211', 0, 10_000],
  ['4211', 12_000, 0],
]

describe('declareVinstmarginal', () => {
  it('declares a negative ruta 07 as 0 and returns the margin it left out', () => {
    const rutor = rutorFromTotals(totalsOf(NEGATIVE_PERIOD), dynamicVatAccountsFromRows(BAS_VMB_CHART))
    expect(rutor.ruta07).toBe(-2_000)

    expect(declareVinstmarginal(rutor)).toBe(-2_000)
    expect(rutor.ruta07).toBe(0)
    // Filed as 0 kronor by every door: the API, the eSKD file and the manual record read these amounts.
    expect(buildFiledAmounts(rutor).amounts.ruta07).toBe(0)
  })

  it('leaves a positive or zero ruta 07 as it is', () => {
    const rutor = rutorFromTotals(
      totalsOf([['3211', 2_000, 80_000], ['2616', 0, 2_000], ['4211', 70_000, 0]]),
      dynamicVatAccountsFromRows(BAS_VMB_CHART),
    )
    expect(declareVinstmarginal(rutor)).toBe(0)
    expect(rutor.ruta07).toBe(8_000)

    const empty = rutorFromTotals(new Map(), dynamicVatAccountsFromRows(BAS_VMB_CHART))
    expect(declareVinstmarginal(empty)).toBe(0)
    expect(empty.ruta07).toBe(0)
  })
})

describe('VMB_NEGATIVE_MARGIN', () => {
  function declared() {
    const rutor = rutorFromTotals(totalsOf(NEGATIVE_PERIOD), dynamicVatAccountsFromRows(BAS_VMB_CHART))
    const negativeVinstmarginal = declareVinstmarginal(rutor)
    return { rutor, negativeVinstmarginal }
  }

  it('warns with the margin left out and why ruta 07 is 0, quoting Fält 07 and ML 20 kap. 15 §', () => {
    const { rutor, negativeVinstmarginal } = declared()
    const findings = runVatDeclarationChecks(rutor, undefined, { negativeVinstmarginal })
    const finding = findings.find((f) => f.code === 'VMB_NEGATIVE_MARGIN')

    expect(finding).toMatchObject({ status: 'WARNING', rutor: ['ruta07'] })
    expect(finding?.message).toMatch(/negativ med 2\s000 kr/)
    expect(finding?.message).toContain('ruta 07 redovisas med 0 kr')
    expect(finding?.detail).toContain('"Beskattningsunderlaget är det belopp som momsen beräknas på. Om vinstmarginalen är negativ skriver du 0 kronor."')
    expect(finding?.detail).toContain('ML 20 kap. 15 §')
    // The sales checks are not listed as passed while it shows.
    expect(passedVatDeclarationChecks(rutor, findings, { ledger: false, rcBasisScanned: false })).not.toContain('sales')
  })

  it('is silent without the figure, for a positive one, and below a whole krona', () => {
    const { rutor } = declared()
    const codes = (negativeVinstmarginal?: number) =>
      runVatDeclarationChecks(rutor, undefined, { negativeVinstmarginal }).map((f) => f.code)
    expect(codes(undefined)).not.toContain('VMB_NEGATIVE_MARGIN')
    expect(codes(0)).not.toContain('VMB_NEGATIVE_MARGIN')
    expect(codes(-0.6)).not.toContain('VMB_NEGATIVE_MARGIN')
    expect(codes(-1)).toContain('VMB_NEGATIVE_MARGIN')
  })

  it('a ruta 07 declared as 0 no longer meets VMB_BASE_VAT_MISMATCH', () => {
    const { rutor, negativeVinstmarginal } = declared()
    const codes = runVatDeclarationChecks(rutor, undefined, {
      negativeVinstmarginal,
      vmbOutputVatByRate: { r25: 0, r12: 0, r6: 0 },
    }).map((f) => f.code)
    expect(codes).not.toContain('VMB_BASE_VAT_MISMATCH')
  })

  it('a review of it holds only while the margin left out is the same', () => {
    const { rutor, negativeVinstmarginal } = declared()
    const [finding] = runVatDeclarationChecks(rutor, undefined, { negativeVinstmarginal })
    const fingerprint = (amount: number) =>
      vatCheckFingerprint(finding, { declaration: { rutor, negativeVinstmarginal: amount }, gaps: null })
    expect(fingerprint(-2_000)).toBe(fingerprint(-2_000))
    expect(fingerprint(-2_000)).not.toBe(fingerprint(-3_000))
  })
})

describe('calculateVatDeclaration with a negative vinstmarginal', () => {
  type Line = { account_number: string; debit_amount: number; credit_amount: number }
  let ledger: Line[] = []

  function builder(rows: () => unknown[]) {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'neq', 'in', 'gte', 'lte', 'lt', 'or', 'not', 'order', 'range', 'limit']) {
      b[m] = vi.fn().mockReturnValue(b)
    }
    b.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null })
    b.single = vi.fn().mockResolvedValue({ data: null, error: null })
    b.then = (resolve: (v: unknown) => void) => resolve({ data: rows(), error: null })
    return b
  }

  function makeClient() {
    return {
      from: vi.fn((table: string) =>
        table === 'chart_of_accounts'
          ? builder(() => BAS_VMB_CHART.map(({ account_number, account_name, account_class, default_vat_rate, default_vat_treatment }) => ({
              account_number, account_name, account_class, default_vat_rate, default_vat_treatment,
            })))
          : builder(() => []),
      ),
      rpc: vi.fn(async (name: string) => {
        // No verifikat has a line on 242x.
        if (name === 'get_entries_with_account_lines') return { data: [], error: null }
        const byAccount = new Map<string, { debit: number; credit: number }>()
        for (const l of ledger) {
          const t = byAccount.get(l.account_number) ?? { debit: 0, credit: 0 }
          t.debit += l.debit_amount
          t.credit += l.credit_amount
          byAccount.set(l.account_number, t)
        }
        return {
          data: {
            totals: [...byAccount].map(([account_number, t]) => ({ account_number, ...t })),
            settlement_shaped_entries: [],
            source_type_counts: {},
          },
          error: null,
        }
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
  }

  beforeEach(() => {
    ledger = NEGATIVE_PERIOD.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount }))
  })

  it('declares ruta 07 as 0 and carries the margin left out on the declaration', async () => {
    const declaration = await calculateVatDeclaration(makeClient(), 'company-1', 'monthly', 2026, 6)
    expect(declaration.rutor.ruta07).toBe(0)
    expect(declaration.breakdown.invoices.ruta07).toBe(0)
    expect(declaration.negativeVinstmarginal).toBe(-2_000)
  })

  it('carries no figure when the margin is not negative', async () => {
    ledger = [
      { account_number: '3211', debit_amount: 0, credit_amount: 15_000 },
      { account_number: '4211', debit_amount: 12_000, credit_amount: 0 },
    ]
    const declaration = await calculateVatDeclaration(makeClient(), 'company-1', 'monthly', 2026, 6)
    expect(declaration.rutor.ruta07).toBe(3_000)
    expect(declaration).not.toHaveProperty('negativeVinstmarginal')
  })
})
