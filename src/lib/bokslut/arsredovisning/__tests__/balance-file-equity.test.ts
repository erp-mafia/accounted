import { describe, expect, it } from 'vitest'
import {
  STATED_EQUITY_KINDS,
  STATED_EQUITY_POSTS,
  mergePreviousYearEquityMovements,
  normalizePreviousYearEquityMovements,
  statedEquityAmountIssue,
  statedEquityRowsSum,
  statedEquityRowsTie,
} from '../balance-file-equity'
import { EQUITY_MOVEMENT_KINDS } from '../equity-kinds'
import { k3EquityPosts } from '../k3-presentation'

describe('what a stated movement names', () => {
  it('names every post of the K3 specification, of an aktiebolag and of an ekonomisk förening', () => {
    const concepts = [...k3EquityPosts('aktiebolag'), ...k3EquityPosts('ekonomisk_forening')].map((post) => post.concept)
    expect(new Set(STATED_EQUITY_POSTS)).toEqual(new Set(concepts))
  })

  it("offers every row but Årets resultat, which the file's #RES gives, and Övriga förändringar, which is what is left", () => {
    expect(STATED_EQUITY_KINDS).not.toContain('arets_resultat')
    expect(STATED_EQUITY_KINDS).not.toContain('ovrigt')
    expect(STATED_EQUITY_KINDS).toHaveLength(EQUITY_MOVEMENT_KINDS.length - 5)
    expect(STATED_EQUITY_KINDS).toEqual(expect.arrayContaining(['utdelning', 'aktieagartillskott', 'nyemission', 'fondemission', 'resultatdisposition']))
  })

  it('leaves out the K3 rows read from verifikat alone, so the narrative save takes the rows it always took, K2 included', () => {
    for (const kind of ['minskning_aktiekapital', 'minskning_bunden_overkursfond', 'upplosning_uppskrivningsfond']) {
      expect(STATED_EQUITY_KINDS).not.toContain(kind)
    }
    expect(STATED_EQUITY_KINDS).toEqual([
      'rattelse_av_fel',
      'andrad_redovisningsprincip',
      'resultatdisposition',
      'utdelning',
      'aktieagartillskott',
      'aterbetalt_tillskott',
      'nyemission',
      'insatser_inbetalda',
      'insatser_aterbetalda',
      'andra_vardeoverforingar',
      'fondemission',
      'forandring_reservfond',
      'tackning_forlust',
      'aktivering_utvecklingsutgifter',
      'upplosning_fond_utvecklingsutgifter',
      'omforing',
      'uppskrivning',
      'verkligt_varde',
      'skatteeffekt',
      'ovriga_direkt_mot_eget_kapital',
    ])
  })

  it('takes whole kronor only: the specification prints whole kronor', () => {
    expect(statedEquityAmountIssue(-150_000)).toBeNull()
    expect(statedEquityAmountIssue(0)).toBeNull()
    expect(statedEquityAmountIssue(100.5)).toBe('Ange beloppet i hela kronor.')
  })
})

describe('normalizePreviousYearEquityMovements', () => {
  it('keeps known posts and rows with an amount, in whole kronor', () => {
    expect(
      normalizePreviousYearEquityMovements({
        BalanseratResultat: { utdelning: -150_000, aktieagartillskott: 50_000, nyemission: 0, arets_resultat: 10, okand: 5 },
        Aktiekapital: { nyemission: 25_000.4 },
        Okand: { utdelning: -1 },
        Overkursfond: {},
        Reservfond: { omforing: 'x' },
      }),
    ).toEqual({ BalanseratResultat: { utdelning: -150_000, aktieagartillskott: 50_000 }, Aktiekapital: { nyemission: 25_000 } })
  })

  it.each([null, undefined, [], 'x', 3])('reads %j as nothing stated', (value) => {
    expect(normalizePreviousYearEquityMovements(value)).toEqual({})
  })
})

describe('mergePreviousYearEquityMovements', () => {
  const stored = { BalanseratResultat: { utdelning: -150_000, aktieagartillskott: 50_000 }, Aktiekapital: { nyemission: 25_000 } }

  it('replaces a row sent, removes a row sent as null and keeps what is not named', () => {
    expect(mergePreviousYearEquityMovements(stored, { BalanseratResultat: { utdelning: -120_000, aktieagartillskott: null } })).toEqual({
      BalanseratResultat: { utdelning: -120_000 },
      Aktiekapital: { nyemission: 25_000 },
    })
  })

  it('removes a post sent as null, and everything when the save is null', () => {
    expect(mergePreviousYearEquityMovements(stored, { Aktiekapital: null })).toEqual({ BalanseratResultat: stored.BalanseratResultat })
    expect(mergePreviousYearEquityMovements(stored, null)).toEqual({})
  })

  it('adds a post to nothing stored', () => {
    expect(mergePreviousYearEquityMovements(null, { OverkursfondBunden: { nyemission: 75_000 } })).toEqual({ OverkursfondBunden: { nyemission: 75_000 } })
  })
})

describe('statedEquityRowsTie', () => {
  const target = (unexplained_exact: number) => ({ unexplained_exact })

  it('ties when the rows sum to what the file does not show of the post', () => {
    const rows = { utdelning: -150_000, aktieagartillskott: 50_000 }
    expect(statedEquityRowsSum(rows)).toBe(-100_000)
    expect(statedEquityRowsTie(target(-100_000), rows)).toBe(true)
    expect(statedEquityRowsTie(target(-150_000), rows)).toBe(false)
  })

  it('ties a dividend and a tillskott of the same amount to a post the file shows unchanged', () => {
    expect(statedEquityRowsTie(target(0), { utdelning: -50_000, aktieagartillskott: 50_000 })).toBe(true)
    // A post the specification does not list is one the file shows all of.
    expect(statedEquityRowsTie(undefined, { utdelning: -50_000, aktieagartillskott: 50_000 })).toBe(true)
    expect(statedEquityRowsTie(target(0), undefined)).toBe(true)
    expect(statedEquityRowsTie(target(25_000), undefined)).toBe(false)
  })

  it('ties whole kronor less than a krona from what the file leaves to the öre: the rest is rounding', () => {
    // A dividend of 100 000 kr and a debit of 0,60 kr on the same post.
    expect(statedEquityRowsTie(target(-100_000.6), { utdelning: -100_000 })).toBe(true)
    expect(statedEquityRowsTie(target(-100_000.6), { utdelning: -100_001 })).toBe(true)
    expect(statedEquityRowsTie(target(-100_000.6), { utdelning: -99_999 })).toBe(false)
    expect(statedEquityRowsTie(target(-100_000.6), { utdelning: -99_998 })).toBe(false)
    // A krona or more is a movement still to state.
    expect(statedEquityRowsTie(target(-100_001), { utdelning: -100_000 })).toBe(false)
    // Less than a krona needs no rows.
    expect(statedEquityRowsTie(target(0.6), undefined)).toBe(true)
    expect(statedEquityRowsTie(target(-0.99), {})).toBe(true)
    expect(statedEquityRowsTie(target(1), undefined)).toBe(false)
  })
})
