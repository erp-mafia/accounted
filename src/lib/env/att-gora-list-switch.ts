/**
 * ATT_GORA_LIST_COMPANY_IDS: for the listed companies Att bokföra
 * (/att-bokfora) is one list of everything that needs the person, one row per
 * affär grouped by its next step (Svara, Betala, Koppla, Bokför, Hitta,
 * Godkänn), with what only waits folded at its foot as På väg
 * (lib/worklist/next-step-list.ts). Unset = nobody: Att bokföra stays the
 * list of what waits to be booked, for every company, until the operators
 * flip it.
 *
 * The list lives on Att bokföra's page, so it shows only where the booking
 * screen is switched on too (BOOKING_SCREEN_COMPANY_IDS); this switch alone
 * changes nothing.
 *
 * It rolls out per company, like BOOKING_SCREEN_COMPANY_IDS: `*` opens it for
 * every company, a comma-separated list of company ids for those only. An
 * enabled `att_gora_list` row in company_features (lib/company-features)
 * opens it for that company too, with no redeploy.
 *
 * What the switch never changes: how anything is decided or booked. Every row
 * opens where its work is done today, and Att godkänna and Frågor keep their
 * pages.
 */
import { companyFeatureOn } from '@/lib/company-features/rollout'

type Env = Record<string, string | undefined>

/** Whether Att bokföra is the one list of what needs the person for this company. */
export function isAttGoraListEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  return companyFeatureOn('att_gora_list', companyId, env)
}
