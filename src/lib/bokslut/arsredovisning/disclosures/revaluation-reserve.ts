/**
 * The note on the uppskrivningsfond (ÅRL 5 kap. 11 §): what a K2 and a K3
 * year share of it. 5 kap. 1 § puts the paragraph on mindre and större
 * företag alike, K2's balansräkning names it at the post (BFNAR 2016:10
 * punkt 4.12), and both taxonomies hold the note's concept. The answer is
 * stored under one id, so a year that changes framework keeps its text.
 */
import type { DisclosureFacts } from './facts'
import type { DisclosureContext, DisclosureRequirement } from './types'

type ReserveFacts = Pick<DisclosureFacts, 'revaluationReserveChanged'>

export const REVALUATION_RESERVE_NOTE = {
  id: 'not.uppskrivningsfond',
  title: 'Uppskrivningsfond',
  concept: 'NotUppskrivningsfond',
  placement: 'note',
  producer: 'typed',
  applicability: (ctx: DisclosureContext<ReserveFacts>) =>
    ctx.facts.revaluationReserveChanged ? 'applies' : 'not_applicable',
  render: (_ctx, answer) => answer.text?.trim() || null,
  missingMessage: 'Uppskrivningsfonden har ändrats: noten ska lämna sammanställningen i ÅRL 5 kap. 11 §.',
} as const satisfies Partial<DisclosureRequirement<ReserveFacts>>
