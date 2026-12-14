import { describe, it, expect } from 'vitest'
import { ink1Transfers, neResult } from '../enskild-firma/ink1-transfers'

const NONE = { R30: 0, R31: 0, R36: 0, R37: 0, R38: 0, R47: 0, R48: 0 }

describe('neResult: R47 or R48, "Här summerar du R12-R46"', () => {
  it('is an överskott in R47 when R42 exceeds the schablonavdrag', () => {
    expect(neResult(200_000, 50_000)).toEqual({ R47: 150_000, R48: 0 })
  })

  it('is an underskott in R48, without its sign, when R42 is negative', () => {
    expect(neResult(-30_000, 0)).toEqual({ R47: 0, R48: 30_000 })
  })

  it('is 0 in both at break-even', () => {
    expect(neResult(0, 0)).toEqual({ R47: 0, R48: 0 })
  })
})

describe('ink1Transfers: where the NE results go on Inkomstdeklaration 1', () => {
  it('sends an active överskott to 10.1 and lists the other transfers in the declaration order', () => {
    const rows = ink1Transfers({ ...NONE, R47: 150_000, R38: 20_000, R30: 9_000, R36: 40_000 }, false)
    expect(rows.map((row) => [row.ruta, row.punkt, row.amount])).toEqual([
      ['R47', '10.1', 150_000],
      ['R38', '10.6', 20_000],
      ['R30', '11.1', 9_000],
      ['R36', '12.1', 40_000],
    ])
  })

  it('sends a passive result to 10.3 and 10.4', () => {
    expect(ink1Transfers({ ...NONE, R47: 10_000 }, true)).toEqual([
      { ruta: 'R47', punkt: '10.3', label: 'Överskott av passiv näringsverksamhet', amount: 10_000 },
    ])
    expect(ink1Transfers({ ...NONE, R48: 4_000 }, true)).toEqual([
      { ruta: 'R48', punkt: '10.4', label: 'Underskott av passiv näringsverksamhet', amount: 4_000 },
    ])
  })

  it('sends an active underskott to 10.2, and negativ räntefördelning and a minskning to 11.2 and 12.2', () => {
    const rows = ink1Transfers({ ...NONE, R48: 30_000, R31: 2_000, R37: 5_000 }, false)
    expect(rows.map((row) => [row.ruta, row.punkt])).toEqual([
      ['R48', '10.2'],
      ['R31', '11.2'],
      ['R37', '12.2'],
    ])
  })

  it('lists nothing when every amount is 0', () => {
    expect(ink1Transfers(NONE, false)).toEqual([])
  })
})
