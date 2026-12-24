import { redirect } from 'next/navigation'
import { DecisionInbox } from '@/components/decision-inbox/DecisionInbox'
import { isDecisionInboxEnabled } from '@/lib/env/att-gora-list-switch'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import { readInkorgFocusCompany } from '@/lib/inkorg/focus-company'
import { companyInboxReads, whyNotNewInbox } from '@/lib/inkorg/inbox-page'
import { loadCompanyCapabilities } from '@/lib/modules/capabilities'
import { loadAiConnection } from '@/lib/onboarding/ai-clients.server'
import { movedHereLineDue } from '@/lib/worklist/inkorg-moved'
import { readNextStepFacts } from '@/lib/worklist/next-step-facts'
import type { UserUiState } from '@/types'
import { getDashboardAuthContext, getDashboardCompanyId, getDashboardSettings, redirectInvoicerOffPage } from '../request-context'

/**
 * /att-gora: Inkorg, the decision inbox (lib/worklist/decision-inbox.ts), per
 * company behind ATT_GORA_LIST_COMPANY_IDS with the booking screen
 * (isDecisionInboxEnabled). Outside the rollout the address goes to Hem, as
 * Att bokföra's does.
 *
 * A document opens beside the list as Inkommande opens it (FocusStage) where
 * Inkommande is the new page for the company (lib/inkorg/inbox-page.ts, the
 * rule /inkorg asks); there the company facts the opened item asks with are
 * read once per load, as /inkorg reads them. Elsewhere a document's row
 * leads to the company's inbox.
 *
 * The next step Hem names (lib/worklist/next-step-facts.ts, where it is
 * switched on) is read here too, so the Inkorg offers the same: prepared
 * work to approve, or the person's AI to prepare the rows under Bokför.
 * Whether the person closed the first-visit card about the sources
 * (components/kallor/KallorFirstRun), and put off Hitta's line about the mail
 * (components/decision-inbox/HittaMailLine), comes from the same preferences
 * row.
 */
export default async function DecisionInboxRoute() {
  const [{ supabase, user }, companyId] = await Promise.all([getDashboardAuthContext(), getDashboardCompanyId(), redirectInvoicerOffPage()])
  if (!user) redirect('/login')
  if (!companyId || !isDecisionInboxEnabled(companyId)) redirect('/')

  const reads = companyInboxReads(supabase, companyId, async () => (await getDashboardSettings()).data?.is_sandbox === true)
  const now = new Date()
  const [why, capabilities, nextStep, aiConnection, { data: preferences }] = await Promise.all([
    whyNotNewInbox(reads),
    reads.inRollout && reads.extensionExists
      ? loadCompanyCapabilities(supabase, companyId, { obligations: false }).catch(() => null) // a failed read counts every package on, as /inkorg does
      : null,
    readNextStepFacts(supabase, companyId, user.id, now),
    loadAiConnection(supabase, user.id),
    supabase.from('user_preferences').select('ui_state, created_at').eq('user_id', user.id).maybeSingle(),
  ])
  const documentsOnDesk = why === null
  const focus = documentsOnDesk ? await readInkorgFocusCompany(supabase, companyId, (await getDashboardSettings()).data, capabilities) : null

  return (
    <DecisionInbox
      documentsOnDesk={documentsOnDesk}
      questionsEnabled={isCompanyQuestionsEnabled(companyId)}
      startable={focus?.startable}
      ownerAccount={focus?.ownerAccount ?? null}
      paymentAccounts={focus?.paymentAccounts}
      nextStep={nextStep}
      agentConnected={aiConnection.connected}
      movedHereLine={movedHereLineDue({
        joinedAt: (preferences?.created_at as string | null | undefined) ?? null,
        seenAt: (preferences?.ui_state as UserUiState | null | undefined)?.inkorg_moved_seen ?? null,
        now,
      })}
      kallorIntroClosed={Boolean((preferences?.ui_state as UserUiState | null | undefined)?.kallor_intro_closed?.[companyId])}
      hittaMailHintClosed={Boolean((preferences?.ui_state as UserUiState | null | undefined)?.hitta_mail_hint_closed?.[companyId])}
    />
  )
}
