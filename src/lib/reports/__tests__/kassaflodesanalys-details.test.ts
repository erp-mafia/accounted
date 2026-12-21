import { describe, expect, it } from 'vitest'
import { bookedYear, EVERY_ROW_YEAR, YEAR_BEFORE, type BookedYear, type Verifikat } from '@/lib/bokslut/ixbrl/__tests__/cash-flow-books'
import { getRegistry } from '@/lib/bokslut/ixbrl/taxonomy/registry'
import { roundOre } from '@/lib/money'
import {
  KASSAFLODESANALYS_DETAILS,
  KASSAFLODESANALYS_LAYOUT,
  type KassaflodesanalysDetailGroup,
  type KassaflodesanalysYear,
} from '../kassaflodesanalys-layout'

const GROUPS = [...new Set(KASSAFLODESANALYS_DETAILS.map((row) => row.group))]
const WORKING_CAPITAL: KassaflodesanalysDetailGroup[] = ['forandring_rorelsefordringar', 'forandring_rorelseskulder']
const FINANCIAL: KassaflodesanalysDetailGroup[] = ['investering_finansiella', 'forsaljning_finansiella']

const partsOf = (year: KassaflodesanalysYear, group: KassaflodesanalysDetailGroup) =>
  KASSAFLODESANALYS_DETAILS.filter((row) => row.group === group).map((row) => year.details?.[row.key])

/** Every split line's parts add up to it, to the öre. */
function expectPartsAddUp(year: KassaflodesanalysYear, groups: readonly KassaflodesanalysDetailGroup[] = GROUPS) {
  for (const group of groups) {
    const parts = partsOf(year, group)
    expect(parts, group).not.toContain(undefined)
    expect(roundOre(parts.reduce<number>((sum, part) => sum + part!, 0)) || 0, group).toBe(year.amounts[group])
  }
}

const YEAR = { start: '2025-01-01', end: '2025-12-31' }
const booked = (entries: Verifikat[], opening?: Verifikat) => bookedYear({ ...YEAR, opening, entries })

describe('KASSAFLODESANALYS_DETAILS', () => {
  it('names lines of the layout and concepts of the K3 taxonomy, each once', () => {
    const concepts = getRegistry('k3-ab-2021-10-31').concepts
    const keys = [...KASSAFLODESANALYS_LAYOUT.map((row) => row.key as string), ...KASSAFLODESANALYS_DETAILS.map((row) => row.key)]
    expect(new Set(keys).size).toBe(keys.length)
    for (const row of KASSAFLODESANALYS_DETAILS) {
      expect(concepts[row.concept], row.concept).toBeDefined()
      expect(KASSAFLODESANALYS_LAYOUT.find((line) => line.key === row.group)?.kind).toBe('line')
      expect(row.label).not.toMatch(/[–—]/)
    }
    for (const group of GROUPS) expect(KASSAFLODESANALYS_DETAILS.filter((row) => row.group === group && row.rest)).toHaveLength(1)
  })
})

describe('the parts of the kassaflödesanalys lines', () => {
  it('are each worked out from the accounts of a year that has every one', () => {
    const year = bookedYear(EVERY_ROW_YEAR)
    expect(year.reconciliation.is_reconciled).toBe(true)
    expect(year.details).toEqual({
      forandring_kundfordringar: -45_000.4,
      forandring_ovriga_kortfristiga_fordringar: -12_000.35,
      forandring_leverantorsskulder: 20_000.7,
      forandring_ovriga_kortfristiga_skulder: 4_999.55,
      forvarv_andelar_koncernforetag: -250_000.25,
      forvarv_andelar_intresseforetag: -90_000.4,
      forvarv_agarintressen_ovriga: -40_000.4,
      lamnade_lan_koncernforetag: -75_000,
      forvarv_ovriga_finansiella: -60_000.3,
      // What the sales brought in, the results on them included.
      avyttring_andelar_koncernforetag: 130_000,
      avyttring_andelar_intresseforetag: 45_000,
      avyttring_agarintressen_ovriga: 20_000,
      amorteringar_koncernforetag: 25_000,
      avyttring_ovriga_finansiella: 33_000,
    })
    expectPartsAddUp(year)
  })

  it('leave the lines as the report under Rapporter has them, and are not there', () => {
    for (const books of [EVERY_ROW_YEAR, YEAR_BEFORE]) {
      const plain = bookedYear(books, false)
      expect(plain).not.toHaveProperty('details')
      const { details, ...withoutDetails } = bookedYear(books)
      expect(details).toBeDefined()
      expect(withoutDetails).toEqual(plain)
    }
  })

  it('place an account by its post in the balansräkning', () => {
    const year = booked([
      [['1513', 100], ['3001', -100]], // kundfordran, delad faktura
      [['1560', 200], ['3001', -200]], // kundfordran hos koncernföretag: another post
      [['5010', 40], ['2448', -40]],
      [['5010', 50], ['2460', -50]], // leverantörsskuld till koncernföretag: another post
      [['1341', 60], ['1930', -60]], // a loan to an intresseföretag has no row of its own
    ])
    expect(year.details).toMatchObject({
      forandring_kundfordringar: -100,
      forandring_ovriga_kortfristiga_fordringar: -200,
      forandring_leverantorsskulder: 40,
      forandring_ovriga_kortfristiga_skulder: 50,
      forvarv_ovriga_finansiella: -60,
    })
    expectPartsAddUp(year)
  })

  it('place a result account that names several holdings by the asset in its verifikat', () => {
    // A write-down without a payment on 8170 and one on 8070, nothing else.
    const opening: Verifikat = [['1320', 500], ['1336', 300], ['2091', -800]]
    const year = booked([[['8070', 100], ['1328', -100]], [['8170', 50], ['1337', -50]]], opening)
    expect(year.amounts.investering_finansiella).toBe(0)
    for (const group of FINANCIAL) expect(partsOf(year, group).every((part) => part === 0)).toBe(true)
  })

  it('place an exchange difference on a loan to a koncernföretag with the loan', () => {
    const year = booked([[['1930', 110], ['1320', -100], ['8231', -10]]], [['1320', 100], ['2091', -100]])
    expect(year.details).toMatchObject({ amorteringar_koncernforetag: 110, avyttring_ovriga_finansiella: 0 })
    expectPartsAddUp(year)
  })

  it('leave out a move between holdings without a payment, as the lines do', () => {
    const opening: Verifikat = [['1320', 500], ['1310', 100], ['2091', -600]]
    const year = booked([[['1310', 200], ['1320', -200]], [['1310', 30], ['1930', -30]]], opening)
    expect(year.amounts.investering_finansiella).toBe(-30)
    expect(year.details).toMatchObject({ forvarv_andelar_koncernforetag: -30, amorteringar_koncernforetag: 0 })
    expectPartsAddUp(year)
  })

  it('leave the financial lines alone when one verifikat trades a holding for another', () => {
    const opening: Verifikat = [['1350', 500], ['2091', -500]]
    const year = booked([[['1310', 200], ['1350', -150], ['1930', -50]]], opening)
    expect(year.amounts.investering_finansiella).toBe(-50)
    for (const group of FINANCIAL) expect(partsOf(year, group).every((part) => part === undefined)).toBe(true)
  })

  describe('a result follows the asset in its verifikat, not the name of its account', () => {
    const HELD: Verifikat = [['1310', 500], ['1320', 500], ['1330', 500], ['1331', 500], ['1336', 500], ['1350', 500], ['2091', -3_000]]
    const DISPOSED = {
      avyttring_andelar_koncernforetag: 0,
      avyttring_andelar_intresseforetag: 0,
      avyttring_agarintressen_ovriga: 0,
      amorteringar_koncernforetag: 0,
      avyttring_ovriga_finansiella: 0,
    }
    /** Shares of 100 sold for `cash`, the result on `result`. */
    const sale = (asset: string, result: string, cash: number): Verifikat => [['1930', cash], [asset, -100], [result, 100 - cash]]

    it.each([
      ['1310', '8221', 'avyttring_andelar_koncernforetag'],
      ['1310', '8220', 'avyttring_andelar_koncernforetag'],
      // BAS names 1330 for ägarintressen too, so 8123 is right there.
      ['1330', '8123', 'avyttring_andelar_intresseforetag'],
      ['1336', '8121', 'avyttring_agarintressen_ovriga'],
      ['1350', '8020', 'avyttring_ovriga_finansiella'],
      // 8220 names both värdepapper and långfristiga fordringar.
      ['1320', '8220', 'amorteringar_koncernforetag'],
    ])('%s sold with the result on %s is one part, gain and loss alike', (asset, result, part) => {
      for (const cash of [140, 60]) {
        const year = booked([sale(asset, result, cash)], HELD)
        expect(year.amounts.forsaljning_finansiella).toBe(cash)
        expect(year.details, String(cash)).toMatchObject({ ...DISPOSED, [part]: cash })
        expectPartsAddUp(year)
      }
    })

    it('beside another sale', () => {
      const year = booked([sale('1310', '8221', 60), [['1930', 50], ['1350', -50]]], HELD)
      expect(year.details).toMatchObject({ ...DISPOSED, avyttring_andelar_koncernforetag: 60, avyttring_ovriga_finansiella: 50 })
      expectPartsAddUp(year)
    })

    it('when a gain and a loss on one account cancel out over the year', () => {
      const year = booked([sale('1310', '8221', 140), sale('1350', '8221', 60)], HELD)
      expect(year.details).toMatchObject({ ...DISPOSED, avyttring_andelar_koncernforetag: 140, avyttring_ovriga_finansiella: 60 })
      expectPartsAddUp(year)
    })

    const expectUnsplit = (year: KassaflodesanalysYear, line: number) => {
      expect(year.amounts.forsaljning_finansiella).toBe(line)
      for (const group of FINANCIAL) expect(partsOf(year, group).every((part) => part === undefined)).toBe(true)
      expectPartsAddUp(year, WORKING_CAPITAL)
    }

    it.each([
      ['a name the verifikat does not hold', [['1930', 240], ['1310', -100], ['1336', -100], ['8221', -40]], 240],
      ['1330, which BAS names for ägarintressen too', [['1930', 240], ['1330', -100], ['1336', -100], ['8123', -40]], 240],
      ['the name of one of them', [['1930', 280], ['1310', -100], ['1331', -100], ['8020', -80]], 280],
      ['a result for each', [['1930', 270], ['1310', -100], ['8020', -40], ['1350', -100], ['8221', -30]], 270],
    ] as Array<[string, Verifikat, number]>)('and the lines stand alone when several kinds are sold in one verifikat: %s', (_, entry, line) => {
      expectUnsplit(booked([entry], HELD), line)
    })

    it.each([
      ['1310', '8072', '1318', '1328', 'avyttring_andelar_koncernforetag'],
      ['1350', '8270', '1318', '1358', 'avyttring_ovriga_finansiella'],
      ['1331', '8171', '1332', '1342', 'avyttring_andelar_intresseforetag'],
      ['1320', '8077', '1318', '1328', 'amorteringar_koncernforetag'],
    ])('and a write-down of several kinds is no payment: %s sold, %s on %s and %s', (sold, account, one, other, part) => {
      const payment: Verifikat = [['1930', 100], [sold, -100]]
      const writeDown: Verifikat = [[account, 100], [one, -60], [other, -40]]
      for (const entries of [
        [payment, writeDown],
        // Beside another write-down in the same verifikat, and with a loan moving both ways.
        [payment, [...writeDown, ['7820', 30], ['1219', -30]] as Verifikat],
        [payment, writeDown, [['1930', 10], ['2350', -10]], [['2350', 10], ['1930', -10]]] as Verifikat[],
      ]) {
        const year = booked(entries, HELD)
        expect(year.amounts.forsaljning_finansiella).toBe(100)
        expect(year.details).toMatchObject({ ...DISPOSED, [part]: 100 })
        expectPartsAddUp(year)
      }
    })

    it.each([
      ['a further payment', [[['1930', 140], ['1336', -100], ['8121', -40]], [['1930', 25], ['8121', -25]]], 165],
      ['the whole payment', [[['1930', 140], ['8121', -140]], [['8121', 100], ['1336', -100]]], 140],
      ['the whole payment, of a dotterföretag', [[['1930', 140], ['8221', -140]], [['8221', 100], ['1310', -100]]], 140],
      ['the cost on an account of its own', [[['1930', 140], ['8221', -140]], [['8020', 100], ['1310', -100]]], 140],
      ['the gain, on an account no other verifikat has', [[['1930', 100], ['1310', -100]], [['1930', 40], ['8221', -40]]], 140],
    ] as Array<[string, Verifikat[], number]>)('and the lines stand alone when a verifikat without an asset may be the sale of another kind: %s', (_, entries, line) => {
      expectUnsplit(booked(entries, HELD), line)
    })

    const OUT_1310: Verifikat = [['8020', 100], ['1310', -100]]
    it.each([
      ['a loan repaid with a result on andelar', [[['1930', 125], ['1320', -100], ['8020', -25]]], 125],
      ['andelar sold with a result on lån', [[['1930', 125], ['1310', -100], ['8077', -25]]], 125],
      ['the payment for andelar beside a loan repaid', [[['1930', 240], ['1320', -100], ['8020', -140]], OUT_1310], 240],
      ['the payment for andelar beside other andelar sold', [[['1930', 240], ['1331', -100], ['8020', -140]], OUT_1310], 240],
      ['the same, on the account of the ones sold there', [[['1930', 240], ['1331', -100], ['8121', -140]], [['8121', 100], ['1310', -100]]], 240],
      ['the payment for andelar, less others bought', [[['1930', 40], ['1331', 100], ['8020', -140]], OUT_1310], 140],
      ['a loan traded for another, no payment', [[['1381', 80], ['8231', -80]], [['8231', 100], ['1320', -100]]], 80],
      ['less a loan made, beside a sale', [[['1930', 40], ['1381', 100], ['8020', -140]], OUT_1310, [['1930', 50], ['1331', -50]]], 190],
    ] as Array<[string, Verifikat[], number]>)('and the lines stand alone when the account contradicts the one asset: %s', (_, entries, line) => {
      expectUnsplit(booked(entries, [...HELD, ['1381', 0]]), line)
    })

    it('by the name when the same account took out the cost of the kind it names', () => {
      const sold: Verifikat[] = [[['1930', 140], ['8020', -140]], OUT_1310]
      const year = booked([...sold, [['1930', 5], ['1383', -5]]], [...HELD, ['1383', 5], ['2091', -5]])
      expect(year.details).toMatchObject({ ...DISPOSED, avyttring_andelar_koncernforetag: 140, avyttring_ovriga_finansiella: 5 })
      expectPartsAddUp(year)
      // One payment more than costs: it may be for the other kind.
      expectUnsplit(booked([...sold, [['1930', 25], ['8020', -25]], [['1930', 100], ['1350', -100]]], HELD), 265)
    })

    it('counts a cost taken out once, also when it stood on two accounts of the kind', () => {
      const held: Verifikat = [['1310', 50], ['1311', 50], ['1350', 100], ['1383', 5], ['2091', -205]]
      const sold: Verifikat[] = [[['1930', 140], ['8020', -140]], [['8020', 100], ['1310', -50], ['1311', -50]]]
      const year = booked([...sold, [['1930', 5], ['1383', -5]]], held)
      expect(year.details).toMatchObject({ ...DISPOSED, avyttring_andelar_koncernforetag: 140, avyttring_ovriga_finansiella: 5 })
      expectPartsAddUp(year)
      // Two payments and one cost: the second may be for the other kind.
      expectUnsplit(booked([...sold, [['1930', 25], ['8020', -25]], [['1930', 100], ['1350', -100]]], held), 265)
    })

    it('by the name when no verifikat ties it to another kind', () => {
      // A purchase of another kind is not a sale the result could be on.
      const year = booked([
        [['1930', 40], ['8020', -40]],
        [['1930', 100], ['1310', -100]],
        [['1350', 70], ['1930', -70]],
      ], HELD)
      expect(year.details).toMatchObject({ ...DISPOSED, avyttring_andelar_koncernforetag: 140, forvarv_ovriga_finansiella: -70 })
      expectPartsAddUp(year)
    })

    const KINDS = [
      { cost: '1310', contra: '1318', named: '8020', bought: 'forvarv_andelar_koncernforetag', sold: 'avyttring_andelar_koncernforetag' },
      { cost: '1331', contra: '1332', named: '8121', bought: 'forvarv_andelar_intresseforetag', sold: 'avyttring_andelar_intresseforetag' },
      { cost: '1336', contra: '1337', named: '8123', bought: 'forvarv_agarintressen_ovriga', sold: 'avyttring_agarintressen_ovriga' },
      { cost: '1320', contra: '1328', named: '8231', bought: 'lamnade_lan_koncernforetag', sold: 'amorteringar_koncernforetag' },
      { cost: '1350', contra: '1358', named: '8221', bought: 'forvarv_ovriga_finansiella', sold: 'avyttring_ovriga_finansiella' },
      { cost: '1381', contra: '1389', named: '8222', bought: 'forvarv_ovriga_finansiella', sold: 'avyttring_ovriga_finansiella' },
    ] as const
    type Kind = (typeof KINDS)[number]
    interface RandomYear {
      next: (below: number) => number
      pick: <T>(from: readonly T[]) => T
      book: (...entries: Verifikat[]) => void
      pay: (part: Kind['bought' | 'sold'], amount: number) => void
    }

    /** Seeded years of one to four events, every part held to what was paid for its kind. */
    function outcomeOf(years: number, start: number, event: (year: RandomYear) => void) {
      let seed = start
      const next = (below: number) => {
        seed = (seed * 48_271) % 2_147_483_647
        return seed % below
      }
      const outcome = { right: 0, unsplit: 0, wrong: 0 }
      for (let run = 0; run < years; run++) {
        const entries: Verifikat[] = []
        const paid = new Map<string, number>()
        for (let events = 1 + next(4); events > 0; events--) {
          event({
            next,
            pick: (from) => from[next(from.length)],
            book: (...booking) => entries.push(...booking),
            pay: (part, amount) => paid.set(part, (paid.get(part) ?? 0) + amount),
          })
        }
        const year = booked(entries, HELD)
        if (year.details!.avyttring_ovriga_finansiella === undefined) outcome.unsplit++
        else if (KINDS.every(({ bought, sold }) => [bought, sold].every((part) => year.details![part] === (paid.get(part) ?? 0)))) {
          outcome.right++
          expectPartsAddUp(year)
        } else outcome.wrong++
      }
      return outcome
    }

    it('so every part is what was paid for its kind, or the lines are not split', () => {
      const RESULTS = ['8020', '8030', '8070', '8072', '8077', '8120', '8121', '8123', '8171', '8176', '8220', '8221', '8230', '8270', '8290']
      const outcome = outcomeOf(4_000, 20_261_221, ({ next, pick, book, pay }) => {
        const [kind, other] = [pick(KINDS), pick(KINDS)]
        const [cost, cash] = [100 + next(100), 50 + next(200)]
        const [result, second] = [pick(RESULTS), pick(RESULTS)]
        switch (next(7)) {
          case 0: // Sold, the result in the verifikat.
            book([['1930', cash], [kind.cost, -cost], [result, cost - cash]])
            return pay(kind.sold, cash)
          case 1: // Sold at cost, a gain paid in a verifikat of its own.
            book([['1930', cost], [kind.cost, -cost]], [['1930', 25], [result, -25]])
            return pay(kind.sold, cost + 25)
          case 2: // The payment on a result account, the cost taken out later.
            book([['1930', cash], [result, -cash]], [[next(2) ? result : second, cost], [kind.cost, -cost]])
            return pay(kind.sold, cash)
          case 3: // Two sold in one verifikat; one result.
            book([['1930', 2 * cost + 40], [kind.cost, -cost], [other.cost, -cost], [result, -40]])
            pay(kind.sold, cost + 40)
            return pay(other.sold, cost)
          case 4: // Written down, one kind or two.
            return book([[result, 50], [kind.contra, -30], [other.contra, -20], ...(next(2) ? [['7820', 30], ['1219', -30]] as const : [])])
          case 5: // Written down before the sale.
            book([[result, 10], [kind.contra, -10]], [['1930', cash], [kind.cost, -cost], [kind.contra, 10], [second, cost - cash - 10]])
            return pay(kind.sold, cash)
          default:
            book([[kind.cost, cost], ['1930', -cost]])
            return pay(kind.bought, -cost)
        }
      })
      expect(outcome.wrong).toBe(0)
      expect(outcome.right).toBeGreaterThan(500)
    })

    it('so also when every result is on the account BAS names for its kind, and one verifikat holds two deals', () => {
      const outcome = outcomeOf(4_000, 20_261_222, ({ next, pick, book, pay }) => {
        const [kind, other] = [pick(KINDS), pick(KINDS)]
        const [cost, cash] = [100 + next(100), 50 + next(200)]
        const costOut: Verifikat = [[kind.named, cost], [kind.cost, -cost]]
        switch (next(8)) {
          case 0:
            book([['1930', cash], [kind.cost, -cost], [kind.named, cost - cash]])
            return pay(kind.sold, cash)
          case 1:
            book([['1930', cash], [kind.named, -cash]], costOut)
            return pay(kind.sold, cash)
          case 2: // The payment beside another sale, at cost.
            book([['1930', cash + 80], [other.cost, -80], [kind.named, -cash]], costOut)
            pay(kind.sold, cash)
            return pay(other.sold, 80)
          case 3: // The payment less what another kind was bought for.
            book([['1930', cash - 120.5], [other.cost, 120.5], [kind.named, -cash]], costOut)
            pay(kind.sold, cash)
            return pay(other.bought, -120.5)
          case 4: // One kind traded for another, some of it paid. (The lines net a trade within a kind.)
            if (other.sold === kind.sold) return
            book([['1930', cash - 120.5], [other.cost, 120.5], [kind.cost, -cost], [kind.named, cost - cash]])
            pay(kind.sold, cash)
            return pay(other.bought, -120.5)
          case 5: // Traded at cost, no payment.
            return other.sold === kind.sold ? undefined : book([[other.cost, cost], [kind.cost, -cost]])
          case 6: // Written down.
            return book([[kind.named, 30], [kind.contra, -30]])
          default:
            book([[kind.cost, cost], ['1930', -cost]])
            return pay(kind.bought, -cost)
        }
      })
      expect(outcome.wrong).toBe(0)
      expect(outcome.right).toBeGreaterThan(500)
    })
  })

  it('take a verifikat that revalues kundfordringar and other receivables as no payment', () => {
    const year = booked([
      [['1510', 30], ['1560', 20], ['8331', -50]],
      [['1930', 200], ['1510', -200]],
    ], [['1510', 200], ['1560', 100], ['2091', -300]])
    expect(year.amounts.forandring_rorelsefordringar).toBe(200)
    expect(year.details).toMatchObject({ forandring_kundfordringar: 200, forandring_ovriga_kortfristiga_fordringar: 0 })
    expectPartsAddUp(year)
  })

  it('leave the receivables alone when both are paid with one exchange difference', () => {
    const year = booked([[['1930', 280], ['1510', -200], ['1560', -50], ['8331', -30]]], [['1510', 200], ['1560', 100], ['2091', -300]])
    expect(year.amounts.forandring_rorelsefordringar).toBe(280)
    expect(partsOf(year, 'forandring_rorelsefordringar')).toEqual([undefined, undefined])
    expectPartsAddUp(year, ['forandring_rorelseskulder', ...FINANCIAL])
  })

  it('leave the receivables alone when the exchange difference may be on a kortfristig placering', () => {
    const year = booked([[['1510', 30], ['1810', 20], ['8331', -50]]], [['1510', 200], ['1810', 100], ['2091', -300]])
    expect(partsOf(year, 'forandring_rorelsefordringar')).toEqual([undefined, undefined])
    expectPartsAddUp(year, ['forandring_rorelseskulder', ...FINANCIAL])
  })

  it('count an exchange difference on kundfordringar (833x) with them', () => {
    const opening: Verifikat = [['1510', 100], ['1685', 50], ['2091', -150]]
    const year = booked([
      [['1930', 110], ['1510', -100], ['8331', -10]],
      [['1930', 48], ['8336', 2], ['1685', -50]],
    ], opening)
    expect(year.details).toMatchObject({ forandring_kundfordringar: 110, forandring_ovriga_kortfristiga_fordringar: 48 })
    expectPartsAddUp(year)
  })

  it('leave out a koncernbidrag still owed, with its claim', () => {
    const year = booked([[['1660', 500], ['8820', -500]], [['1320', 300], ['8820', -300]], [['1510', 20], ['3001', -20]]])
    expect(year.details).toMatchObject({
      forandring_kundfordringar: -20,
      forandring_ovriga_kortfristiga_fordringar: 0,
      lamnade_lan_koncernforetag: 0,
    })
    expectPartsAddUp(year)
  })

  it('add up to their lines, or are not there, whatever the books hold', () => {
    // A fixed pseudo-random sequence (Park-Miller), so a failure repeats.
    let seed = 20_251_231
    const next = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % below
    }
    const accounts = [
      '1310', '1318', '1320', '1328', '1330', '1331', '1332', '1336', '1337', '1341', '1350', '1358', '1385', '1510', '1560', '1660', '1690', '1740',
      '1930', '1930', '1930', '1960', '2440', '2460', '2350', '2890', '2898', '3001', '5010', '8016', '8020', '8070', '8121', '8130', '8170', '8221',
      '8230', '8290', '8330', '8820', '8830',
    ]
    let split = 0
    for (let run = 0; run < 400; run++) {
      const entries: Verifikat[] = Array.from({ length: 1 + next(5) }, () => {
        const lines = Array.from({ length: 1 + next(3) }, () => [accounts[next(accounts.length)], (next(200_000) - 100_000) / 100] as const)
        const rest = -roundOre(lines.reduce((sum, [, amount]) => sum + amount, 0)) || 0
        return [...lines, [accounts[next(accounts.length)], rest] as const]
      })
      const books: BookedYear = { ...YEAR, entries }
      const year = bookedYear(books)
      const { details, ...withoutDetails } = year
      expect(withoutDetails).toEqual(bookedYear(books, false))
      expectPartsAddUp(year, WORKING_CAPITAL)
      if (details!.forvarv_ovriga_finansiella !== undefined) {
        split++
        expectPartsAddUp(year, FINANCIAL)
      }
    }
    expect(split).toBeGreaterThan(100)
  })
})
