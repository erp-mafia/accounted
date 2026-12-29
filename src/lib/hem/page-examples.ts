/**
 * The pages Hem offers as examples to build (components/dashboard/
 * HemPageDialog.tsx), and the skill that tells the person's AI how one is
 * built (lib/agent-skills/analyses.ts). What each asks for is Accounted's own
 * text (messages hem_overview.example_<id>_request), so it may be typed into
 * a chat through a link; what a person writes themselves never is.
 */
/** The skill's slug, as the request names it to get_task. */
export const HEM_PAGE_SKILL = 'analys-egen-sida'

export const HEM_PAGE_EXAMPLES = ['company', 'cash', 'customers', 'holding'] as const
export type HemPageExample = (typeof HEM_PAGE_EXAMPLES)[number]

/** The most a person's own description may hold: it is read by them once more in the chat. */
export const HEM_PAGE_WISH_MAX = 300
