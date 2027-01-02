import type { SupabaseClient } from '@supabase/supabase-js'
import { resolvePreviousFiscalPeriod } from '@/lib/core/bookkeeping/period-service'
import { createLogger } from '@/lib/logger'
import { truncateToWholeKronor } from '@/lib/money'

const log = createLogger('reports/prior-year-deficit')

/**
 * Last year's underskott as this app's INK2 for that year declares it
 * (point 1.2: INK2S 4.16 plus 4.14 c), for a year whose 4.14 a is empty.
 *
 * Without the underskottsregister (BOLAGET), 4.14 a is only what the owner
 * types in the year-end step, so an owner who forgets it declares the whole
 * överskott and pays bolagsskatt on income the deficit should have covered.
 * The figure is not entered for them: Skatteverket's beslut fastställer the
 * underskott, which can differ (a beloppsspärr after an ownership change, a
 * deficit already used), so it is said, with where it comes from, and left to
 * the owner to enter.
 *
 * The previous fiscal year is the one ending the day before this one starts
 * (resolvePreviousFiscalPeriod): a deficit from a year across a gap is not
 * last year's.
 */
export interface PriorYearDeficit {
  fiscalPeriodName: string
  /** Whole kronor, INK2 1.2 of that year (INK2S 4.16 plus 4.14 c). */
  deficit: number
}

/** The underskott, null when there is none, or 'unread' when last year could not be read. */
export async function priorYearDeficit(
  supabase: SupabaseClient,
  companyId: string,
  current: { period_start: string; previous_period_id?: string | null },
  declarationOf: (fiscalPeriodId: string) => Promise<{ ink2s: { '7770': number; '7672'?: number } }>,
): Promise<PriorYearDeficit | 'unread' | null> {
  try {
    const previous = await resolvePreviousFiscalPeriod<{ id: string; name: string; period_end: string }>(
      supabase,
      companyId,
      { period_start: current.period_start, previous_period_id: current.previous_period_id ?? null },
      'id, name, period_end',
    )
    if (!previous) return null
    // INK2 1.2: 4.16 plus the koncernbidragsspärrat 4.14 c.
    const { ink2s } = await declarationOf(previous.id)
    const deficit = truncateToWholeKronor((ink2s['7770'] ?? 0) + (ink2s['7672'] ?? 0))
    return deficit > 0 ? { fiscalPeriodName: previous.name, deficit } : null
  } catch (err) {
    // The declaration must not fail on a reminder, but silence would read as
    // a last year without an underskott.
    log.warn('last year not read; the declaration says that its underskott was not checked', {
      companyId,
      message: err instanceof Error ? err.message : String(err),
    })
    return 'unread'
  }
}

/** The reminder, in the words the declaration and the tax proposal both use. */
export function priorYearDeficitWarning(hint: PriorYearDeficit | 'unread'): string {
  if (hint === 'unread') {
    return 'Kunde inte kontrolleras: om förra räkenskapsåret slutade med ett underskott att dra av i punkt 4.14a, som är 0 kr. Ladda om sidan för att försöka igen, eller titta i slutskattebeskedet för det året innan skatten bokförs och deklarationen lämnas in. Finns ett outnyttjat underskott där: ange det under skattemässiga justeringar i bokslutets steg Dispositioner.'
  }
  return `Förra räkenskapsåret (${hint.fiscalPeriodName}) slutade med ett underskott på ${hint.deficit} kr enligt dess deklaration i Accounted, men punkt 4.14a (outnyttjat underskott från föregående år) är 0 kr. Stämmer underskottet med slutskattebeskedet och har det inte redan utnyttjats: ange det under skattemässiga justeringar i bokslutets steg Dispositioner, så sjunker överskottet och skatten.`
}
