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
 * What the switch never changes: what a door files, the reading, the bank
 * proposal, the arrival, or anything booked.
 */
import { companyFeatureOn } from '@/lib/company-features/rollout'

type Env = Record<string, string | undefined>

/** Whether the inflow sorter writes and the lists read its decisions for this company. */
export function isInflowSorterEnabled(companyId: string | null | undefined, env: Env = process.env): boolean {
  return companyFeatureOn('inflow_sorter', companyId, env)
}
