/**
 * The key ratios the K3 flerårsöversikt prints, each with its definition
 * (the taxonomy's Nyckeltalsdefinitioner, which Bolagsverket's K3 example 1
 * gives in note 1). One list: note 1 defines exactly these
 * (keyRatioDefinitions, the matrix's pr.nyckeltal), and the flerårsöversikt's
 * ratio columns (the FlerarsoversiktRow fields in percent) are held to it by
 * test.
 */
import { LATENT_TAX_DEFAULT_RATE } from '@/lib/bokslut/tax-provision/latent-tax-calculator'
import type { FlerarsoversiktRow } from './types'

export interface K3KeyRatio {
  /** The flerårsöversikt's column. */
  field: keyof FlerarsoversiktRow
  label: string
  /** The definition, inside a sentence ("Soliditet är ..."). */
  definition: string
}

const percent = (rate: number) => (rate * 100).toLocaleString('sv-SE', { maximumFractionDigits: 1 })

export const K3_KEY_RATIOS: readonly K3KeyRatio[] = [
  {
    field: 'soliditet_pct',
    label: 'Soliditet',
    // As calculateSoliditet (build-data.ts) computes it: eget kapital plus
    // the obeskattade reserver less the uppskjuten skatt on them, over summa
    // tillgångar.
    definition: `eget kapital och obeskattade reserver med avdrag för uppskjuten skatt på de obeskattade reserverna (${percent(LATENT_TAX_DEFAULT_RATE)} procent), i procent av balansomslutningen`,
  },
]

/** Note 1's paragraph of key ratio definitions. */
export function keyRatioDefinitions(): string {
  return `Nyckeltalsdefinitioner: ${K3_KEY_RATIOS.map((ratio) => `${ratio.label} är ${ratio.definition}.`).join(' ')}`
}
