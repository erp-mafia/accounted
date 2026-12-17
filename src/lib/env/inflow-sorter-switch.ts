/**
 * INFLOW_SORTER_COMPANY_IDS: for the listed companies the inflow sorter
 * (lib/intake/sorter.ts) writes its decision on each inbox item as the
 * reading lands (lib/operations/inbox-sort.ts sortInboxItem), whatever door
 * the item came through: an exact reminder or copy is linked to the supplier
 * invoice it concerns and leaves the to-do lists for Gjort, a credit note
 * with an exact billing reference is linked and waits in Bokför to be
 * credited, and a letter to handle is a task in Att göra's Hantera group
 * until a person marks it Klar. Unset = nobody: nothing is written and every
 * list reads as before.
 *
 * Named companies only, never `*`: the decisions roll out one company at a
 * time. An enabled `inflow_sorter` row in company_features
 * (lib/company-features) opens it for that company too, with no redeploy.
 *
 * It takes items out of Inkommande into Att göra's Hantera group and into
 * Gjort, so it is on only where those screens are: the one list
 * (att_gora_list) on Att bokföra's page (booking_screen). Switched on without
 * them it is off: nothing is written or hidden.
 *
 * What the switch never changes: what a door files, the reading, the bank
 * proposal, the arrival, or anything booked.
 */
import { companyFeatureOn } from '@/lib/company-features/rollout'
import { isAttGoraListEnabled } from './att-gora-list-switch'
import { isBookingScreenEnabled } from './booking-screen-switch'

type Env = Record<string, string | undefined>

/**
 * Whether the inflow sorter writes and the lists read its decisions for this
 * company: its own key, and the screens a decision moves an item into.
 */
export function isInflowSorterEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  return companyFeatureOn('inflow_sorter', companyId, env) && isAttGoraListEnabled(companyId, env) && isBookingScreenEnabled(companyId, env)
}
