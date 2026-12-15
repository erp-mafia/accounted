/**
 * Why a pending operation was rejected (pending_operations.rejection_category).
 *
 * Two kinds share the column so every rejection says why, and a person's
 * verdict is told apart from the system's by the value alone:
 *   - a person's: what they said was wrong with the proposal. Only these are
 *     feedback on a suggestion.
 *   - the system's: nobody judged the proposal. It expired unanswered, was
 *     replaced by a newer one or handled another way, or failed when it was
 *     approved.
 *
 * Client-safe: plain constants, shared by the routes, the MCP tool and the UI.
 */
export const PERSON_REJECTION_CATEGORIES = [
  'wrong_category',
  'wrong_amount',
  'duplicate',
  'wrong_period',
  'other',
] as const

export type PersonRejectionCategory = (typeof PERSON_REJECTION_CATEGORIES)[number]

/**
 * The reason a no given through a BankID link records (./bankid-link/decide.ts):
 * the door's own sentence, not words the person wrote, so a reader of written
 * reasons leaves it out (./recent-refusals.ts).
 */
export const BANKID_LINK_REJECTION_REASON = 'Avvisat med BankID.'
