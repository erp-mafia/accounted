/**
 * declaration-tie: what the checks behind INK2R, INK3R and the NE-bilaga say.
 */
import { describe, it, expect } from 'vitest'
import { agreesInBooks, checkBalanceWarning, checkResultWarning, comparedAmount, resultLeftWarning } from '../declaration-tie'

/** The text with ordinary spaces and minus signs where an amount has no-break and typographic ones. */
const plain = (text: string | null) => text?.replace(/\u00a0/g, ' ').replace(/\u2212/g, '-')

describe('declaration-tie', () => {
  it('agrees within 2 kr, and no further', () => {
    expect(agreesInBooks(316_995.5, 316_993.5)).toBe(true)
    expect(agreesInBooks(316_995.5, 316_993.49)).toBe(false)
  })

  it('prints an amount with its öre and its sign, and an empty account without one', () => {
    expect(plain(comparedAmount(316_995.5))).toBe('316 995,50 kr')
    expect(plain(comparedAmount(-5_000.9))).toBe('-5 000,90 kr')
    // An account with nothing on it, read with its sign turned; and what adding öre leaves.
    expect(plain(comparedAmount(-0))).toBe('0,00 kr')
    expect(plain(comparedAmount(-1e-9))).toBe('0,00 kr')
  })

  it('names an empty closing account as 0 kr', () => {
    expect(plain(checkResultWarning(316_995.5, -0, '2099'))).toBe(
      'Årets resultat enligt resultaträkningen (316 995,50 kr) stämmer inte med det bokförda resultatet på konto 2099 (0,00 kr). Differensen är 316 995,50 kr, före avrundning till hela kronor.',
    )
  })

  it('says nothing about a balance sheet with nothing in it', () => {
    expect(checkBalanceWarning(0, 0)).toBeNull()
  })

  it.each([
    ['a profit never moved', 442_000, '442 000,00 kr'],
    ['a loss never moved', -80_000.4, '-80 000,40 kr'],
    ['a profit moved twice', -316_995.5, '-316 995,50 kr'],
  ])('says what is left on the result accounts after %s', (_case, left, amount) => {
    expect(plain(resultLeftWarning(left))).toBe(
      `Räkenskapsåret är stängt men ${amount} finns kvar på resultatkontona, så årets resultat är inte rätt fört till eget kapital. Kontrollera bokslutet innan deklarationen lämnas in.`,
    )
  })

  it('says nothing about an öresutjämning left on the result accounts', () => {
    expect(resultLeftWarning(0.5)).toBeNull()
  })
})
