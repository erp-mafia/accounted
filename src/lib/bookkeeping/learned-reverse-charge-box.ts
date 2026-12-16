import type { CategorizationTemplate } from '@/types'
import type { ReverseChargeKind } from './vat-entries'

/**
 * The reverse-charge box a learned counterpart of one pair remembers
 * (categorization_templates.reverse_charge_kind), for the server's replay and
 * the pages alike. Type imports only: the rules page reads it, and pulls in
 * no VAT table with it.
 *
 * The basis of a reverse-charge purchase goes in ruta 20 (goods from another
 * EU country), ruta 21 (a service from another EU country) or ruta 22 (a
 * service from outside the EU). The pair repeats the box its last booking
 * used: the system never works out where the seller is from it.
 */
type BoxFields = Pick<CategorizationTemplate, 'vat_treatment' | 'reverse_charge_kind'> &
  Partial<Pick<CategorizationTemplate, 'line_pattern'>>

/**
 * The box the pair was last booked in, null when none was learned: a pair
 * from before the column, or one whose cost account reports the box itself.
 * Null also for anything but a single reverse-charge pair: a learned pattern
 * carries its box as its own basis account, and a value left behind by a
 * booking since corrected to other moms says nothing.
 */
export function learnedReverseChargeKind(template: BoxFields): ReverseChargeKind | null {
  if (template.vat_treatment !== 'reverse_charge') return null
  if (template.line_pattern && template.line_pattern.length > 0) return null
  return template.reverse_charge_kind ?? null
}

/**
 * The remembered box when it is another than the one every pair without a
 * box books (DEFAULT_REVERSE_CHARGE_KIND, an EU service). Such a pair is
 * proposed in that box and always reviewed: the box follows the company that
 * invoices, which is on the invoice.
 */
export function rememberedReverseChargeKind(template: BoxFields): ReverseChargeKind | null {
  const kind = learnedReverseChargeKind(template)
  return kind === 'eu_services' ? null : kind
}

/**
 * The box column of a learned template's write, for the payload to spread:
 * the box the booking used, null to clear one the row holds, and `{}` when
 * there is neither. A booking without a box then never names the column, and
 * is learned also where it has not reached the database yet. The schema guard
 * (tests/schema) reads the spread as this one column.
 */
export function reverseChargeKindColumn(
  booked: ReverseChargeKind | null | undefined,
  held?: ReverseChargeKind | null,
): { reverse_charge_kind?: ReverseChargeKind | null } {
  return booked || held ? { reverse_charge_kind: booked ?? null } : {}
}
