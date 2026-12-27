import { describe, expect, it } from 'vitest'
import type { ClaimLine } from '../claim-amounts'
import { computeLineDeductions, type DeductionType } from '@/lib/bookkeeping/rot-rut-rules'
import {
  DEDUCTION_BUYER_ERRORS,
  buyerCapWarnings,
  buyerSplitError,
  parseShares,
  splitClaim,
  splitInvoiceDeduction,
  splitWhole,
} from '../deduction-buyers'

const ROT = 3000
const RUT = 5000
const SOLAR = 1500
const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0)

/** 7 §: begärt at most the rate's share of what the same buyer paid. */
const withinLaw = (part: { begart: number; betalt: number }, rateBp: number) =>
  part.begart * (10_000 - rateBp) <= part.betalt * rateBp

function line(type: DeductionType, price: number, extra: Partial<ClaimLine> = {}): ClaimLine {
  const work_type = type === 'rot' ? 'BYGG' : type === 'rut' ? 'STAD' : 'INSTALLATION_SOLCELLER'
  const row = { deduction_type: type, work_type, line_total: price * 0.8, vat_amount: price * 0.2, ...extra }
  return { ...row, deduction_amount: extra.deduction_amount ?? deduct([row])[0] }
}

function deduct(rows: ClaimLine[]): number[] {
  return computeLineDeductions(
    rows.map((row) => ({
      quantity: 1,
      unit_price: row.line_total ?? 0,
      vat_rate: 25,
      deduction_type: row.deduction_type as DeductionType,
      work_type: row.work_type ?? undefined,
    })) as Parameters<typeof computeLineDeductions>[0],
    { currency: 'SEK' },
  )
}

const equally = (count: number) => Array.from({ length: count }, () => ({ share_bp: null }))

describe('splitWhole', () => {
  // Skatteverket, Manual för e-tjänsten Rot och rut, pages 17-18: the odd
  // krona goes to the first of the two spouses.
  it.each([
    [9375, [1, 1], [4688, 4687]],
    [625, [1, 1], [313, 312]],
    [12500, [1, 1], [6250, 6250]],
    [100, [1, 1, 1], [34, 33, 33]],
    [101, [1, 1, 1], [34, 34, 33]],
    [10000, [5000, 2500, 2500], [5000, 2500, 2500]],
    [1000, [3333, 3333, 3334], [333, 333, 334]],
    [0, [1, 1], [0, 0]],
    [1, [1, 9999], [0, 1]],
  ])('%i by %j is %j', (whole, weights, parts) => {
    expect(splitWhole(whole, weights)).toEqual(parts)
  })
})

describe('splitClaim', () => {
  it("splits Skatteverket's own example: 12 500 kr of work, 6 250 paid and 6 250 begärt", () => {
    expect(splitClaim({ pris: 25000, betalt: 12500, begart: 12500, rateBp: RUT }, [1, 1])).toEqual([
      { pris: 12500, betalt: 6250, begart: 6250 },
      { pris: 12500, betalt: 6250, begart: 6250 },
    ])
  })

  it('moves a krona when halving would ask for more than three sevenths of what a buyer paid', () => {
    // 8 127 kr of ROT: 1 219 begärt needs 2 845 paid, and 2 x 2 845 is more than 5 689.
    expect(splitClaim({ pris: 8127, betalt: 5689, begart: 2438, rateBp: ROT }, [1, 1])).toEqual([
      { pris: 4067, betalt: 2847, begart: 1220 },
      { pris: 4060, betalt: 2842, begart: 1218 },
    ])
  })

  it('has an answer within 7 § for every claim an invoice can state, and loses no krona', () => {
    const weightSets = [[1, 1], [1, 1, 1], [7000, 3000], [3333, 3333, 3334], [9000, 500, 500], Array(10).fill(1)]
    for (const rateBp of [ROT, RUT, SOLAR]) {
      for (let pris = 400; pris < 3400; pris += 7) {
        // What computeInvoiceDeductionTotal credits: the rate of the price, whole kronor.
        const begart = Math.floor((pris * rateBp) / 10_000)
        const claim = { pris, betalt: pris - begart, begart, rateBp }
        for (const weights of weightSets) {
          const parts = splitClaim(claim, weights)
          const what = `${pris} kr at ${rateBp} by ${weights}`
          expect(parts, what).not.toBeNull()
          expect(total(parts!.map((p) => p.pris)), what).toBe(claim.pris)
          expect(total(parts!.map((p) => p.betalt)), what).toBe(claim.betalt)
          expect(total(parts!.map((p) => p.begart)), what).toBe(claim.begart)
          for (const [i, part] of parts!.entries()) {
            expect(withinLaw(part, rateBp), what).toBe(true)
            expect(part.betalt + part.begart, what).toBeLessThanOrEqual(part.pris)
            expect(Math.min(part.pris, part.betalt, part.begart), what).toBeGreaterThanOrEqual(0)
            // Nobody is more than one step of the ceiling from their share.
            expect(Math.abs(part.begart - (begart * weights[i]) / total(weights)), what).toBeLessThanOrEqual(3)
          }
        }
      }
    }
  })

  it('refuses a claim that is already above the ceiling as a whole', () => {
    expect(splitClaim({ pris: 100, betalt: 40, begart: 60, rateBp: RUT }, [1, 1])).toBeNull()
  })
})

describe('splitInvoiceDeduction', () => {
  it('adds up to what the invoice credits, per buyer and per kind', () => {
    const rows = [line('rot', 12500), line('rut', 4000), { line_type: 'text' }, { line_total: 900, vat_amount: 225 }]
    const split = splitInvoiceDeduction(rows, [{ share_bp: 6000 }, { share_bp: 4000 }])
    expect(split).toEqual({
      ok: true,
      buyers: [
        { total: 3450, byKind: { rot: 2250, rut: 1200 } },
        { total: 2300, byKind: { rot: 1500, rut: 800 } },
      ],
    })
  })

  it('splits each installation type on its own, at its own rate', () => {
    const split = splitInvoiceDeduction(
      [line('gron_teknik', 100000), line('gron_teknik', 40000, { work_type: 'INSTALLATION_LAGRING' })],
      equally(2),
    )
    expect(split.ok && split.buyers.map((buyer) => buyer.total)).toEqual([17500, 17500])
  })

  it('names the buyer who would get nothing', () => {
    const split = splitInvoiceDeduction([line('rot', 100)], [{ share_bp: 9900 }, { share_bp: 100 }])
    expect(split.ok).toBe(false)
    if (split.ok) return
    expect(split.buyerIndex).toBe(1)
    expect(buyerSplitError(split, ['Kim', 'Alex'])).toBe(DEDUCTION_BUYER_ERRORS.nothingFor('Alex'))
  })
})

describe('buyerCapWarnings', () => {
  it("holds each buyer's part against the yearly ceiling, not the invoice's sum", () => {
    const names = ['Kim', 'Alex']
    const even = splitInvoiceDeduction([line('rot', 266680)], equally(2))
    expect(even.ok && even.buyers.map((buyer) => buyer.total)).toEqual([40002, 40002])
    expect(even.ok && buyerCapWarnings(names, even.buyers)).toEqual([])

    const uneven = splitInvoiceDeduction([line('rot', 266680)], [{ share_bp: 8000 }, { share_bp: 2000 }])
    const warnings = uneven.ok ? buyerCapWarnings(names, uneven.buyers) : []
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/^Kim: /)
  })
})

describe('parseShares', () => {
  it('reads percent as basis points, and none at all as equal parts', () => {
    expect(parseShares([33.33, 33.33, 33.34])).toEqual({ ok: true, shares: [3333, 3333, 3334] })
    expect(parseShares([undefined, null])).toEqual({ ok: true, shares: [null, null] })
  })

  it('refuses shares on some buyers only, and shares that are not 100 together', () => {
    expect(parseShares([50, null])).toEqual({ ok: false, error: DEDUCTION_BUYER_ERRORS.sharesPartial })
    expect(parseShares([50, 49.99])).toEqual({ ok: false, error: DEDUCTION_BUYER_ERRORS.sharesSum })
    expect(parseShares([NaN, 50])).toEqual({ ok: false, error: DEDUCTION_BUYER_ERRORS.sharesSum })
  })
})
