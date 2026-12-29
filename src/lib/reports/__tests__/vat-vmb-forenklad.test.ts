/**
 * Förenklad vinstmarginalbeskattning: a period's VMB purchases above its
 * sales are added to the next period's purchases, per momssats, for a
 * company that has said it applies it. ML 2023:200 20 kap. 15 §: "Om värdet
 * av inköp av varor som avses i 14 § under en redovisningsperiod överstiger
 * värdet av försäljningar av sådana varor under perioden, får det
 * överskjutande beloppet läggas till värdet av inköpen under en efterföljande
 * period, om beskattningsunderlaget bestäms enligt 14 § första eller andra
 * stycket och inköpen är hänförliga till samma skattesats." A company that
 * has not answered keeps ruta 07 at 0 for a negative margin, the amount shown.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { carryVmbForward, declareForenkladVmb, vmbForenkladNote, vmbMarginsByGroup } from '../vat-vmb-forenklad'
import { vmbMarginGroups } from '../vat-revenue-accounts'
import { calculateVatDeclaration, earlierVatPeriods, rutorFromTotals } from '../vat-declaration'
import { runVatDeclarationChecks } from '../vat-declaration-checks'
import { buildFiledAmounts } from '../vat-manual-filing'

describe('vmbMarginGroups', () => {
  it('sums 3211 and 4211 at the 25 % BAS names, an account of its own at the momssats set on it, and one without on its own', () => {
    const rates: Record<string, 0.06> = { '3215': 0.06 }
    const groups = vmbMarginGroups(['3211', '4211', '3215', '3216'], (account) => rates[account] ?? null)
    expect(groups.get('3211')).toEqual({ key: 'sats:25', rate: 0.25 })
    expect(groups.get('4211')).toEqual({ key: 'sats:25', rate: 0.25 })
    expect(groups.get('3215')).toEqual({ key: 'sats:6', rate: 0.06 })
    expect(groups.get('3216')).toEqual({ key: 'konto:3216', rate: null })
  })

  it('takes the momssats set on 3211 over the BAS name, and 4211 follows it', () => {
    const groups = vmbMarginGroups(['3211', '4211'], (account) => (account === '3211' ? 0.12 : null))
    expect(groups.get('3211')).toEqual({ key: 'sats:12', rate: 0.12 })
    expect(groups.get('4211')).toEqual({ key: 'sats:12', rate: 0.12 })
  })
})

describe('vmbMarginsByGroup', () => {
  it('sums the ruta 07 contributions per group and leaves every other ruta out', () => {
    const groups = vmbMarginGroups(['3211', '4211'], () => null)
    const margins = vmbMarginsByGroup(
      [
        { account_number: '3211', box: 'ruta07', amount: 7_000 },
        { account_number: '4211', box: 'ruta07', amount: -10_000 },
        { account_number: '3001', box: 'ruta05', amount: 50_000 },
      ],
      groups,
    )
    expect([...margins]).toEqual([['sats:25', -3_000]])
  })
})

// The chain with two rates: 25 % on 3211/4211, 6 % on an account of its own.
const JANUARY = new Map([['sats:25', -3_000], ['sats:6', 1_000]])
const FEBRUARY = new Map([['sats:25', 2_000], ['sats:6', -500]])
const MARCH = new Map([['sats:25', 4_000], ['sats:6', 800]])
const TWO_RATES = vmbMarginGroups(['3211', '4211', '3215'], (account) => (account === '3215' ? 0.06 : null))

describe('carryVmbForward', () => {
  it('rolls each momssats on its own: a margin uses its own excess, never another rate', () => {
    expect([...carryVmbForward([JANUARY])]).toEqual([['sats:25', 3_000]])
    // February's 25 % margin uses 2 000 of the 3 000; its 6 % purchases exceed sales by 500.
    expect(new Map(carryVmbForward([JANUARY, FEBRUARY]))).toEqual(new Map([['sats:25', 1_000], ['sats:6', 500]]))
    // March uses both up.
    expect(carryVmbForward([JANUARY, FEBRUARY, MARCH]).size).toBe(0)
  })

  it('has no limit in time: an excess rolls through periods without VMB until a margin uses it', () => {
    const empty = new Map<string, number>()
    expect([...carryVmbForward([JANUARY, empty, empty, empty])]).toEqual([['sats:25', 3_000]])
  })

  it('carries nothing without an excess', () => {
    expect(carryVmbForward([]).size).toBe(0)
    expect(carryVmbForward([new Map([['sats:25', 5_000]])]).size).toBe(0)
  })
})

describe('declareForenkladVmb', () => {
  it('declares each momssats margin less its carried excess, and carries a margin below it on', () => {
    const march = declareForenkladVmb(MARCH, carryVmbForward([JANUARY, FEBRUARY]), TWO_RATES)
    expect(march.ruta07).toBe(3_300)
    expect(march.groups).toEqual([
      { key: 'sats:25', rate: 0.25, accounts: ['3211', '4211'], margin: 4_000, carriedIn: 1_000, declared: 3_000, carriedOut: 0 },
      { key: 'sats:6', rate: 0.06, accounts: ['3215'], margin: 800, carriedIn: 500, declared: 300, carriedOut: 0 },
    ])

    const january = declareForenkladVmb(JANUARY, new Map(), TWO_RATES)
    // No offset across rates: the 6 % margin is declared, the 25 % excess is carried.
    expect(january.ruta07).toBe(1_000)
    expect(january.groups.map((g) => [g.key, g.declared, g.carriedOut])).toEqual([['sats:25', 0, 3_000], ['sats:6', 1_000, 0]])
  })

  it('leaves positive margins as they are when nothing is carried', () => {
    const result = declareForenkladVmb(MARCH, new Map(), TWO_RATES)
    expect(result.ruta07).toBe(4_800)
    expect(result.groups.every((g) => g.declared === g.margin && g.carriedOut === 0)).toBe(true)
  })
})

describe('vmbForenkladNote', () => {
  it('says what was carried in and out per momssats with ML 20 kap. 15 §, and nothing without a carry', () => {
    const { groups } = declareForenkladVmb(FEBRUARY, carryVmbForward([JANUARY]), TWO_RATES)
    const note = vmbForenkladNote(groups)
    expect(note).toMatch(/^Förenklad vinstmarginalbeskattning: /)
    // February: January's 3 000 in at 25 %, of which its 2 000 margin leaves 1 000 to carry on; 500 out at 6 %.
    expect(note).toMatch(/3\s000\skr som tidigare perioders inköp översteg försäljningen läggs till periodens inköp \(25 %\)/)
    expect(note).toMatch(/1\s000\skr som periodens inköp överstiger försäljningen läggs till nästa periods inköp \(25 %\)/)
    expect(note).toMatch(/500\skr som periodens inköp överstiger försäljningen läggs till nästa periods inköp \(6 %\)/)
    expect(note).toContain('ML 20 kap. 15 §: "Om värdet av inköp av varor som avses i 14 §')
    expect(vmbForenkladNote(declareForenkladVmb(MARCH, new Map(), TWO_RATES).groups)).toBeNull()
  })
})

// ---- The declaration, end to end ------------------------------------------

type Line = [account: string, debit: number, credit: number]

/** The books per month: 25 % on 3211/4211, 6 % on 3215 Försäljning VMB 6 %. */
const BOOKS: Record<string, Line[]> = {
  '2026-01-01': [['3211', 0, 7_000], ['4211', 10_000, 0], ['3215', 0, 1_000]],
  '2026-02-01': [['3211', 0, 12_000], ['4211', 10_000, 0], ['3215', 2_000, 1_500]],
  '2026-03-01': [['3211', 0, 14_000], ['4211', 10_000, 0], ['3215', 0, 800]],
}

const CHART = [
  { account_number: '3211', account_name: 'Försäljning positiv VMB 25 %', account_class: 3, default_vat_rate: null, default_vat_treatment: 'vmb', vat_box: null },
  { account_number: '3215', account_name: 'Försäljning VMB 6 %', account_class: 3, default_vat_rate: 0.06, default_vat_treatment: 'vmb', vat_box: null },
  { account_number: '4211', account_name: 'Sålda handelsvaror positiv VMB 25 %', account_class: 4, default_vat_rate: null, default_vat_treatment: null, vat_box: null },
]

let answer: boolean | null = null
let writeOffs: unknown[] = []
let rpcStarts: string[] = []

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
    from: vi.fn((table: string) => {
      if (table === 'chart_of_accounts') return builder(() => CHART)
      if (table === 'company_settings') {
        return builder(() => (answer === null ? [] : [{ company_id: 'company-1', vat_vmb_forenklad: answer }]))
      }
      if (table === 'fiscal_periods') return builder(() => [{ period_start: '2026-01-01', period_end: '2026-12-31' }])
      if (table === 'invoice_write_offs') return builder(() => writeOffs)
      return builder(() => [])
    }),
    rpc: vi.fn(async (name: string, params: { p_start: string }) => {
      // No verifikat has a line on 242x.
      if (name === 'get_entries_with_account_lines') return { data: [], error: null }
      rpcStarts.push(params.p_start)
      const byAccount = new Map<string, { debit: number; credit: number }>()
      for (const [account, debit, credit] of BOOKS[params.p_start] ?? []) {
        const t = byAccount.get(account) ?? { debit: 0, credit: 0 }
        byAccount.set(account, { debit: t.debit + debit, credit: t.credit + credit })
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

describe('calculateVatDeclaration with förenklad vinstmarginalbeskattning', () => {
  beforeEach(() => {
    answer = null
    writeOffs = []
    rpcStarts = []
  })

  it('carries each momssats excess through January and February into March', async () => {
    answer = true
    const declaration = await calculateVatDeclaration(makeClient(), 'company-1', 'monthly', 2026, 3)

    expect(declaration.rutor.ruta07).toBe(3_300)
    expect(buildFiledAmounts(declaration.rutor).amounts.ruta07).toBe(3_300)
    expect(declaration.negativeVinstmarginal).toBeUndefined()
    expect(declaration.vmbForenklad).toEqual({
      answer: true,
      groups: [
        { key: 'sats:25', rate: 0.25, accounts: ['3211', '4211'], margin: 4_000, carriedIn: 1_000, declared: 3_000, carriedOut: 0 },
        { key: 'sats:6', rate: 0.06, accounts: ['3215'], margin: 800, carriedIn: 500, declared: 300, carriedOut: 0 },
      ],
    })
    // March itself, then January and February, each through the declaration's own totals.
    expect([...rpcStarts].sort()).toEqual(['2026-01-01', '2026-02-01', '2026-03-01'])
  })

  it('declares January per momssats: the 6 % margin, and the 25 % purchases above sales carried to February', async () => {
    answer = true
    const declaration = await calculateVatDeclaration(makeClient(), 'company-1', 'monthly', 2026, 1)

    expect(declaration.rutor.ruta07).toBe(1_000)
    expect(declaration.negativeVinstmarginal).toBeUndefined()
    expect(declaration.vmbForenklad?.groups?.map((g) => [g.key, g.declared, g.carriedOut])).toEqual([
      ['sats:25', 0, 3_000],
      ['sats:6', 1_000, 0],
    ])
  })

  it('without an answer, keeps ruta 07 as before: the margins together, 0 when below it, the amount shown, no earlier period read', async () => {
    const january = await calculateVatDeclaration(makeClient(), 'company-1', 'monthly', 2026, 1)
    expect(january.rutor.ruta07).toBe(0)
    expect(january.negativeVinstmarginal).toBe(-2_000)
    expect(january.vmbForenklad).toEqual({ answer: null })

    rpcStarts = []
    const march = await calculateVatDeclaration(makeClient(), 'company-1', 'monthly', 2026, 3)
    expect(march.rutor.ruta07).toBe(4_800)
    expect(rpcStarts).toEqual(['2026-03-01'])
  })

  it('with the answer no, keeps ruta 07 as before too', async () => {
    answer = false
    const march = await calculateVatDeclaration(makeClient(), 'company-1', 'monthly', 2026, 3)
    expect(march.rutor.ruta07).toBe(4_800)
    expect(march.vmbForenklad).toEqual({ answer: false })
    expect(rpcStarts).toEqual(['2026-03-01'])
  })

  it('leaves a kundförlust as before: ruta 07 at 0 with the amount shown, and nothing of it carried', async () => {
    answer = true
    writeOffs = [{ id: 'w1', kind: 'confirmed', vat_by_rate: [{ account: '2616', rate: 25, vat: 1_250, base: 5_000 }], reverses_id: null }]
    const march = await calculateVatDeclaration(makeClient(), 'company-1', 'monthly', 2026, 3)

    expect(march.rutor.ruta07).toBe(0)
    expect(march.negativeVinstmarginal).toBe(-1_700)
    expect(march.vmbForenklad?.groups?.every((g) => g.carriedOut === 0)).toBe(true)
  })
})

describe('earlierVatPeriods', () => {
  function client(years: Array<{ period_start: string; period_end: string }>) {
    return { from: vi.fn(() => builder(() => years)) } as never
  }

  it('lists the calendar months or quarters from the first räkenskapsår up to the period', async () => {
    const years = [{ period_start: '2025-07-01', period_end: '2026-06-30' }]
    expect(await earlierVatPeriods(client(years), 'company-1', 'monthly', '2025-10-01')).toEqual([
      { start: '2025-07-01', end: '2025-07-31' },
      { start: '2025-08-01', end: '2025-08-31' },
      { start: '2025-09-01', end: '2025-09-30' },
    ])
    expect(await earlierVatPeriods(client(years), 'company-1', 'quarterly', '2026-04-01')).toEqual([
      { start: '2025-07-01', end: '2025-09-30' },
      { start: '2025-10-01', end: '2025-12-31' },
      { start: '2026-01-01', end: '2026-03-31' },
    ])
    expect(await earlierVatPeriods(client(years), 'company-1', 'monthly', '2025-07-01')).toEqual([])
  })

  it('lists each earlier räkenskapsår for helårsmoms, and the months before a period Skatteverket started later', async () => {
    const years = [
      { period_start: '2024-01-01', period_end: '2024-12-31' },
      { period_start: '2025-01-01', period_end: '2025-12-31' },
    ]
    expect(await earlierVatPeriods(client(years), 'company-1', 'yearly', '2025-01-01')).toEqual([
      { start: '2024-01-01', end: '2024-12-31' },
    ])
    expect(await earlierVatPeriods(client(years), 'company-1', 'yearly', '2025-07-01')).toEqual([
      { start: '2024-01-01', end: '2024-12-31' },
      { start: '2025-01-01', end: '2025-06-30' },
    ])
  })
})

describe('VMB_NEGATIVE_MARGIN and the answer', () => {
  // Ruta 07 as declared: 0, with 2 000 kr left out.
  const rutor = rutorFromTotals(new Map())
  const finding = (vmbForenklad: boolean | null | undefined) =>
    runVatDeclarationChecks(rutor, undefined, { negativeVinstmarginal: -2_000, vmbForenklad }).find(
      (f) => f.code === 'VMB_NEGATIVE_MARGIN',
    )

  it('not answered: says where to answer, with ML 20 kap. 15 §', () => {
    for (const answered of [null, undefined]) {
      const f = finding(answered)
      expect(f?.message).toContain('Använder företaget förenklad vinstmarginalbeskattning, ange det under Inställningar → Bokföring och skatt → Moms och skatt')
      expect(f?.detail).toContain('ML 20 kap. 15 §: "Om värdet av inköp av varor som avses i 14 §')
      expect(f?.detail).toContain('svara ja under Inställningar → Bokföring och skatt → Moms och skatt')
    }
  })

  it('answered no: names the answer and ML 20 kap. 13 §, without the prompt', () => {
    const f = finding(false)
    expect(f?.message).not.toContain('Inställningar')
    expect(f?.detail).toContain('företaget har angett att det inte använder förenklad vinstmarginalbeskattning')
    expect(f?.detail).toContain('ML 20 kap. 13 §')
  })

  it('answered yes: what is left comes from a kundförlust, and the excess is carried already', () => {
    const f = finding(true)
    expect(f?.status).toBe('WARNING')
    expect(f?.message).toMatch(/^Ruta 07 blir negativ med 2\s000 kr efter en kundförlust/)
    expect(f?.detail).toContain('läggs redan till nästa periods inköp, per momssats')
  })
})
