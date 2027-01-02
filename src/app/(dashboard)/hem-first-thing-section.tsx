import type { ReactNode } from 'react'
import DashboardContent from '@/components/dashboard/DashboardContent'
import { bankRowsToBook } from '@/components/dashboard/need-rows'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { companyBankState, type BankStateRow } from '@/lib/bank-sync/company-bank-state'
import { hasBankFeed } from '@/lib/onboarding/checklist'
import { hasBookkeepRunSince, hasRecentUnattendedRun } from '@/lib/agent-skills/unattended-run'
import { roleMayWrite } from '@/lib/auth/role-may-write'
import { countOwnEntriesSince } from '@/lib/bookkeeping/own-entries'
import { loadAiClientsBoundTo } from '@/lib/onboarding/ai-clients.server'
import { createdOnOrAfter, isNewCompany, pickFirstThing } from '@/lib/onboarding/first-thing'
import { nextRunDayOf, standingWeeklyRun } from '@/lib/onboarding/first-thing-facts'
import { hemFirstThingCreatedFrom } from '@/lib/onboarding/first-thing-rollout'
import { createServiceClient } from '@/lib/supabase/server'
import { stockholmWallTimeToUtc, todayIsoStockholm } from '@/lib/dates/iso'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import { createLogger } from '@/lib/logger'
import { ANSWER_PICKUP_WINDOW_MS, walkQuestions } from '@/lib/onboarding/question-first'
import { hasAnswerSince, listAppQuestions } from '@/lib/questions/app-answer'
import { getWorklistCounts } from '@/lib/worklist'
import { readAgentPreparation } from '@/lib/worklist/agent-preparation'
import { JUST_PREPARED_HOURS } from '@/lib/worklist/hem-step'
import type { UserUiState } from '@/types'
import {
  countCompletedSieImports,
  countTransactions,
  readBankConnections,
  readHemAiConnection,
  readHemMoveReceipt,
  readNextDeadline,
  readSkatteverketConnected,
} from './hem-reads'
import { getDashboardAuthContext, getDashboardCompanyMemberships, getDashboardSettings } from './request-context'

const log = createLogger('hem-question-first')

/** `read`, or `fallback` when it fails: what only decorates the block never takes it away. */
async function readOr<T>(what: string, companyId: string, fallback: T, read: Promise<T>): Promise<T> {
  try {
    return await read
  } catch (error) {
    log.warn(`${what} could not be read`, { companyId, error: error instanceof Error ? error.message : String(error) })
    return fallback
  }
}

/**
 * Hem for a person in the first-thing rollout: a new company opens on one
 * named first thing (components/dashboard/HemFirstThing) under the notice
 * line, after the open questions when the company has the question list
 * (components/dashboard/HemQuestionFirst); every other case, and a person who closed the block, gets `hem`, the
 * usual Hem the page built. So does a read-only member, the demo company, a
 * company with a deadline that needs attention, and a company created before the day the
 * block applies from (HEM_FIRST_THING_FROM). The company's age is judged from
 * rows the page already read, so an older company costs no read here; the
 * closed block, the role and that day are checked before the worklist is read.
 */
export async function HemFirstThingSection({
  companyId,
  userId,
  now,
  notices,
  hem,
}: {
  companyId: string
  userId: string
  now: Date
  notices: ReactNode
  /** Hem as it is without the rollout. */
  hem: ReactNode
}) {
  const { supabase } = await getDashboardAuthContext()
  const today = todayIsoStockholm(now)
  // Both are rows the page and the layout already read (request-cached).
  const [{ data: memberships }, { data: settings }] = await Promise.all([
    getDashboardCompanyMemberships(),
    getDashboardSettings(),
  ])
  const membership = memberships?.find((m) => m.company_id === companyId)
  const embedded = membership?.companies as
    | { created_at?: string | null }
    | { created_at?: string | null }[]
    | null
    | undefined
  const createdAt = (Array.isArray(embedded) ? embedded[0] : embedded)?.created_at ?? null
  // An older company gets the usual Hem before anything is read for the block.
  if (!isNewCompany(createdAt, today)) return hem

  const { data: preferences } = await supabase.from('user_preferences').select('ui_state').eq('user_id', userId).maybeSingle()
  const uiState = preferences?.ui_state as UserUiState | null
  const closed = Boolean(uiState?.first_thing_closed?.[companyId])

  if (isCompanyQuestionsEnabled(companyId)) {
    let questions: ReturnType<typeof walkQuestions> = []
    try {
      questions = walkQuestions(await listAppQuestions(supabase, companyId), uiState?.hem_questions_passed?.[companyId])
    } catch (error) {
      // A failed read falls through as if there were no questions.
      log.warn('the open questions could not be read', { companyId, error: error instanceof Error ? error.message : String(error) })
    }
    if (questions.length > 0) {
      const { HemQuestionFirst } = await import('@/components/dashboard/HemQuestionFirst')
      return <DashboardContent notices={notices} panes={<HemQuestionFirst questions={questions} companyId={companyId} />} />
    }
  }

  // The closed block hides the first thing, never a question filed after the person last went through them.
  if (closed) return hem
  // None of the first things is a read-only member's to do.
  const canWrite = roleMayWrite(membership?.role ?? null)
  if (!canWrite) return hem
  // The demo company a visitor tries the app in shows the usual Hem.
  const demoCompany = settings?.is_sandbox === true
  if (demoCompany) return hem
  const createdFrom = hemFirstThingCreatedFrom()
  if (createdFrom && !createdOnOrAfter(createdAt, createdFrom)) return hem

  const [worklist, bankConnections, transactions, sieImports, readingAnswers, bookedToday] = await Promise.all([
    getWorklistCounts(supabase, companyId),
    readBankConnections(companyId),
    countTransactions(companyId),
    countCompletedSieImports(companyId),
    // An answer given a moment ago: the block says it is being gone through and reads itself again.
    hasAnswerSince(supabase, companyId, new Date(now.getTime() - ANSWER_PICKUP_WINDOW_MS)),
    // Unread, the day has no end to show: the block goes on to what is left.
    readOr("today's verifikat", companyId, 0, countOwnEntriesSince(supabase, companyId, stockholmWallTimeToUtc(today, '00:00').toISOString())),
  ])
  // A failed read shows the usual Hem: guessing "nothing connected" would send a connected company to the bank step.
  if (bankConnections.error || transactions.error || sieImports.error) return hem

  const transactionCount = transactions.count || 0
  // The bank rows the previous system already booked are nobody's first thing.
  const counts = { ...worklist.counts, book_transaction: bankRowsToBook(worklist.counts.book_transaction ?? 0, worklist.previousSystem) }
  const bankState = companyBankState((bankConnections.data ?? []) as unknown as BankStateRow[], now.getTime())
  const firstThing = pickFirstThing({
    inRollout: true,
    counts,
    hasBankFeed: hasBankFeed({ activeBankConnections: bankState.kind === 'active' ? 1 : 0, transactionCount }),
    hasImportedBooks: (sieImports.count || 0) > 0,
    hasTransactions: transactionCount > 0,
    bookedToday,
    companyCreatedAt: createdAt,
    today,
    closed,
    canWrite,
    demoCompany,
    // The bank connection is an extension: without it the bank rows come in as a statement file.
    bankConnectOffered: ENABLED_EXTENSION_IDS.has('enable-banking'),
    createdFrom,
  })
  if (!firstThing) return hem

  // The chat a hand-off opens gets a prompt that names no company, and a
  // connection starts such a task in its own company: only the clients whose
  // connection belongs to this company are offered here. Service role, for
  // the reason Hem's own connection read gives (hem-reads.ts); the read
  // filters on the person. Beside it the receipt of the move, folded under
  // the block: a company this new is the one that has just moved. The rest is
  // what the bank rows, and the end of a day they were booked on, are shown with.
  const weeklyChoice = uiState?.weekly_run_choice?.[companyId]
  const askedAt = uiState?.weekly_run_answered?.[companyId]
  const [aiConnection, moveReceipt, skatteverketConnected, nextDeadline, preparation, runSeen, begun] = await Promise.all([
    readHemAiConnection(userId),
    readHemMoveReceipt(companyId, userId, now),
    readSkatteverketConnected(companyId, userId),
    readNextDeadline(companyId, today),
    readAgentPreparation(supabase, companyId, now),
    weeklyChoice ? readOr('the scheduled runs', companyId, false, hasRecentUnattendedRun(supabase, companyId, userId, now)) : false,
    // Unread, what the person asked for is taken as under way: the offer does not come back on a guess.
    weeklyChoice && askedAt ? readOr('the runs since the weekly one was asked for', companyId, true, hasBookkeepRunSince(supabase, companyId, userId, askedAt)) : false,
  ])
  const boundClients = aiConnection.clients.length > 0 ? await loadAiClientsBoundTo(createServiceClient(), userId, companyId) : []
  const { lastPreparedAt } = preparation
  const weekly = standingWeeklyRun({ choice: weeklyChoice, askedAt, begun, runSeen, now })

  // Loaded only where the block shows, so Hem's module graph is the same for everyone else.
  const { HemFirstThing } = await import('@/components/dashboard/HemFirstThing')

  return (
    <DashboardContent
      notices={notices}
      panes={
        <HemFirstThing
          firstThing={firstThing}
          facts={{
            bankRows: { open: counts.book_transaction, total: transactionCount },
            skatteverketConnected,
            nextDeadline: nextDeadline.data ? { title: nextDeadline.data.title, dueDate: nextDeadline.data.due_date } : null,
            bookedToday,
            justPrepared: lastPreparedAt !== null && now.getTime() - Date.parse(lastPreparedAt) < JUST_PREPARED_HOURS * 3_600_000,
            weekly,
            nextRunDay: nextRunDayOf(weekly, runSeen, now),
          }}
          clients={boundClients}
          aiConnection={aiConnection}
          moveReceipt={moveReceipt}
          bankHref={ENABLED_EXTENSION_IDS.has('enable-banking') ? '/import?mode=psd2' : '/import?mode=bank'}
          bankFileHref="/import?mode=bank"
          bankState={bankState}
          inboxHref={worklist.inboxHref ?? null}
          companyId={companyId}
          proposals={worklist.counts.pending_operations ?? 0}
          readingAnswers={readingAnswers}
        />
      }
    />
  )
}
