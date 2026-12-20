import { notFound, redirect } from 'next/navigation'
import { isDecisionInboxEnabled } from '@/lib/env/att-gora-list-switch'
import { LEGACY_INBOX_HREF } from '@/lib/inkorg/flag'
import { decisionInboxHrefFromInkorg } from '@/lib/worklist/decision-inbox-address'
import { companyInboxReads, whyNotNewInbox } from '@/lib/inkorg/inbox-page'
import { readInkorgFocusCompany } from '@/lib/inkorg/focus-company'
import { loadCompanyCapabilities } from '@/lib/modules/capabilities'
import { InkorgPage } from '@/components/inkorg/InkorgPage'
import { getDashboardAuthContext, getDashboardCompanyId, getDashboardSettings, redirectInvoicerOffPage } from '../request-context'

/**
 * /inkorg: the new Inkorg, per company behind INKORG_V2_COMPANY_IDS.
 *
 * The page renders for a company whose inbox is the new page
 * (lib/inkorg/inbox-page.ts), the one rule the workspace's route asks too.
 * For every other company the inbox is still the Underlag workspace, so the
 * route sends the company there: outside the rollout, and where the
 * workspace page would show the paywall or the sandbox lock, which it owns.
 * The page needs the invoice-inbox extension (it reads and acts through the
 * extension's HTTP API): without it there is no inbox to show.
 *
 * What the company can start (lib/inkorg/startable.ts) is read once per page
 * load, never per item: the resolved capabilities in one parallel wave (no
 * obligation probe: off and winding down start nothing alike) and the
 * settings row the layout already read this request. A failed read counts
 * every package on, as the start gate does. The company's cards and other
 * accounts no bank row comes in for (lib/inkorg/payment-accounts.ts) are read
 * beside the form, once; a failed read offers none of them.
 *
 * Where the decision inbox is on, Inkorg under Att göra is the company's one
 * inbox and opens documents as this page does: the address leads there, to
 * the row, tab or way in it named (decisionInboxHrefFromInkorg).
 */
export default async function InkorgRoute({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // An invoicer goes to the invoices before the capability reads below.
  const [{ supabase, user }, companyId] = await Promise.all([getDashboardAuthContext(), getDashboardCompanyId(), redirectInvoicerOffPage()])
  if (!user) redirect('/login')

  const reads = companyInboxReads(supabase, companyId, async () => (await getDashboardSettings()).data?.is_sandbox === true)
  // The capabilities are read beside the answer, and only where the answer
  // can still be the new page: outside the rollout the route reads nothing.
  const [why, capabilities] = await Promise.all([
    whyNotNewInbox(reads),
    companyId && reads.inRollout && reads.extensionExists
      ? loadCompanyCapabilities(supabase, companyId, { obligations: false }).catch(() => null) // null: no package is held back (packageStartable), the page still renders
      : null,
  ])
  if (why === 'no_extension') notFound()
  if (why !== null || !companyId) redirect(LEGACY_INBOX_HREF)
  if (isDecisionInboxEnabled(companyId)) redirect(decisionInboxHrefFromInkorg(await searchParams))

  const settings = await getDashboardSettings()
  const { startable, ownerAccount, paymentAccounts } = await readInkorgFocusCompany(supabase, companyId, settings.data, capabilities)

  return <InkorgPage startable={startable} ownerAccount={ownerAccount} paymentAccounts={paymentAccounts} />
}
