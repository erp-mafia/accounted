import type { TrialBalanceRow } from '@/types'
import { computeSarskildLoneskattUnderlag } from '@/lib/reports/ink2/sarskild-loneskatt-underlag'
import type { Ink3Field } from './types'

/**
 * The first page of Inkomstdeklaration 3 (INK3M), which every förening signs
 * and sends, also when it files only INK3SUF (Skatteverket, "Så fyller du i
 * Inkomstdeklaration 3": "Du ska alltid skriva under och skicka in första
 * sidan av inkomstdeklarationen."). It has no SRU field codes, so its rutor
 * are keyed by the printed number.
 *
 *   1.1/1.2   INK3S 7.9/7.10 ("enligt p. 2.16 eller 7.9").
 *   1.3/1.4   the underlag för särskild löneskatt på pensionskostnader, read
 *             from the pension accounts the way INK2 1.4/1.5 reads it
 *             (lib/reports/ink2/sarskild-loneskatt-underlag.ts); the user's
 *             figure replaces it ("Underlaget kan du få från
 *             tjänstepensionsförsäkringsbolaget").
 *   1.7-1.14  fastighetsavgift and fastighetsskatt: entered. Skatteverket has
 *             filled them in on the return it sends out.
 *   1.15      skattereduktion: gåva in the 2026P4 edition; förnybar el in
 *             kilowattimmar in 2025P4. Entered.
 *
 * 1.5 and 1.6 (avkastningsskatt) are not in the underlag.
 */

export type Ink3FirstPageGroup =
  | 'inkomstskatt'
  | 'sarskild_loneskatt'
  | 'fastighetsavgift'
  | 'fastighetsskatt'
  | 'skattereduktion'

export interface Ink3FirstPageField {
  /** The printed ruta, e.g. '1.3'. */
  ruta: string
  group: Ink3FirstPageGroup
  /** Skatteverket's label (Swedish in both locales). */
  label: string
  /** Kronor, or kilowattimmar for 1.15 förnybar el. */
  unit: 'kr' | 'kWh'
  /** What to write on the first page; null for an empty input. */
  value: number | null
  /** What INK3S or the books give before any override; null for a pure input. */
  computed: number | null
  source: 'books' | 'computed' | 'input' | 'override'
  /** The user may enter or replace the value; false for 1.1/1.2, which follow INK3S. */
  overridable: boolean
}

/** The rutor the user can enter, stored in ink3_underlag_inputs.first_page. */
export const INK3_FIRST_PAGE_INPUT_RUTOR = [
  '1.3',
  '1.4',
  '1.7',
  '1.8',
  '1.9',
  '1.10',
  '1.11',
  '1.12',
  '1.13',
  '1.14',
  '1.15',
] as const
export type Ink3FirstPageInputRuta = (typeof INK3_FIRST_PAGE_INPUT_RUTOR)[number]

/**
 * 1.15 förnybar el (2025P4): "Du ska aldrig fylla i mer än 30 000
 * kilowattimmar." (Skatteverket, "Så fyller du i Inkomstdeklaration 3").
 */
export const INK3_RENEWABLE_POWER_MAX_KWH = 30_000

interface RutaDefinition {
  ruta: string
  group: Ink3FirstPageGroup
  label: string
}

const RUTOR: readonly RutaDefinition[] = [
  { ruta: '1.1', group: 'inkomstskatt', label: 'Överskott enligt p. 2.16 eller 7.9' },
  { ruta: '1.2', group: 'inkomstskatt', label: 'Underskott enligt p. 2.17 eller 7.10' },
  { ruta: '1.3', group: 'sarskild_loneskatt', label: 'Underlag för särskild löneskatt på pensionskostnader' },
  { ruta: '1.4', group: 'sarskild_loneskatt', label: 'Negativt underlag för särskild löneskatt på pensionskostnader' },
  { ruta: '1.7', group: 'fastighetsavgift', label: 'Småhus/ägarlägenhet' },
  { ruta: '1.8', group: 'fastighetsavgift', label: 'Hyreshus: bostäder' },
  { ruta: '1.9', group: 'fastighetsskatt', label: 'Småhus/ägarlägenhet: tomtmark, byggnad under uppförande' },
  { ruta: '1.10', group: 'fastighetsskatt', label: 'Hyreshus: tomtmark, bostäder under uppförande' },
  { ruta: '1.11', group: 'fastighetsskatt', label: 'Hyreshus: lokaler' },
  { ruta: '1.12', group: 'fastighetsskatt', label: 'Industrienhet och elproduktionsenhet: värmekraftverk' },
  { ruta: '1.13', group: 'fastighetsskatt', label: 'Elproduktionsenhet: vattenkraftverk' },
  { ruta: '1.14', group: 'fastighetsskatt', label: 'Elproduktionsenhet: vindkraftverk' },
]

/** Whether 1.15 is förnybar el (kWh) in this edition, rather than gåva. */
export function ink3FirstPageRenewablePower(edition: string): boolean {
  return edition === '2025P4'
}

function amountOf(field: Ink3Field | undefined): number {
  return typeof field?.value === 'number' ? field.value : 0
}

export interface Ink3FirstPageInput {
  /** The field table's edition, e.g. '2026P4'. */
  edition: string
  /** INK3S 7.9 and 7.10 as the underlag fills them. */
  surplus: { profit: Ink3Field | undefined; loss: Ink3Field | undefined }
  /** The year's trial balance before the resultatavslut. */
  preClosingRows: readonly TrialBalanceRow[]
  /** The user's figures by ruta. */
  entered: Readonly<Record<string, number>>
}

export function computeInk3FirstPage(input: Ink3FirstPageInput): {
  fields: Ink3FirstPageField[]
  warnings: string[]
} {
  const warnings: string[] = []
  const slp = computeSarskildLoneskattUnderlag(input.preClosingRows)
  const fromBooks: Record<string, number> = { '1.3': slp.underlag, '1.4': slp.negativtUnderlag }
  const fromInk3s: Record<string, number> = {
    '1.1': amountOf(input.surplus.profit),
    '1.2': amountOf(input.surplus.loss),
  }

  const definitions: RutaDefinition[] = [
    ...RUTOR,
    ink3FirstPageRenewablePower(input.edition)
      ? { ruta: '1.15', group: 'skattereduktion', label: 'Förnybar el (kilowattimmar)' }
      : { ruta: '1.15', group: 'skattereduktion', label: 'Gåva' },
  ]

  const fields = definitions.map((def): Ink3FirstPageField => {
    const unit = def.ruta === '1.15' && ink3FirstPageRenewablePower(input.edition) ? 'kWh' : 'kr'
    const entered = input.entered[def.ruta]
    const hasEntered = typeof entered === 'number' && Number.isFinite(entered)
    if (def.ruta in fromInk3s) {
      const value = fromInk3s[def.ruta]
      return { ...def, unit, value, computed: value, source: 'computed', overridable: false }
    }
    if (def.ruta in fromBooks) {
      const computed = fromBooks[def.ruta]
      return {
        ...def,
        unit,
        value: hasEntered ? entered : computed,
        computed,
        source: hasEntered ? 'override' : 'books',
        overridable: true,
      }
    }
    return { ...def, unit, value: hasEntered ? entered : null, computed: null, source: 'input', overridable: true }
  })

  const slpEntered = typeof input.entered['1.3'] === 'number' || typeof input.entered['1.4'] === 'number'
  if (slp.warnings.length > 0 && !slpEntered) {
    warnings.push(
      'Ruta 1.3 och 1.4 (särskild löneskatt på pensionskostnader) är räknade på pensionskostnaderna på konto 7410-7419, men den bokförda särskilda löneskatten eller andra pensionskonton (742x-749x) stämmer inte med det. Kontrollera underlaget och ange det i ruta 1.3 om det skiljer sig. Underlaget kan du få från tjänstepensionsförsäkringsbolaget.',
    )
  }

  return { fields, warnings }
}
