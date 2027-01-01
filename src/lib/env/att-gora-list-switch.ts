/**
 * ATT_GORA_LIST_COMPANY_IDS: for the listed companies the Att göra area is
 * Hem, Inkorg and Gjort. Inkorg (/att-gora) is one decision inbox of
 * everything that needs the person, one row per affär grouped by its next
 * step (Godkänn, Attestera, Svara, Hantera, Betala, Koppla, Bokför, Hitta), with what
 * only waits folded at its foot as På väg (lib/worklist/next-step-list.ts),
 * and a row opens beside the list. Att bokföra, Att godkänna and Frågor
 * leave the menu: /att-bokfora leads to the inbox, a link to one proposal
 * opens its row there, and /pending and /questions keep their pages.
 * Unset = nobody: the area stays as it is, for every company, until the
 * operators flip it.
 *
 * The inbox books through the booking screen, so it opens only where the
 * booking screen is switched on too (BOOKING_SCREEN_COMPANY_IDS); this
 * switch alone changes nothing.
 *
 * It rolls out per company, like BOOKING_SCREEN_COMPANY_IDS: `*` opens it for
 * every company, a comma-separated list of company ids for those only. An
 * enabled `att_gora_list` row in company_features (lib/company-features)
 * opens it for that company too, with no redeploy.
 *
 * What the switch never changes: how anything is decided or booked. Every row
 * is decided through the doors its own page uses.
 */
import { companyFeatureOn } from '@/lib/company-features/rollout'
import { isBookingScreenEnabled } from './booking-screen-switch'

type Env = Record<string, string | undefined>

/** Whether the switch names this company (the inbox also needs the booking screen: isDecisionInboxEnabled). */
export function isAttGoraListEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  return companyFeatureOn('att_gora_list', companyId, env)
}

/** Whether the Att göra area is Hem, Inkorg and Gjort for this company: the switch and the booking screen. */
export function isDecisionInboxEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  return isAttGoraListEnabled(companyId, env) && isBookingScreenEnabled(companyId, env)
}
