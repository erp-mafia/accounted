/** The verifikat one at a time; whole reports are in holding-write-down-note.test.ts. */
import { describe, expect, it } from 'vitest'
import type { HoldingVoucher } from '../financial-asset-revaluations'
import { holdingWriteDowns, type HoldingWriteDowns } from '../holding-write-downs'

const POST = 'AndraLangfristigaFordringar'
const NONE: HoldingWriteDowns = {
  opening: 0,
  assumed: 0,
  written: 0,
  released: 0,
  left: 0,
  movedOut: 0,
  movedIn: 0,
  corrected: 0,
  excess: 0,
  corrections: [],
  interpreted: [],
  interpretedInYear: false,
  partSold: false,
  allSold: false,
  unsettled: [],
}

const voucher = (id: string, entry_date: string, description: string, lines: Array<[string, number, number]>, more: Partial<HoldingVoucher> = {}): HoldingVoucher => ({
  id,
  voucher: id,
  entry_date,
  description,
  source_type: 'manual',
  reverses_id: null,
  lines: lines.map(([account_number, debit, credit]) => ({ account_number, debit, credit })),
  ...more,
})
const read = (vouchers: HoldingVoucher[]) =>
  holdingWriteDowns(vouchers, ['2023-01-01', '2024-01-01'], {
    postOf: (account) => (account >= '1380' && account <= '1389' ? POST : null),
    isImpairment: (account) => account === '1389',
  }).get(POST)

const PAID = voucher('A1', '2023-02-01', 'Insättning', [['1385', 1000, 0], ['1930', 0, 1000]])
const storno = (of: string, date: string, lines: Array<[string, number, number]>) =>
  voucher('S1', date, `Makulering av ${of}`, lines, { source_type: 'storno', reverses_id: of })

describe('holdingWriteDowns', () => {
  it('is empty without nedskrivningar on the holdings', () => {
    expect(read([PAID])).toBeUndefined()
    expect(read([PAID, voucher('A2', '2024-06-30', 'Nedskrivning', [['8272', 300, 0], ['1389', 0, 300]])])).toBeUndefined()
  })

  it('reads a storno in the same year as nothing, and one in a later year as an återföring', () => {
    const down = voucher('A2', '2023-12-31', 'Bokslut', [['8272', 300, 0], ['1385', 0, 300]])
    const back: Array<[string, number, number]> = [['1385', 300, 0], ['8272', 0, 300]]
    expect(read([PAID, down, storno('A2', '2023-12-31', back)])).toBeUndefined()
    expect(read([PAID, down, storno('A2', '2024-01-31', back)])).toEqual({ ...NONE, opening: 300, released: 300 })
  })

  it('reads the storno of a nedskrivning named in its text as its verifikat, though its own text does not say so', () => {
    const down = voucher('A2', '2023-12-31', 'Nedskrivning', [['8228', 300, 0], ['1385', 0, 300]])
    expect(read([PAID, down, storno('A2', '2024-01-31', [['1385', 300, 0], ['8228', 0, 300]])])).toEqual({
      ...NONE,
      opening: 300,
      released: 300,
      interpreted: ['A2 (2023-12-31)', 'S1 (2024-01-31)'],
      interpretedInYear: true,
    })
  })

  it('knows a holding from before the books by their ingående balans', () => {
    const opening = voucher('IB', '2024-01-01', 'Ingående balans', [['1385', 700, 0], ['2091', 0, 700]], { source_type: 'opening_balance' })
    const back = voucher('A2', '2024-12-31', 'Bokslut', [['1385', 200, 0], ['8282', 0, 200]])
    expect(read([opening, back])).toEqual({ ...NONE, opening: 200, assumed: 200, released: 200 })
    // A holding bought in the books had nothing more to take back: it stays as booked.
    expect(read([PAID, back])).toEqual({ ...NONE, excess: 200 })
  })

  it('leaves out what went in a year whose verifikat are not in the books', () => {
    const down = voucher('A2', '2023-12-31', 'Bokslut', [['8272', 300, 0], ['1385', 0, 300]])
    const opening = voucher('IB', '2024-01-01', 'Ingående balans', [['1380', 500, 0], ['2091', 0, 500]], { source_type: 'opening_balance' })
    expect(read([PAID, down, opening])).toBeUndefined()
  })

  it('reads an ingående balans above the books by the nedskrivning as made before it, and says of any that it is not known', () => {
    const down = voucher('A2', '2023-12-31', 'Bokslut', [['8272', 300, 0], ['1385', 0, 300]])
    const opening = (account: string, amount: number) => voucher('IB', '2024-01-01', 'Ingående balans', [[account, amount, 0], ['2091', 0, amount]], { source_type: 'opening_balance' })
    expect(read([PAID, down, opening('1385', 1000)])).toEqual({ ...NONE, unsettled: ['IB (2024-01-01)'] })
    expect(read([PAID, down, opening('1385', 1200)])).toEqual({ ...NONE, opening: 300, unsettled: ['IB (2024-01-01)'] })
    expect(read([PAID, down, opening('1385', 700)])).toEqual({ ...NONE, opening: 300 })
    // Regrouped to another account of the post, it has its nedskrivning with it.
    expect(read([PAID, down, opening('1380', 700)])).toEqual({ ...NONE, opening: 300 })
  })

  it('takes a move to the account of nedskrivningar back with its storno', () => {
    const down = voucher('A2', '2023-06-30', 'Bokslut', [['8272', 300, 0], ['1385', 0, 300]])
    const moved = voucher('A3', '2023-12-31', 'Omföring', [['1385', 300, 0], ['1389', 0, 300]])
    expect(read([PAID, down, moved, storno('A3', '2024-02-01', [['1389', 300, 0], ['1385', 0, 300]])])).toEqual({ ...NONE, movedIn: 300 })
    // Without one, the same lines are a holding that is gone with its nedskrivning.
    expect(read([PAID, down, moved, voucher('A4', '2024-02-01', 'Konkurs', [['1389', 300, 0], ['1385', 0, 300]])])).toBeUndefined()
  })

  it('keeps apart what was written down on two holdings that were on the account one after the other', () => {
    const first = [PAID, voucher('A2', '2023-12-31', 'Bokslut', [['8272', 300, 0], ['1385', 0, 300]]), voucher('A3', '2024-01-15', 'Värdeökning', [['1385', 200, 0], ['8223', 0, 200]])]
    const gone = voucher('A4', '2024-02-15', 'Konkurs', [['8223', 900, 0], ['1385', 0, 900]])
    const next = voucher('A5', '2024-03-15', 'Insättning', [['1385', 1000, 0], ['1930', 0, 1000]])
    const down = (amount: number) => voucher('A6', '2024-04-15', 'Bokslut', [['8272', amount, 0], ['1385', 0, amount]])
    const back = voucher('A7', '2024-05-15', 'Bokslut', [['1385', 200, 0], ['8282', 0, 200]])
    const raised = voucher('A8', '2024-06-15', 'Värdeökning', [['1385', 200, 0], ['8223', 0, 200]])
    expect(read([...first, gone, next, down(200), raised])).toMatchObject({ opening: 300, written: 200, released: 400, left: 100, unsettled: [] })
    expect(read([...first, gone, next, down(400), back, raised])).toMatchObject({ opening: 300, written: 400, released: 600, left: 100, unsettled: [] })
    // The same when the first one moved to another account.
    const moved = voucher('A4', '2024-02-15', 'Omföring', [['1384', 900, 0], ['1385', 0, 900]])
    const later = voucher('A9', '2024-07-15', 'Bokslut', [['8272', 200, 0], ['1385', 0, 200]])
    expect(read([...first, moved, next, down(200), raised, later])).toMatchObject({ opening: 300, written: 400, released: 400, unsettled: [] })
  })
})
