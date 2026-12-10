/**
 * Note 1 defines exactly the key ratios the K3 flerårsöversikt prints, from
 * one list (k3-key-ratios.ts), as Bolagsverket's K3 example 1 gives them
 * under Nyckeltalsdefinitioner.
 */
import { describe, expect, it } from 'vitest'
import { LATENT_TAX_DEFAULT_RATE } from '@/lib/bokslut/tax-provision/latent-tax-calculator'
import { K3_KEY_RATIOS, keyRatioDefinitions } from '../k3-key-ratios'
import multiYearSnapshot from './arsredovisning-k3-multiyear-snapshot.json'

describe('the K3 key ratio definitions', () => {
  // The flerårsöversikt of a K3 report as the builder leaves it: a column
  // in percent is a key ratio, and each one has its definition.
  it('define every column in percent of the K3 flerårsöversikt, and nothing else', () => {
    const columns = new Set(multiYearSnapshot.flerarsoversikt.flatMap((row) => Object.keys(row)))
    const ratios = [...columns].filter((column) => column.endsWith('_pct'))
    expect(ratios.length).toBeGreaterThan(0)
    expect(K3_KEY_RATIOS.map((ratio) => ratio.field).sort()).toEqual(ratios.sort())
  })

  // As calculateSoliditet computes it: eget kapital plus the obeskattade
  // reserver less the deferred tax on them, over summa tillgångar.
  it('defines soliditet as it is computed, with the tax rate it uses', () => {
    expect(LATENT_TAX_DEFAULT_RATE).toBe(0.206)
    expect(keyRatioDefinitions()).toBe(
      'Nyckeltalsdefinitioner: Soliditet är eget kapital och obeskattade reserver med avdrag för uppskjuten skatt på de obeskattade reserverna (20,6 procent), i procent av balansomslutningen.',
    )
  })
})
