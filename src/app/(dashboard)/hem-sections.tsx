import { after } from 'next/server'
import type { ReactNode } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import Link from 'next/link'
import { getTranslations } from 'next-intl/server'
import { companyBankState, type BankStateRow, type CompanyBankState } from '@/lib/bank-sync/company-bank-state'
import { hasOwnEntry } from '@/lib/bookkeeping/own-entries'
import { formatDate } from '@/lib/utils'
import type { HemView } from '@/components/dashboard/att-gora-views'
import { dueStateOf } from '@/components/dashboard/need-model'
import {
  asksAboutAgentQuestions,
  countCompletedSieImports,
  countInboxItems,
  countTransactions,
  readBankConnections,
  readHemAiConnection,
  readHemFirstTaskClient,
  readHemMoveReceipt,
  readHemUiState,
  readLeftAfterKnownPayments,
  readNextDeadline,
  readSkattekontoPaymentDue,
  readSkatteverketConnected,
} from './hem-reads'
import NewUserChecklist from '@/components/onboarding/NewUserChecklist'
import {
  getSkatteverketOmbudAppointment,
  hasSkatteverketOmbudReadAccess,
  isSkatteverketOmbudEnabled,
} from '@/lib/skatteverket/ombud-access'
import AttGoraSection, { type HemNextStepFacts } from '@/components/dashboard/AttGoraSection'
import type { HemOverviewData } from '@/components/dashboard/HemOverview'
import { HemAgentQuestions } from '@/components/dashboard/HemAgentQuestions'
import { HemMoveReceipt } from '@/components/dashboard/HemMoveReceipt'
import ResumePane from '@/components/dashboard/ResumePane'
import { HemNotices } from '@/components/dashboard/HemNotices'
import {
  getWorklistCounts,
  listAttestedToPayDue,
  listBankSwitchDue,
  listDocumentsToSign,
  listExpensePayoutsDue,
  listPaymentsFailedDue,
  listPaymentsPaidTwiceDue,
  listPaymentsToSignDue,
  listPaymentsVerificationDue,
  listReturnsToSign,
  listSuggestedMatches,
  listSupplierInvoiceAttestsDue,
  listSupplierPayeeChangesDue,
  SUGGESTED_MATCH_SCAN_CAP,
} from '@/lib/worklist'
import { listResumeItems } from '@/lib/worklist/resume'
import { listMissingUnderlagSample } from '@/lib/worklist/missing-underlag'
import { countPreparedBankRows } from '@/lib/worklist/agent-preparation'
import { readNextStepFacts as readSharedNextStepFacts } from '@/lib/worklist/next-step-facts'
import { isBookingScreenEnabled } from '@/lib/env/booking-screen-switch'
import { isHemNextStepEnabled } from '@/lib/env/hem-next-step-switch'
import { isHemOverviewEnabled } from '@/lib/env/hem-overview-switch'
import { shownHemBlocks, storedHemBlocks, waitingHemBlocks } from '@/lib/hem/blocks'
import { storedHemPages } from '@/lib/hem/pages'
import { loadAiClientsBoundTo } from '@/lib/onboarding/ai-clients.server'
import { listOpenSuggestions } from '@/lib/suggestions/list'
import { countOpenQuestions } from '@/lib/questions/app-answer'
import { loadGrantReview } from '@/lib/grants/review'
import { getCompanyNotices } from '@/lib/notices'
import type { Notice } from '@/lib/notices/types'
import { expiringBankConnectionsFrom } from '@/lib/notices/categories'
import { RECEIPT_UPLOAD_SOURCES, hasBankFeed, skippedSetupSteps, vatDeadlineLine } from '@/lib/onboarding/checklist'
import { findUnfinishedConnect } from '@/lib/providers/unfinished-connect'
import { storedBooksMoveStop, unfinishedMove } from '@/lib/onboarding-books/move-stop'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { createServiceClient } from '@/lib/supabase/server'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { bankBrowserConfigured } from '@/lib/bank-browser/client'
import { cashAccountFetchBank } from '@/lib/cash-accounts/labels'
import type { InitialSetupState, MomsPeriod, OnboardingProgress, UserUiState } from '@/types'
import { LeftAfterKnownLine } from '@/components/dashboard/LeftAfterKnownLine'
import { createLogger } from '@/lib/logger'
import { roleMayWrite } from '@/lib/auth/role-may-write'
import { hemBlockNodes, startHemBlockReads, type HemOffers } from './hem-blocks'
import { getDashboardAuthContext, getDashboardCompanyRole, getDashboardSettings } from './request-context'

/**
 * Hem's streamed sections. Each is an async server component rendered behind
 * its own <Suspense> in page.tsx, so the greeting shell paints as soon as the
 * page's small first wave resolves and each block fills in when its own
 * queries land. The Supabase client comes from the request-cached auth
 * context, never from props (not serialisable).
 */

type BankConnectionRow = {
  id: string
  status: string
  consent_expires: string | null
  bank_name: string
  last_sie_sweep: unknown
}

/**
 * The company's bank from Hem's one read of its connections: the active ones,
 * and how far the rest have come. A failed read is no state (null): the
 * sections then say what they say without one.
 */
function bankOf(read: { data: unknown; error: unknown }, now: Date): { active: BankConnectionRow[]; state: CompanyBankState | null } {
  if (read.error) return { active: [], state: null }
  const rows = (read.data ?? []) as (BankStateRow & BankConnectionRow)[]
  return { active: rows.filter((row) => row.status === 'active'), state: companyBankState(rows, now.getTime()) }
}

type SieSweepSummaryLite = {
  auto_linked?: number
  suggested?: number
  unmatched?: number
  errors?: number
  ran_at?: string
}

export async function HemNoticesSection({
  companyId,
  userId,
  now,
}: {
  companyId: string
  userId: string
  now: Date
}) {
  const { supabase } = await getDashboardAuthContext()
  // Degraded-state notices (lib/notices): broken/expiring bank connections,
  // Skatteverket reconnect, failing backups, the wrong-account hint (#1231),
  // priority-ordered and dismissal-filtered. The stale-dismissal reap is
  // hygiene and runs after the response (Next `after`), not on the read path.
  const notices = await getCompanyNotices(supabase, companyId, {
    userId,
    now,
    deferReap: (task) => after(task),
  })
  return <HemNotices notices={notices.filter((n) => !HEM_NOTICE_SLOT_SKIPS.has(n.category))} />
}

/**
 * Notice categories Hem leaves out of its notice slot. The Skatteverket
 * reconnect has its own places (the Konton row and the Skattekonto page); a
 * line about it over every visit to Att göra was noise (feedback
 * 2026-09-09). The bank switch and the expiring consent are Att göra rows
 * (the switch rows and the Bevaka consent row in AttGoraSection), fed by the
 * same computations as the notices (switchStateFor, expiringBankConnectionsFrom),
 * so the row shows in every case the notice would and saying it twice on one
 * page is clutter (convention 6).
 */
const HEM_NOTICE_SLOT_SKIPS: ReadonlySet<Notice['category']> = new Set([
  'skv_disconnected',
  'bank_switch_needed',
  'bank_connection_expiring',
])

const log = createLogger('hem')

/**
 * Hem's facts line in the top bar: what is left after the known payments,
 * with its breakdown (lib/forecast/known-left.ts). Streamed behind its own
 * Suspense with no fallback, so the bar paints at once and the line appears
 * when it is ready, or not at all.
 */
export async function HemLeftAfterKnownSection({ companyId, now }: { companyId: string; now: Date }) {
  const left = await readLeftAfterKnownPayments(companyId, todayIsoStockholm(now))
  return left ? <LeftAfterKnownLine left={left} /> : null
}

export async function HemChecklistSection({
  companyId,
  userId,
  now,
  initialSetup,
  vatRegistered,
  momsPeriod,
}: {
  companyId: string
  userId: string
  now: Date
  initialSetup: InitialSetupState
  vatRegistered: boolean
  momsPeriod: MomsPeriod | null
}) {
  const { supabase } = await getDashboardAuthContext()
  const [
    { count: customerCount },
    { count: invoiceCount },
    { count: transactionCount },
    bankConnectionsRes,
    { count: sieImportCount },
    { count: skatteverketTokenCount },
    { count: inboxItemCount },
    { data: nextVatDeadline },
    { data: latestFileSweep },
    unfinishedConnect,
    skvOmbudReadAccess,
    { data: receiptDocuments },
    { data: userPreferences },
    skvOmbudEnabled,
    skvOmbudAppointment,
    aiConnection,
  ] = await Promise.all([
    supabase.from('customers').select('*', { count: 'exact', head: true }).eq('company_id', companyId),
    supabase.from('invoices').select('*', { count: 'exact', head: true }).eq('company_id', companyId),
    countTransactions(companyId),
    readBankConnections(companyId),
    countCompletedSieImports(companyId),
    // Skatteverket connections are per (user, company): filtering on user_id
    // alone made a connection on ANY of the user's companies hide the connect
    // nudge on all of them. 'id', never '*': the token columns are withheld
    // from end-user roles.
    supabase.from('skatteverket_tokens').select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('company_id', companyId),
    // Any item ever received in the document inbox (email/WhatsApp/upload)
    // marks the receipts checklist step done: same "has ever done X" shape
    // as the other flags above.
    countInboxItems(companyId),
    // Next upcoming momsdeklaration for the checklist's Skatteverket step.
    // Rows are system-generated per company settings; dismissed rows are
    // excluded everywhere deadlines are listed, so here too.
    supabase
      .from('deadlines')
      .select('due_date')
      .eq('company_id', companyId)
      .in('tax_deadline_type', ['moms_monthly', 'moms_quarterly', 'moms_yearly'])
      .eq('is_completed', false)
      .is('dismissed_at', null)
      .gte('due_date', todayIsoStockholm(now))
      .order('due_date', { ascending: true })
      .limit(1)
      .maybeSingle(),
    // Latest bank-file SIE sweep (PSD2 sync stamps bank_connections.last_sie_sweep
    // instead). Feeds the checklist's bank step with "X matchade, Y att
    // granska". Best-effort: absent rows just render no note.
    supabase
      .from('bank_file_imports')
      .select('sie_sweep')
      .eq('company_id', companyId)
      .not('sie_sweep', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    // A provider connect that stalled before the token: the books step
    // names it as where the move stopped, when this person's own stop does
    // not say. Service client: provider_consent_tokens has no user policy.
    ENABLED_EXTENSION_IDS.has('arcim-migration')
      ? findUnfinishedConnect(createServiceClient(), companyId, now)
      : Promise.resolve(null),
    // Accounted as ombud also counts as connected: its reads need no
    // personal BankID session (lib/skatteverket/ombud-access.ts).
    hasSkatteverketOmbudReadAccess(companyId),
    // A document a person put in another way (photo or upload onto a
    // transaction, mail, WhatsApp) also means receipts are flowing: the step
    // used to stay open for them while only an inbox item counted.
    supabase
      .from('document_attachments')
      .select('id')
      .eq('company_id', companyId)
      .in('upload_source', [...RECEIPT_UPLOAD_SOURCES])
      .limit(1),
    // The Kom igång steps this user skipped for this company, and where
    // their move of the books stopped.
    supabase.from('user_preferences').select('ui_state').eq('user_id', userId).maybeSingle(),
    isSkatteverketOmbudEnabled(),
    // Appointed but not yet in Skatteverket's register: the step says it waits.
    getSkatteverketOmbudAppointment(companyId),
    // The connect step: done once an agent is connected.
    readHemAiConnection(userId),
  ])

  const { active: connections, state: bankState } = bankOf(bankConnectionsRes, now)
  const onboardingProgress: OnboardingProgress = {
    hasCustomers: (customerCount || 0) > 0,
    hasInvoices: (invoiceCount || 0) > 0,
    hasBankConnected: hasBankFeed({ activeBankConnections: connections.length, transactionCount: transactionCount || 0 }),
    hasSIEImport: (sieImportCount || 0) > 0,
    hasSkatteverketConnected: (skatteverketTokenCount || 0) > 0 || skvOmbudReadAccess,
    hasInboxItems: (inboxItemCount || 0) > 0 || (receiptDocuments ?? []).length > 0,
  }

  const vatLine = vatDeadlineLine({
    vatRegistered,
    momsPeriod,
    nextVatDueDate: nextVatDeadline?.due_date ?? null,
  })

  const sweepCandidates: SieSweepSummaryLite[] = [
    ...connections
      .map((c) => c.last_sie_sweep as SieSweepSummaryLite | null)
      .filter((s): s is SieSweepSummaryLite => Boolean(s)),
    ...(latestFileSweep?.sie_sweep ? [latestFileSweep.sie_sweep as SieSweepSummaryLite] : []),
  ]
  const sieSweep =
    sweepCandidates.length > 0
      ? sweepCandidates.reduce((a, b) => ((a.ran_at ?? '') >= (b.ran_at ?? '') ? a : b))
      : null

  return (
    <NewUserChecklist
      initialState={initialSetup}
      hasBookkeepingImported={onboardingProgress.hasSIEImport}
      hasBankConnected={onboardingProgress.hasBankConnected}
      bankState={bankState}
      hasSkatteverketConnected={onboardingProgress.hasSkatteverketConnected}
      skvOmbudEnabled={skvOmbudEnabled}
      skvOmbudWaiting={skvOmbudAppointment.state === 'waiting'}
      hasInboxItems={onboardingProgress.hasInboxItems}
      hasMcpKey={aiConnection.connected}
      skippedSteps={skippedSetupSteps(userPreferences?.ui_state as UserUiState | null, companyId)}
      vatLine={vatLine}
      unfinishedMove={unfinishedMove({
        stop: storedBooksMoveStop(userPreferences?.ui_state as UserUiState | null, companyId),
        unfinishedConnect: unfinishedConnect ? { provider: unfinishedConnect.provider } : null,
        migrationAvailable: ENABLED_EXTENSION_IDS.has('arcim-migration'),
      })}
      sieSweep={
        sieSweep
          ? {
              auto_linked: sieSweep.auto_linked ?? 0,
              suggested: sieSweep.suggested ?? 0,
              unmatched: sieSweep.unmatched ?? 0,
              errors: sieSweep.errors ?? 0,
            }
          : null
      }
    />
  )
}

/** What Hem's next step is picked from (lib/worklist/next-step-facts.ts), read as the Inkorg reads it. */
async function readNextStepFacts(companyId: string, userId: string, now: Date): Promise<HemNextStepFacts | null> {
  const { supabase } = await getDashboardAuthContext()
  return readSharedNextStepFacts(supabase, companyId, userId, now)
}

/**
 * What Hem shows as an overview (lib/env/hem-overview-switch.ts): the blocks
 * this person chose, the pages their AI built, and where their Claude starts,
 * which decides how "Bygg en egen sida" hands over its request.
 */
async function readHemOverview(companyId: string, userId: string, now: Date) {
  // The blocks start as soon as it is known which they are, whatever else is waited for.
  const stored = readHemUiState(userId)
    .then((uiState) => ({ uiState, unread: false }))
    .catch((err: unknown) => {
      log.warn("a person's choices for Hem are unavailable", { companyId, error: err instanceof Error ? err.message : String(err) })
      return { uiState: null, unread: true }
    })
    .then(({ uiState, unread }) => {
      const choice = storedHemBlocks(uiState, companyId)
      const shown = shownHemBlocks(choice)
      startHemBlockReads(shown, { companyId, userId, now })
      return { choice, shown, unread, pages: storedHemPages(uiState, companyId) }
    })
  const [own, connection, boundHere] = await Promise.all([
    stored,
    readHemAiConnection(userId),
    loadAiClientsBoundTo(createServiceClient(), userId, companyId),
  ])
  const claude: HemOverviewData['claude'] = boundHere.includes('claude') ? 'here' : connection.clients.includes('claude') ? 'elsewhere' : 'none'
  return { ...own, claude }
}

export async function HemPanesSection({
  companyId,
  userId,
  now,
  setupOpen,
  view = 'hem',
  initialStep = null,
  checklist,
}: {
  /** Which face of Att göra to draw (AttGoraSection.view). */
  view?: HemView
  /** Börja: the step to open on. */
  initialStep?: string | null
  /** Hem: Kom igång, drawn under the headline. */
  checklist?: ReactNode
  companyId: string
  userId: string
  now: Date
  setupOpen: boolean
}) {
  const { supabase } = await getDashboardAuthContext()
  // Hem as an overview: the person's blocks and pages, and a head start for
  // the reads of the blocks, which are drawn once everything below is in.
  const overviewPromise = view === 'hem' && isHemOverviewEnabled(companyId) ? readHemOverview(companyId, userId, now) : null
  // Fetched once at the scan cap: the worklist count is the list's length,
  // which the Att göra suggested-matches row shows. Everything else runs in
  // the same wave.
  const suggestedMatchesPromise = listSuggestedMatches(supabase, companyId, SUGGESTED_MATCH_SCAN_CAP)
  // Same pattern for people owed for utlägg: Hem renders one row per person
  // and the worklist count is the list's length.
  const expensePayoutsPromise = listExpensePayoutsDue(supabase, companyId)
  // And for the next uncovered skattekonto charge: Hem renders the Betala
  // row with amount, bankgiro and OCR; the worklist count is 1 or 0 from it.
  const skattekontoPaymentPromise = readSkattekontoPaymentDue(companyId)
  // And once more for the missing underlag: Hem renders what the biggest ones
  // need fetching from as the row's detail line, and the worklist count is the
  // total from the same RPC call rather than a second one at p_limit 1.
  const missingUnderlagPromise = listMissingUnderlagSample(supabase, companyId)
  // And for the bank connections still to switch to Open Payments: Hem
  // renders one row per connection with its deep link; the count is the
  // list's length.
  const bankSwitchPromise = listBankSwitchDue(supabase, companyId, now)
  // And for the payments verification to renew: Hem renders it as one row
  // with the days left; the count is 1 or 0 from the same read.
  const paymentsVerificationPromise = listPaymentsVerificationDue(supabase, companyId, now)
  // And the invoices waiting for this person's attest under the attest
  // policy: one row each, a per-person view of the company's attest count.
  const attestsDuePromise = listSupplierInvoiceAttestsDue(supabase, companyId, userId)
  // And the documents waiting for this person's BankID signature: one row
  // each, the count is the list's length.
  const documentsToSignPromise = listDocumentsToSign(supabase, companyId, userId, now)
  // And the declarations nobody has signed at Skatteverket: one row each, in
  // place of the period's deadline row; both counts come from the list.
  const returnsToSignPromise = listReturnsToSign(supabase, companyId, now)
  // And for supplier invoices with bank details nobody approved: one row per
  // invoice, the count is the list's length.
  const supplierPayeeChangesPromise = listSupplierPayeeChangesDue(supabase, companyId)
  // And for the bank payments that did not go through: the count is the
  // list's length.
  const paymentsFailedPromise = listPaymentsFailedDue(supabase, companyId)
  // And for payments that seem to have left the account twice: one row per
  // extra bank row, the count is the list's length.
  const paymentsPaidTwicePromise = listPaymentsPaidTwiceDue(supabase, companyId)
  // And the supplier invoices that wait to be paid: one Betala row, without
  // the ones the failed-payment rows above already show.
  const attestedToPayPromise = listAttestedToPayDue(supabase, companyId, { paymentsFailed: paymentsFailedPromise })
  // And the bank payments that wait for a person's approval or BankID
  // signature: one Signera row, the count comes from the same read.
  const paymentsToSignPromise = listPaymentsToSignDue(supabase, companyId)
  // And the open suggestions: one Förslag card each (at most three); the
  // count is the list's length.
  const openSuggestionsPromise = listOpenSuggestions(supabase, companyId)
  // And what the company's rules for automatic booking let through since the
  // last review (one indexed probe for a company that never had a rule), with
  // the agent that booked each posting.
  const grantReviewPromise = loadGrantReview(supabase, companyId, { withAgents: true })
  // Whether the company has booked anything here: imported books are the
  // previous system's work, not a bookkeeping that has got going. Two places
  // read it, each only in the one state it matters in. A failed read must NOT
  // read as "nothing booked": that would tell a company with real bookkeeping
  // that it has not started, so it keeps the ordinary copy.
  const bookedHere = () =>
    hasOwnEntry(supabase, companyId).catch((err: unknown) => {
      log.warn('whether the company has booked here is unavailable', { companyId, error: err instanceof Error ? err.message : String(err) })
      return true
    })
  const [
    worklist,
    expensePayouts,
    skattekontoPayment,
    missingUnderlag,
    bankSwitches,
    paymentsVerification,
    supplierPayeeChanges,
    openSuggestions,
    grantReview,
    resumeItems,
    bankConnectionsRes,
    bookedDuringSetup,
    attestsDue,
    suggestedMatches,
    documentsToSign,
    returnsToSign,
    paymentsFailed,
    paymentsPaidTwice,
    attestedToPay,
    paymentsToSign,
    nextDeadlineRes,
    openQuestions,
    aiConnection,
    firstTaskClient,
    hasSkatteverketConnected,
    asksAboutQuestions,
    moveReceipt,
    nextStep,
    preparedBankRows,
    overview,
  ] =
    await Promise.all([
      // Pending-work counts come from lib/worklist: the same source as the
      // sidebar badges, so the numbers can never diverge.
      getWorklistCounts(supabase, companyId, {
        suggestedMatches: suggestedMatchesPromise,
        expensePayoutsDue: expensePayoutsPromise,
        skattekontoPaymentDue: skattekontoPaymentPromise,
        missingUnderlag: missingUnderlagPromise,
        bankSwitchDue: bankSwitchPromise,
        paymentsVerificationDue: paymentsVerificationPromise,
        supplierPayeeChangesDue: supplierPayeeChangesPromise,
        paymentsFailedDue: paymentsFailedPromise,
        paymentsPaidTwiceDue: paymentsPaidTwicePromise,
        openSuggestions: openSuggestionsPromise,
        documentsToSign: documentsToSignPromise,
        returnsToSign: returnsToSignPromise,
        attestedToPayDue: attestedToPayPromise,
        paymentsToSignDue: paymentsToSignPromise,
      }),
      expensePayoutsPromise,
      skattekontoPaymentPromise,
      missingUnderlagPromise,
      bankSwitchPromise,
      paymentsVerificationPromise,
      supplierPayeeChangesPromise,
      openSuggestionsPromise,
      grantReviewPromise,
      // In-progress work for the Fortsätt pane: pure draft-state derivation.
      listResumeItems(supabase, companyId, now),
      readBankConnections(companyId),
      // A verifikat booked here distinguishes "not got going" from "all
      // caught up" in the Att göra empty state, read only while the setup
      // checklist is open.
      setupOpen ? bookedHere() : null,
      attestsDuePromise,
      // The several-invoice payments among them get rows of their own.
      suggestedMatchesPromise,
      documentsToSignPromise,
      returnsToSignPromise,
      paymentsFailedPromise,
      paymentsPaidTwicePromise,
      attestedToPayPromise,
      paymentsToSignPromise,
      // Hem's glance line: the next open deadline from today on.
      // The overview has the deadlines as a block, and no facts line to wait for.
      view === 'hem' && !overviewPromise ? readNextDeadline(companyId, todayIsoStockholm(now)) : null,
      // The open questions put to the company: none where the list is not switched on.
      countOpenQuestions(supabase, companyId),
      readHemAiConnection(userId),
      readHemFirstTaskClient(userId),
      readSkatteverketConnected(companyId, userId),
      view === 'hem' ? asksAboutAgentQuestions(companyId, userId) : false,
      view === 'hem' ? readHemMoveReceipt(companyId, userId, now) : null,
      view === 'hem' ? readNextStepFacts(companyId, userId, now) : null,
      // Counted as the row itself counts: every open row on Att bokföra, else the untriaged ones.
      isHemNextStepEnabled(companyId)
        ? countPreparedBankRows(supabase, companyId, { untriagedOnly: !isBookingScreenEnabled(companyId) })
        : 0,
      overviewPromise,
    ])

  const { active: bankConnections, state: bankState } = bankOf(bankConnectionsRes, now)
  // Same degrade-on-error rule as emptyLedger: a failed fetch must NOT tell a
  // connected company that no bank is connected, so errors read as connected.
  // A hand-added account at a bank the bank-browser worker fetches with BankID (Northmill,
  // Avanza) counts as connected too: those banks have no PSD2 connection to offer, and the
  // account's statements are fetched from Banken. Read only when no PSD2 connection answers.
  const hasActiveBankConnection = !!bankConnectionsRes.error || bankConnections.length > 0
    || await hasFetchBankAccount(supabase, companyId)

  // "Empty ledger" (nothing booked here) only matters while the setup
  // checklist is still open; once it is completed or dismissed noBankFeed
  // below decides. Imported books with bank rows on their way are under way:
  // an empty list there means every row is dealt with. Both reads are the
  // checklist's own (request-cached), and a failed one keeps the ordinary copy.
  let emptyLedger = false
  // What can fill Hem's blocks. A failed read is taken as something to show: the block then says how it is.
  const sources = { bank: true, books: true, skatteverket: hasSkatteverketConnected }
  if (bookedDuringSetup === false) {
    const [imports, transactions] = await Promise.all([countCompletedSieImports(companyId), countTransactions(companyId)])
    const bankFeed = hasBankFeed({ activeBankConnections: hasActiveBankConnection ? 1 : 0, transactionCount: transactions.count || 0 })
    emptyLedger = !imports.error && !transactions.error && !((imports.count || 0) > 0 && bankFeed)
    sources.bank = bankFeed || !!transactions.error
    sources.books = !!imports.error || (imports.count || 0) > 0
  }

  // Once the getting-started steps are closed, an empty list in a company that
  // has booked nothing here and has no bank row on its way is not "all done":
  // finishing the books act without a bank lands exactly here, with imported
  // books or without. Asked only for that company (nothing booked here, no
  // active connection), so nobody else pays for the count, and a failed read
  // keeps the ordinary copy, as above. The list above asks whether anything is
  // booked only while the checklist is open, so a company with a closed
  // checklist and no active connection asks for it here (one row).
  let noBankFeed = false
  if (!setupOpen && !hasActiveBankConnection) {
    if (!(await bookedHere())) {
      const { count: transactionCount, error: transactionCountError } = await countTransactions(companyId)
      noBankFeed = !transactionCountError && !hasBankFeed({ activeBankConnections: 0, transactionCount: transactionCount || 0 })
    }
  }

  // Same day-math as the bank_connection_expiring notice predicate
  // (lib/notices/categories.ts): the Bevaka row and the notice can never
  // disagree on the threshold.
  const expiringBankConnections = expiringBankConnectionsFrom(bankConnections, now)

  // The Skatteverket chip only shows for a company that is not connected, and
  // says "väntar på Skatteverket" while the register has not listed its grant.
  // The role and the settings are rows the page already read (request-cached).
  const [skvOmbudEnabled, role, { data: settings }] = await Promise.all([isSkatteverketOmbudEnabled(), getDashboardCompanyRole(), getDashboardSettings()])
  const skvOmbudWaiting =
    skvOmbudEnabled &&
    !setupOpen &&
    !hasSkatteverketConnected &&
    (await getSkatteverketOmbudAppointment(companyId)).state === 'waiting'

  // The ask whether Accounted's question agent may ask the company, under
  // the headline before Kom igång: an owner or admin of a company with the
  // question list switched on that has not answered (asksAboutAgentQuestions;
  // nothing is read for any other company). Never in front of the page.
  // The receipt of a move here comes after both, until the person closes it.
  const afterHeadline =
    view !== 'hem' ? null : asksAboutQuestions || moveReceipt ? (
      <>
        {asksAboutQuestions && <HemAgentQuestions companyId={companyId} filled={!setupOpen} />}
        {checklist}
        {moveReceipt && <HemMoveReceipt receipt={moveReceipt} companyId={companyId} />}
      </>
    ) : (
      checklist
    )

  // What the overview's empty blocks do. While Kom igång is open its steps
  // connect the same things, so an empty block waits; once it is closed the
  // block is the way to connect. A read-only member is offered neither, and
  // sees the blocks as they are.
  const canWrite = roleMayWrite(role)
  const mayOffer = canWrite && !setupOpen
  const offers: HemOffers = {
    bank: mayOffer && !hasActiveBankConnection ? { state: bankState } : null,
    books: mayOffer && settings && settings.initial_setup_path !== 'fresh' ? { setupCompleted: Boolean(settings.initial_setup_completed_at) } : null,
    skatteverket: mayOffer && !hasSkatteverketConnected ? { ombudEnabled: skvOmbudEnabled, ombudWaiting: skvOmbudWaiting } : null,
  }
  const waiting = setupOpen && canWrite ? waitingHemBlocks(sources) : []

  const tHem = await getTranslations('hem')
  // A failed read leaves the line out: no deadline is not the same as none found.
  const nextDeadline = nextDeadlineRes && !nextDeadlineRes.error ? nextDeadlineRes.data : null
  // Due today or tomorrow is said in words (the row's own state); any other day is its date.
  const nextDeadlineState = nextDeadline ? dueStateOf(nextDeadline.due_date, todayIsoStockholm(now)) : null
  const facts = nextDeadline ? (
    <p className="mt-1.5 text-[13px] text-muted-foreground">
      {/* The label never breaks in two; on a narrow screen the deadline wraps under it as one piece. */}
      <Link href="/deadlines" className="group inline-flex min-h-7 flex-wrap items-baseline gap-x-1.5 py-1">
        <span className="whitespace-nowrap">{tHem('next_deadline')}</span>
        <span className="font-medium text-strong group-hover:underline group-hover:underline-offset-[3px]">
          {nextDeadlineState === 'today' ? (
            tHem('next_deadline_today')
          ) : nextDeadlineState === 'tomorrow' ? (
            tHem('next_deadline_tomorrow')
          ) : (
            <span className="date-figures">{formatDate(nextDeadline.due_date)}</span>
          )}
          , {nextDeadline.title}
        </span>
      </Link>
    </p>
  ) : null

  return (
    <AttGoraSection
      view={view}
      nextStep={nextStep}
      preparedBankRows={preparedBankRows}
      initialStep={initialStep}
      todayIso={todayIsoStockholm(now)}
      afterHeadline={afterHeadline}
      facts={facts}
      resume={view === 'borja' ? null : <ResumePane items={resumeItems} />}
      overview={
        overview && {
          choice: overview.choice,
          pages: overview.pages,
          unread: overview.unread,
          claude: overview.claude,
          blocks: hemBlockNodes(overview.shown.filter((id) => !waiting.includes(id)), { companyId, userId, now, offers }),
          waiting,
          connects: { bank: offers.bank !== null, tax_account: offers.skatteverket !== null },
          hasDrafts: resumeItems.length > 0,
        }
      }
      worklist={worklist}
      expensePayouts={expensePayouts}
      attestsDue={attestsDue}
      documentsToSign={documentsToSign}
      returnsToSign={returnsToSign}
      skattekontoPayment={skattekontoPayment}
      attestedToPay={attestedToPay}
      paymentsToSign={paymentsToSign}
      missingUnderlag={missingUnderlag}
      bankSwitches={bankSwitches}
      paymentsVerification={paymentsVerification}
      supplierPayeeChanges={supplierPayeeChanges}
      paymentsFailed={paymentsFailed}
      paymentsPaidTwice={paymentsPaidTwice}
      invoiceSets={suggestedMatches.filter((m) => (m.allocations?.length ?? 0) > 0)}
      suggestions={openSuggestions}
      openQuestions={openQuestions}
      grantReview={grantReview}
      expiringBankConnections={expiringBankConnections}
      emptyLedger={emptyLedger}
      noBankFeed={noBankFeed}
      hasActiveBankConnection={hasActiveBankConnection}
      bankState={bankState}
      hasSkatteverketConnection={hasSkatteverketConnected}
      skvOmbudEnabled={skvOmbudEnabled}
      skvOmbudWaiting={skvOmbudWaiting}
      aiConnection={aiConnection}
      firstTaskClient={firstTaskClient}
      // While the getting-started checklist is open it carries the bank
      // and Skatteverket steps itself; afterwards the kopplingar row keeps
      // the connections visible for whoever declined them in the books act.
      showKopplingar={!setupOpen}
    />
  )
}

/** An enabled hand-added account the bank-browser worker can fetch (cashAccountFetchBank), when the worker is on. */
async function hasFetchBankAccount(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  if (!bankBrowserConfigured()) return false
  const { data, error } = await supabase.from('cash_accounts').select('name, bank_name, kind, bank_connection_id')
    .eq('company_id', companyId).eq('enabled', true)
  if (error) return false
  return ((data ?? []) as Parameters<typeof cashAccountFetchBank>[0][]).some((account) => cashAccountFetchBank(account) !== null)
}
