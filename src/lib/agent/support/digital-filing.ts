import { supportsIxbrl } from '@/lib/company/entity-type'
import { flagEnabled } from '@/lib/env/public-flags'
import type { EntityType } from '@/types'

/** The button that files the årsredovisning, as the filing page labels it (digital_filing.submit_check_and_send). */
const FILE_LABEL = { sv: 'Kontrollera och skicka in', en: 'Check and send' } as const

/**
 * What the support assistant is told about filing the årsredovisning with
 * Bolagsverket. The page texts hold the filing section's every state at once,
 * "not turned on in this installation" included, so without this the
 * assistant told a person who was filing that Accounted cannot do it.
 *
 * Null while the release gate is closed (the page texts are right then) and
 * for a form that is not filed digitally.
 */
export function digitalFilingLines(entityType: EntityType): string | null {
  if (!flagEnabled(process.env.NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED) || !supportsIxbrl(entityType)) return null
  return [
    'Digital inlämning till Bolagsverket:',
    '- Den är öppen i Accounted för en årsredovisning enligt K2. Säg aldrig att den inte är aktiverad, väntar på avtal eller kommer snart, fast sidtexterna har texter om det. Gäller frågan K3: säg att du inte kan se om den är öppen där.',
    `- Årsredovisningen lämnas in från dess egen sida, med knappen "${FILE_LABEL.sv}" (i den engelska appen "${FILE_LABEL.en}"), när den är låst och undertecknad.`,
    '- Säger användaren att inlämningen inte går: det är ett fel att utreda. Fråga efter felmeddelandet eller anropa offer_human_support.',
  ].join('\n')
}
