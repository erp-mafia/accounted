import { redirect } from 'next/navigation'
import { isDecisionInboxEnabled } from '@/lib/env/att-gora-list-switch'
import { proposalInInboxHref, wantsProposalReview } from '@/lib/worklist/decision-inbox-address'
import { getDashboardCompanyId } from '../../request-context'
import PendingOperationsPage from '../page'

/**
 * The full-page review of one proposal (Rutin, "Granska en i taget"). It is
 * the Rutin page itself, which reads the id from the route and walks its own
 * queue on the review template: one owner for the queue, the approvals and
 * their dialogs, so approving here does exactly what approving in the list
 * does. Auth and the company are the dashboard layout's, as for /pending.
 *
 * Where the decision inbox is switched on (isDecisionInboxEnabled) a link to
 * one proposal opens its row in Inkorg instead; Rutin's own walk and the
 * inbox's way to the full review ask for the review here
 * (PROPOSAL_REVIEW_PARAM).
 */
export default async function PendingReviewRoute({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}) {
  const [{ id }, query, companyId] = await Promise.all([params, searchParams ?? Promise.resolve({}), getDashboardCompanyId()])
  if (isDecisionInboxEnabled(companyId) && !wantsProposalReview(query)) redirect(proposalInInboxHref(id))
  return <PendingOperationsPage />
}
