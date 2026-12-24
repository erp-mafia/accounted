/**
 * What the verifikat say of the uppskrivningar of finansiella
 * anläggningstillgångar: what is one (ÅRL 4 kap. 6 §), and when it leaves
 * with a holding (8 §). The note they are for has its own test:
 * financial-asset-uppskrivning-note.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { holdingRevaluations, type HoldingVoucher } from '../financial-asset-revaluations'

type Lines = Array<[account: string, debit: number, credit: number]>

let nextId = 0
const voucher = (date: string, lines: Lines, more: Partial<HoldingVoucher> = {}): HoldingVoucher => {
  nextId += 1
  return {
    // The loader gives them by id, which says nothing of their order.
    id: `v${1000 - nextId}`,
    voucher: `A${nextId}`,
    entry_date: date,
    source_type: 'manual',
    reverses_id: null,
    lines: lines.map(([account_number, debit, credit]) => ({ account_number, debit, credit })),
    ...more,
  }
}
const storno = (date: string, of: HoldingVoucher) =>
  voucher(date, of.lines.map((line) => [line.account_number, line.credit, line.debit]), { source_type: 'storno', reverses_id: of.id })
const openingBalance = (date: string, lines: Lines) => voucher(date, lines, { source_type: 'opening_balance' })

const bought = voucher('2024-03-01', [['1310', 500_000, 0], ['1930', 0, 500_000]])
const writtenUp = (date: string) => voucher(date, [['1310', 300_000, 0], ['2085', 0, 300_000]])
/** With the uppskjuten skatt K3 29.22 books beside the fund. */
const writtenUpTaxed = (date: string) => voucher(date, [['1310', 300_000, 0], ['2085', 0, 238_200], ['2240', 0, 61_800]])
/** The same, set aside from the fund in a verifikat of its own. */
const taxOf = (date: string) => voucher(date, [['2085', 61_800, 0], ['2240', 0, 61_800]])
/** Other shares on the same account, never written up. */
const others = voucher('2024-03-02', [['1310', 200_000, 0], ['1930', 0, 200_000]])
const freed = (amount: number): Lines => [['2085', amount, 0], ['2091', 0, amount]]
const sale = (date: string, amount: number, more: Lines = []) => voucher(date, [['1930', amount, 0], ['1310', 0, amount], ...more])

const read2025 = (vouchers: HoldingVoucher[]) =>
  holdingRevaluations([...vouchers].sort((a, b) => a.id.localeCompare(b.id)), ['2023-01-01', '2024-01-01', '2025-01-01'])

const NOTHING = { opening: 0, written: 0, moved: 0, released: 0, closing: 0, told: 0 }
/** The year on one account, and how many verifikat are told of. */
const on = (account: string, vouchers: HoldingVoucher[]) => {
  const { opening, changes, unexplained } = read2025(vouchers)
  const sum = (isOne: (change: (typeof changes)[number]) => boolean) => changes.filter(isOne).reduce((total, { amount }) => total + amount, 0)
  const year = {
    opening: opening.get(account) ?? 0,
    written: sum(({ from, to }) => from === undefined && to === account),
    moved: sum(({ from, to }) => from !== undefined && to === account) - sum(({ from, to }) => from === account && to !== undefined),
    released: sum(({ from, to }) => from === account && to === undefined),
  }
  return { ...year, closing: year.opening + year.written + year.moved - year.released, told: unexplained.length }
}
const on1310 = (vouchers: HoldingVoucher[]) => on('1310', vouchers)

describe('holdingRevaluations', () => {
  it('an uppskrivning is what is set aside to the uppskrivningsfond, whatever year it was made', () => {
    expect(on1310([bought, writtenUp('2025-12-31')])).toEqual({ ...NOTHING, written: 300_000, closing: 300_000 })
    // The year after opens on it, also past the year's own ingående balans.
    const after = [bought, writtenUp('2024-12-31'), openingBalance('2025-01-01', [['1310', 800_000, 0], ['2081', 0, 500_000], ['2085', 0, 300_000]])]
    expect(read2025(after)).toEqual({ opening: new Map([['1310', 300_000]]), changes: [], unexplained: [], unread: [], reserveBroughtIn: 0 })
  })

  it.each<[string, Lines]>([
    ['the uppskjuten skatt beside the fund', [['1310', 300_000, 0], ['2085', 0, 238_200], ['2240', 0, 61_800]]],
    ['the uppskjuten skatt on an account of its own', [['1310', 300_000, 0], ['2085', 0, 238_200], ['2241', 0, 61_800]]],
    ['shares bought in the same verifikat', [['1310', 300_000, 0], ['1350', 90_000, 0], ['1930', 0, 90_000], ['2085', 0, 300_000]]],
    ['more of the same shares bought in it', [['1310', 500_000, 0], ['1930', 0, 200_000], ['2085', 0, 300_000]]],
    ['a building written up in it', [['1110', 400_000, 0], ['1310', 300_000, 0], ['2085', 0, 700_000]]],
    ['the fund used for a fondemission in it', [['1310', 300_000, 0], ['2085', 0, 300_000], ['2085', 300_000, 0], ['2081', 0, 300_000]]],
  ])('is the asset\'s part with %s', (_, lines) => {
    expect(on1310([voucher('2025-12-31', lines)])).toEqual({ ...NOTHING, written: 300_000, closing: 300_000 })
  })

  it('is not a purchase, an apportemission or a use of the fund', () => {
    expect(
      on1310([
        bought,
        voucher('2025-02-01', [['1310', 400_000, 0], ['2081', 0, 50_000], ['2097', 0, 350_000]]),
        voucher('2025-03-01', [['2085', 100_000, 0], ['2081', 0, 100_000]]),
        voucher('2025-12-31', freed(10_000)),
      ]),
    ).toEqual(NOTHING)
  })

  it('leaves with the whole balance, and new shares on the emptied account are not written up', () => {
    const gone = { ...NOTHING, opening: 300_000, released: 300_000 }
    const history = [bought, writtenUp('2024-12-31')]
    expect(on1310([...history, sale('2025-05-01', 800_000)])).toEqual(gone)
    expect(on1310([...history, sale('2025-05-01', 800_000), voucher('2025-06-01', [['1310', 1_000_000, 0], ['1930', 0, 1_000_000]])])).toEqual(gone)
    // Exchanged for other shares, in one verifikat or on one line.
    const exchanged = (lines: Lines) => voucher('2025-05-01', [...lines, ['8012', 0, 100_000], ...freed(300_000)])
    expect(on1310([...history, exchanged([['1310', 900_000, 0], ['1310', 0, 800_000]])])).toEqual(gone)
    expect(on1310([...history, exchanged([['1310', 100_000, 0]])])).toEqual(gone)
  })

  it.each<[string, HoldingVoucher[]]>([
    ['in the verifikat of the sale', [writtenUp('2024-12-31'), sale('2025-05-01', 320_000, freed(120_000))]],
    ['in one of its own', [writtenUp('2024-12-31'), sale('2025-05-01', 320_000), voucher('2025-12-31', freed(120_000))]],
    ['before it', [writtenUp('2024-12-31'), voucher('2025-05-01', freed(120_000)), sale('2025-05-01', 320_000)]],
    ['with the uppskjuten skatt', [writtenUpTaxed('2024-12-31'), sale('2025-05-01', 320_000, [['2085', 95_280, 0], ['2091', 0, 95_280], ['2240', 24_720, 0], ['8940', 0, 24_720]])]],
    ['with the uppskjuten skatt let go in another verifikat', [writtenUpTaxed('2024-12-31'), sale('2025-05-01', 320_000), voucher('2025-12-31', freed(95_280))]],
    ['with the uppskjuten skatt set aside in another verifikat too', [writtenUp('2024-12-31'), taxOf('2024-12-31'), sale('2025-05-01', 320_000, freed(95_280))]],
    ['after a fondemission from it', [writtenUp('2024-12-31'), voucher('2025-02-01', [['2085', 100_000, 0], ['2081', 0, 100_000]]), sale('2025-05-01', 320_000, freed(120_000))]],
  ])('leaves with a part as the uppskrivningsfond is reduced for it (ÅRL 4 kap. 8 §), %s', (_, vouchers) => {
    expect(on1310([bought, ...vouchers])).toEqual({ ...NOTHING, opening: 300_000, released: 120_000, closing: 180_000 })
  })

  it('left with the shares sold the year before, also when the fund is reduced for them in this one', () => {
    const history = [bought, others, writtenUp('2024-06-30'), sale('2024-12-31', 800_000)]
    expect(on1310([...history, voucher('2024-12-31', freed(300_000))])).toEqual(NOTHING)
    expect(on1310([...history, voucher('2025-12-31', freed(300_000))])).toEqual(NOTHING)
  })

  it('stays with the account when the fund says nothing of a part that left, and that is told until the account is empty', () => {
    const history = [bought, others, writtenUp('2024-06-30')]
    const stays = { ...NOTHING, opening: 300_000, closing: 300_000, told: 1 }
    expect(on1310([...history, sale('2025-05-01', 200_000)])).toEqual(stays)
    expect(on1310([...history, sale('2024-07-01', 200_000)])).toEqual(stays)
    expect(on1310([...history, sale('2024-07-01', 200_000), sale('2024-08-01', 800_000)])).toEqual(NOTHING)
    // What is left cannot be written up by more than it is.
    expect(on1310([...history, sale('2025-05-01', 750_000)])).toEqual({ ...NOTHING, opening: 300_000, released: 300_000, told: 1 })
    // The fund covers a loss (7 §) by an amount the part cannot have had: read as gone with it, and told.
    const loss = voucher('2025-12-31', freed(150_000))
    expect(on1310([...history, sale('2025-05-01', 200_000), loss])).toEqual({ ...NOTHING, opening: 300_000, released: 150_000, closing: 150_000, told: 1 })
  })

  it('leaves with a holding that goes at what it stood at, a purchase and its uppskrivning, whatever the fund says', () => {
    const history = [bought, others, writtenUp('2024-06-30')]
    const gone = { ...NOTHING, opening: 300_000, released: 300_000 }
    expect(on1310([...history, sale('2025-05-01', 800_000)])).toEqual(gone)
    // What an earlier use of the fund left of it is less than the uppskrivning.
    expect(on1310([...history, voucher('2025-02-01', [['8070', 100_000, 0], ['1318', 0, 100_000], ...freed(100_000)]), sale('2025-05-01', 800_000, freed(200_000))])).toEqual(gone)
    expect(on1310([...history, voucher('2024-07-01', [['2085', 300_000, 0], ['2081', 0, 300_000]]), sale('2024-08-01', 800_000)])).toEqual(NOTHING)
    // Moved on, it went to the account that got as much.
    const split = voucher('2025-02-01', [['1311', 800_000, 0], ['1312', 200_000, 0], ['1310', 0, 1_000_000]])
    expect([on('1311', [...history, split]).closing, on('1312', [...history, split]).closing]).toEqual([300_000, 0])
  })

  it('takes a transfer from the fund for what is known to have left before what is not', () => {
    const alsoUp = voucher('2024-06-30', [['1310', 120_000, 0], ['2085', 0, 120_000]])
    const history = [bought, others, writtenUp('2024-06-30'), alsoUp, sale('2025-05-01', 800_000), sale('2025-06-01', 160_000)]
    const year = { ...NOTHING, opening: 420_000, released: 300_000, closing: 120_000, told: 1 }
    expect(on1310([...history, voucher('2025-12-31', freed(300_000))])).toEqual(year)
    expect(on1310([...history, voucher('2025-12-31', freed(300_000)), voucher('2025-12-31', freed(60_000))])).toEqual({ ...year, released: 360_000, closing: 60_000, told: 0 })
  })

  it('does not become a long-term claim: a holding exchanged for one was sold', () => {
    const history = [bought, writtenUp('2024-12-31'), voucher('2025-05-01', [['1320', 800_000, 0], ['1310', 0, 800_000]])]
    expect(on1310(history)).toEqual({ ...NOTHING, opening: 300_000, released: 300_000 })
    expect(on('1320', history)).toEqual(NOTHING)
  })

  it('is what a nedskrivning straight on the account takes first', () => {
    const history = [bought, writtenUp('2024-12-31')]
    const down = (amount: number, more: Lines = []) => voucher('2025-12-31', [['8070', amount, 0], ['1310', 0, amount], ...more])
    expect(on1310([...history, down(100_000, freed(100_000))])).toEqual({ ...NOTHING, opening: 300_000, released: 100_000, closing: 200_000 })
    // Without the fund it is told, and a transfer of less gives nothing back.
    expect(on1310([...history, down(400_000)])).toEqual({ ...NOTHING, opening: 300_000, released: 300_000, told: 1 })
    expect(on1310([...history, down(400_000), voucher('2025-12-31', freed(100_000))])).toEqual({ ...NOTHING, opening: 300_000, released: 300_000, told: 1 })
  })

  it('stays, by its share, with a part that moved in the verifikat that sold the rest', () => {
    const kept = (amount: number) => voucher('2025-06-30', [['1930', 530_000, 0], ['1310', 0, 480_000], ['8012', 0, 50_000], ['1330', amount, 0], ['1310', 0, amount]])
    const year = { ...NOTHING, opening: 300_000, moved: -120_000, released: 180_000 }
    expect(on1310([bought, writtenUp('2024-12-31'), kept(320_000)])).toEqual(year)
    expect(on1310([bought, writtenUp('2024-12-31'), kept(320_000), voucher('2025-12-31', freed(180_000))])).toEqual(year)
    // Of two holdings the books do not say which was written up.
    const { told, moved, released } = on1310([bought, others, writtenUp('2024-12-31'), kept(520_000)])
    expect([told, moved - released]).toEqual([1, -300_000])
  })

  it('is taken back against the fund, and by a storno', () => {
    const made = writtenUp('2024-12-31')
    const partly = voucher('2025-12-31', [['2085', 100_000, 0], ['1310', 0, 100_000]])
    expect(on1310([bought, made, partly])).toEqual({ ...NOTHING, opening: 300_000, released: 100_000, closing: 200_000 })
    expect(on1310([bought, made, storno('2025-02-01', made)])).toEqual({ ...NOTHING, opening: 300_000, released: 300_000 })
    // Booked, reversed and booked again on the same day.
    const inYear = writtenUp('2025-06-30')
    const wrongSale = sale('2025-06-30', 800_000)
    const corrected = [bought, inYear, wrongSale, storno('2025-06-30', wrongSale), sale('2025-06-30', 320_000, freed(120_000))]
    expect(on1310([bought, inYear, storno('2025-06-30', inYear)])).toEqual(NOTHING)
    expect(on1310(corrected)).toEqual({ ...NOTHING, written: 300_000, released: 120_000, closing: 180_000 })
    // A sale of the year before, reversed in this one.
    const sold = sale('2024-12-31', 800_000)
    expect(on1310([bought, writtenUp('2024-06-30'), sold, storno('2025-01-31', sold)])).toEqual({ ...NOTHING, released: -300_000, closing: 300_000 })
  })

  it('is known again, with its uppskjuten skatt, when the sale that emptied the account is reversed the year after', () => {
    const sold = sale('2024-12-31', 800_000)
    const partSold = sale('2025-05-01', 320_000, freed(95_280))
    expect(on1310([bought, writtenUpTaxed('2024-06-30'), sold, storno('2025-01-31', sold), partSold])).toEqual({ ...NOTHING, released: -180_000, closing: 180_000 })
  })

  it('leaves with a part sold in a verifikat that also writes other shares down', () => {
    const partSold = sale('2025-05-01', 320_000, [...freed(120_000), ['8070', 50_000, 0], ['1318', 0, 50_000]])
    expect(on1310([bought, writtenUp('2024-12-31'), partSold])).toEqual({ ...NOTHING, opening: 300_000, released: 120_000, closing: 180_000 })
    // Without the fund it is told, and nothing is read as written down here.
    const unsaid = sale('2025-05-01', 320_000, [['8070', 50_000, 0], ['1318', 0, 50_000]])
    expect(on1310([bought, writtenUp('2024-12-31'), unsaid])).toEqual({ ...NOTHING, opening: 300_000, closing: 300_000, told: 1 })
  })

  it('is gone when what is left is what was paid for the others, sold in parts or moved, and that is told until the fund says it', () => {
    const history = [bought, others, sale('2024-04-01', 200_000), writtenUp('2024-06-30')]
    const parted = [...history, sale('2025-05-01', 240_000), sale('2025-09-01', 360_000)]
    expect(on1310(parted)).toEqual({ ...NOTHING, opening: 300_000, released: 300_000, told: 2 })
    expect(on1310([...parted, voucher('2025-12-31', freed(120_000)), voucher('2025-12-31', freed(180_000))])).toEqual({ ...NOTHING, opening: 300_000, released: 300_000 })
    // The last part moved, with its share.
    const moved = [...history, sale('2025-05-01', 240_000), voucher('2025-09-01', [['1330', 360_000, 0], ['1310', 0, 360_000]])]
    expect(on1310(moved)).toEqual({ ...NOTHING, opening: 300_000, moved: -180_000, released: 120_000, told: 2 })
    expect(on('1330', moved)).toEqual({ ...NOTHING, moved: 180_000, closing: 180_000, told: 2 })
    // The fund that has what stands for the rest says that less is gone.
    const half = [bought, voucher('2024-03-02', [['1310', 150_000, 0], ['1930', 0, 150_000]]), sale('2024-04-01', 50_000), writtenUp('2024-06-30'), sale('2025-05-01', 400_000)]
    expect(on1310([...half, voucher('2025-12-31', freed(150_000))])).toEqual({ ...NOTHING, opening: 300_000, released: 150_000, closing: 150_000, told: 1 })
  })

  it('takes two transfers from the fund for one part together', () => {
    const history = [bought, writtenUp('2024-06-30')]
    const twice = [...history, sale('2025-05-01', 320_000, freed(60_000)), voucher('2025-12-31', freed(60_000))]
    expect(on1310(twice)).toEqual({ ...NOTHING, opening: 300_000, released: 120_000, closing: 180_000 })
    // One that fits a part on another account too says nothing of either.
    const same = [voucher('2024-03-01', [['1330', 500_000, 0], ['1930', 0, 500_000]]), voucher('2024-06-30', [['1330', 300_000, 0], ['2085', 0, 300_000]]), voucher('2025-05-02', [['1930', 320_000, 0], ['1330', 0, 320_000], ...freed(60_000)])]
    const either = [...twice, ...same]
    expect([on1310(either), on('1330', either)]).toEqual([1, 2].map(() => ({ ...NOTHING, opening: 300_000, released: 60_000, closing: 240_000, told: 2 })))
    // The second one the year after: it left when it was sold.
    const later = [...history, sale('2024-10-01', 320_000, freed(60_000)), voucher('2025-03-01', freed(60_000))]
    expect(on1310(later)).toEqual({ ...NOTHING, opening: 180_000, closing: 180_000 })
  })

  it('follows a holding to another account, the nedskrivningar beside it staying nedskrivningar', () => {
    const history = [bought, writtenUp('2024-12-31'), voucher('2024-12-31', [['8070', 50_000, 0], ['1318', 0, 50_000]])]
    const there = voucher('2025-03-01', [['1330', 800_000, 0], ['1310', 0, 800_000], ['1318', 50_000, 0], ['1332', 0, 50_000]])
    expect(on1310([...history, there])).toEqual({ ...NOTHING, opening: 300_000, moved: -300_000 })
    expect(on('1330', [...history, there])).toEqual({ ...NOTHING, moved: 300_000, closing: 300_000 })
    expect(on('1318', [...history, there])).toEqual(NOTHING)
    // Moved back in the same year, it both left and came.
    const back = voucher('2025-09-01', [['1310', 800_000, 0], ['1330', 0, 800_000], ['1332', 50_000, 0], ['1318', 0, 50_000]])
    expect(read2025([...history, there, back]).changes).toEqual([{ from: '1310', to: '1330', amount: 300_000 }, { from: '1330', to: '1310', amount: 300_000 }])
    // Sold from there, it went from there.
    const sold = voucher('2025-10-01', [['1930', 800_000, 0], ['1330', 0, 800_000], ...freed(300_000)])
    expect(on('1330', [...history, there, sold])).toEqual({ ...NOTHING, moved: 300_000, released: 300_000 })
  })

  it('when a part of an account moved: goes along when what is left cannot hold it, is told, and is gone when that part is sold', () => {
    const history = [bought, others, writtenUp('2024-12-31')]
    const moved = (amount: number) => voucher('2025-03-01', [['1330', amount, 0], ['1310', 0, amount]])
    const sold = (amount: number, more: Lines = []) => voucher('2025-10-01', [['1930', amount, 0], ['1330', 0, amount], ...more])
    expect(on1310([...history, moved(200_000)])).toEqual({ ...NOTHING, opening: 300_000, closing: 300_000, told: 1 })
    const both = [...history, moved(750_000)]
    expect(on1310(both)).toEqual({ ...NOTHING, opening: 300_000, moved: -300_000, told: 1 })
    expect(on('1330', both)).toEqual({ ...NOTHING, moved: 300_000, closing: 300_000, told: 1 })
    const gone = [...history, moved(800_000), sold(800_000, freed(300_000))]
    expect([on1310(gone).closing, on('1330', gone).closing]).toEqual([0, 0])
  })

  it('counts a fund reduced after the rest was split the same way whatever the order of the lines', () => {
    const history = [bought, others, writtenUp('2024-06-30'), sale('2024-10-01', 320_000)]
    const split = (lines: Lines) => [...history, voucher('2025-02-01', [...lines, ['1310', 0, 680_000]]), voucher('2025-12-31', freed(120_000))]
    const there: Lines = [['1311', 400_000, 0], ['1312', 280_000, 0]]
    const [one, other] = [split(there), split([...there].reverse())].map((vouchers) => ['1310', '1311', '1312'].map((account) => on(account, vouchers)))
    expect(other).toEqual(one)
    expect(one.reduce((sum, { closing }) => sum + closing, 0)).toBe(180_000)
    // It left the account it stood on then: the year opens on what was left there, and that moved on.
    const onto1330 = [...history, voucher('2025-02-01', [['1330', 680_000, 0], ['1310', 0, 680_000]]), voucher('2025-12-31', freed(120_000))]
    expect(on1310(onto1330)).toEqual({ ...NOTHING, opening: 180_000, moved: -180_000, told: 1 })
    expect(on('1330', onto1330)).toEqual({ ...NOTHING, moved: 180_000, closing: 180_000, told: 1 })
  })

  it('says which verifikat it cannot read, and what an ingående balans has on the fund that no verifikat explains', () => {
    const either = voucher('2025-12-31', [['1310', 500_000, 0], ['1350', 400_000, 0], ['1930', 0, 600_000], ['2085', 0, 300_000]])
    expect(read2025([either]).unread).toEqual([{ voucher: `${either.voucher} (2025-12-31)`, accounts: ['1310', '1350'] }])
    // Also when the holdings have moved to other accounts since.
    const moved = voucher('2025-12-31', [['1330', 500_000, 0], ['1310', 0, 500_000], ['1336', 400_000, 0], ['1350', 0, 400_000]])
    expect(read2025([either, moved]).unread[0].accounts).toEqual(expect.arrayContaining(['1330', '1336']))

    const brought: Lines = [['1310', 800_000, 0], ['2081', 0, 500_000], ['2085', 0, 300_000]]
    const first = openingBalance('2024-01-01', brought)
    const next = openingBalance('2025-01-01', brought)
    expect(read2025([first, next])).toEqual({ opening: new Map(), changes: [], unexplained: [], unread: [], reserveBroughtIn: 300_000 })
    // One that was replaced is not read, nor is its storno.
    const wrong = openingBalance('2024-01-01', [['1310', 900_000, 0], ['2081', 0, 500_000], ['2085', 0, 400_000]])
    expect(read2025([wrong, storno('2024-01-01', wrong), first, next]).reserveBroughtIn).toBe(300_000)
  })
})
