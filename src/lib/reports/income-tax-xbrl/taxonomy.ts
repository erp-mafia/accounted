import { ISO_DATE_RE } from '@/lib/invariants'
import usagePeriods from './generated/taxonomy-periods.json'
import type { IncomeTaxForm } from './element-map'

/**
 * Which taxonomy version an inkomstdeklaration in XBRL uses, per räkenskapsår.
 *
 * "Angivna versioner av taxonomierna MÅSTE användas vid upprättande av
 * instansdokument. ... Där framgår vilken taxonomiversion som ska användas
 * för respektive räkenskapsår." (Tillämpningsanvisning, Inkomstdeklarationer
 * med bilagor i XBRL-format v1.2, 2.1.1.) Where it says so is Skatteverket's
 * "Användningsperioder för olika taxonomiversioner" v1.2, the table
 * generated/taxonomy-periods.json is derived from by
 * scripts/generate-income-tax-xbrl-map.ts: per blankett, the versions and
 * the räkenskapsår ends each one is used for (INK2 2026-08-31 for
 * räkenskapsår ending 2026-09-01 and later, 2024-09-12 for 2024-09-01 to
 * 2026-08-31, and so on). The service takes nothing earlier: "Tidigaste
 * deklarationsperioden som tjänsten stödjer är 2020P4 för INK2 och 2024P4
 * för INK3 och INK4" (Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04, 2.3),
 * which is where the table starts.
 */

export interface TaxonomyUsagePeriod {
  /** 'INK2', 'INK3', 'INK4' or a bilaga ('N3B', 'N4', ...). */
  blankett: string
  /** Skatteverket's blankett number, e.g. '2002' for INK2. */
  skvNr: string
  /** The form's utgåva the version follows, e.g. '34'. */
  utgava: string
  /** The taxonomy version, e.g. '2026-08-31'. */
  taxonomyVersion: string
  /** The table's "Används för period", e.g. '2024P4 - 2026P3' or '2026P4 -'. */
  perioder: string
  /** The first räkenskapsår end the version is used for. */
  rakenskapsarSlutarFrom: string
  /** The last one; null while the version is the current one. */
  rakenskapsarSlutarTom: string | null
}

export const TAXONOMY_USAGE_PERIODS: readonly TaxonomyUsagePeriod[] = usagePeriods.rows

/**
 * The taxonomy version Skatteverket's table gives the form for the
 * räkenskapsår ending `raTom` (YYYY-MM-DD), or null when the table has none:
 * a räkenskapsår ending before 2020-09-01 for INK2 or 2024-09-01 for INK3.
 */
export function taxonomyFor(form: IncomeTaxForm, raTom: string): TaxonomyUsagePeriod | null {
  if (!ISO_DATE_RE.test(raTom)) throw new Error(`raTom must be YYYY-MM-DD, not "${raTom}"`)
  return (
    TAXONOMY_USAGE_PERIODS.find(
      (row) =>
        row.blankett === form &&
        raTom >= row.rakenskapsarSlutarFrom &&
        (row.rakenskapsarSlutarTom === null || raTom <= row.rakenskapsarSlutarTom),
    ) ?? null
  )
}
