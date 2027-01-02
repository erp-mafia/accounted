/**
 * Hem's first block is given what it says about the bank rows by the section
 * that reads it: pinned here so a fact is never shown on a failed or missing
 * read, and the weekly run never named before one has been seen.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'
import { createTableMockSupabase } from '@/tests/helpers'
import type { FirstThing } from '@/lib/onboarding/first-thing'
import type { FirstThingFacts } from '@/lib/onboarding/first-thing-facts'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const NOW = new Date('2026-12-26T12:00:00Z')
const HEM = 'the usual Hem'

const request = vi.hoisted(() => ({ supabase: null as unknown, role: 'owner', createdAt: '2026-12-20T08:00:00Z' }))
const reads = vi.hoisted(() => ({
  counts: vi.fn(),
  transactions: vi.fn(),
  preparation: vi.fn(),
  runSeen: vi.fn(),
  begun: vi.fn(),
  bookedToday: vi.fn(),
  bound: vi.fn(),
  connection: vi.fn(),
}))

vi.mock('../request-context', () => ({
  getDashboardAuthContext: async () => ({ supabase: request.supabase }),
  getDashboardCompanyMemberships: async () => ({ data: [{ company_id: COMPANY, role: request.role, companies: { created_at: request.createdAt } }] }),
  getDashboardSettings: async () => ({ data: { is_sandbox: false } }),
}))
vi.mock('../hem-reads', () => ({
  countCompletedSieImports: async () => ({ count: 3, error: null }),
  countTransactions: reads.transactions,
  readBankConnections: async () => ({ data: [], error: null }),
  readHemAiConnection: reads.connection,
  readHemMoveReceipt: async () => null,
  readNextDeadline: async () => ({ data: { title: 'Momsdeklaration', due_date: '2027-02-12' }, error: null }),
  readSkatteverketConnected: async () => true,
}))
vi.mock('@/lib/worklist', () => ({ getWorklistCounts: reads.counts }))
vi.mock('@/lib/worklist/agent-preparation', () => ({ readAgentPreparation: reads.preparation }))
vi.mock('@/lib/agent-skills/unattended-run', async (original) => ({ ...(await original<object>()), hasRecentUnattendedRun: reads.runSeen, hasBookkeepRunSince: reads.begun }))
vi.mock('@/lib/bookkeeping/own-entries', () => ({ countOwnEntriesSince: reads.bookedToday }))
vi.mock('@/lib/onboarding/ai-clients.server', () => ({ loadAiClientsBoundTo: reads.bound }))
vi.mock('@/lib/questions/app-answer', () => ({ hasAnswerSince: async () => false, listAppQuestions: async () => [] }))
vi.mock('@/lib/env/company-questions-switch', () => ({ isCompanyQuestionsEnabled: () => false }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({}) }))
vi.mock('@/components/dashboard/DashboardContent', () => ({ default: () => null }))
vi.mock('@/components/dashboard/HemFirstThing', () => ({ HemFirstThing: () => null }))

import { HemFirstThingSection } from '../hem-first-thing-section'

type Block = { firstThing: FirstThing; facts: FirstThingFacts; clients: string[]; aiConnection: { clients: string[] } }

async function block(uiState: Record<string, unknown> = {}): Promise<Block | null> {
  const db = createTableMockSupabase({ user_preferences: { data: { ui_state: uiState } } })
  request.supabase = db.supabase
  const shown = await HemFirstThingSection({ companyId: COMPANY, userId: 'user-1', now: NOW, notices: null, hem: HEM })
  return shown === HEM ? null : (shown as ReactElement<{ panes: ReactElement<Block> }>).props.panes.props
}

beforeEach(() => {
  vi.clearAllMocks()
  request.role = 'owner'
  reads.counts.mockResolvedValue({ counts: { book_transaction: 14, verifikat_missing_document: 8 }, inboxHref: null })
  reads.transactions.mockResolvedValue({ count: 200, error: null })
  reads.preparation.mockResolvedValue({ lastPreparedAt: null, regular: false })
  reads.runSeen.mockResolvedValue(false)
  reads.begun.mockResolvedValue(true)
  reads.bookedToday.mockResolvedValue(0)
  reads.connection.mockResolvedValue({ connected: true, clients: ['claude'] })
  reads.bound.mockResolvedValue(['claude'])
})

describe("Hem's first block", () => {
  it('opens on the bank rows with what is in place, in numbers', async () => {
    const shown = await block()
    expect(shown?.firstThing).toMatchObject({ kind: 'book_bank_rows', last: true })
    expect(shown?.facts).toEqual({
      bankRows: { open: 14, total: 200 },
      skatteverketConnected: true,
      nextDeadline: { title: 'Momsdeklaration', dueDate: '2027-02-12' },
      bookedToday: 0,
      justPrepared: false,
      weekly: null,
      nextRunDay: null,
    })
    // Nobody asked for a weekly run, so nothing is read for one.
    expect(reads.runSeen).not.toHaveBeenCalled()
    expect(reads.begun).not.toHaveBeenCalled()
  })

  it('asks for no rows the previous system already booked', async () => {
    const worklist = { counts: { book_transaction: 14, verifikat_missing_document: 8 }, inboxHref: null }
    reads.counts.mockResolvedValue({ ...worklist, previousSystem: { booksEnd: '2026-11-30', rows: 12 } })
    const shown = await block()
    expect(shown?.firstThing.kind).toBe('book_bank_rows')
    expect(shown?.facts.bankRows).toEqual({ open: 2, total: 200 })
    // They are all there is: what comes next is the first thing.
    reads.counts.mockResolvedValue({ ...worklist, previousSystem: { booksEnd: '2026-11-30', rows: 14 } })
    expect((await block())?.firstThing.kind).toBe('find_receipts')
  })

  it('tells an AI of another company from the one whose connection starts here', async () => {
    reads.bound.mockResolvedValue([])
    expect(await block()).toMatchObject({ clients: [], aiConnection: { clients: ['claude'] } })
  })

  it('leaves the rows an agent has just been through to the person', async () => {
    reads.preparation.mockResolvedValue({ lastPreparedAt: '2026-12-26T09:00:00Z', regular: false })
    expect((await block())?.facts.justPrepared).toBe(true)
    reads.preparation.mockResolvedValue({ lastPreparedAt: '2026-12-25T11:00:00Z', regular: false })
    expect((await block())?.facts.justPrepared).toBe(false)
  })

  it('counts what was booked since midnight in Stockholm, and ends the day on it', async () => {
    reads.counts.mockResolvedValue({ counts: { verifikat_missing_document: 8 }, inboxHref: null })
    reads.bookedToday.mockResolvedValue(14)
    const shown = await block()
    expect(shown?.firstThing.kind).toBe('caught_up')
    expect(shown?.facts.bookedToday).toBe(14)
    expect(reads.bookedToday).toHaveBeenCalledWith(request.supabase, COMPANY, '2026-12-25T23:00:00.000Z')

    reads.bookedToday.mockRejectedValue(new Error('timeout'))
    expect((await block())?.firstThing.kind).toBe('find_receipts')
  })

  it('names the next weekly run only once a scheduled one has reached Accounted', async () => {
    const asked = { weekly_run_choice: { [COMPANY]: { day: 'mon', time: '07:00' } }, weekly_run_answered: { [COMPANY]: '2026-12-26T09:00:00Z' } }
    const weekly = { day: 'mon', time: '07:00' }
    expect((await block(asked))?.facts).toMatchObject({ weekly, nextRunDay: null })
    reads.runSeen.mockResolvedValue(true)
    expect((await block(asked))?.facts).toMatchObject({ weekly, nextRunDay: '2026-12-28' })
    reads.runSeen.mockRejectedValue(new Error('timeout'))
    expect((await block(asked))?.facts).toMatchObject({ weekly, nextRunDay: null })
  })

  it('offers the weekly run again until Claude has begun: the text may never have been sent', async () => {
    const asked = { weekly_run_choice: { [COMPANY]: { day: 'mon', time: '07:00' } }, weekly_run_answered: { [COMPANY]: '2026-12-26T09:00:00Z' } }
    reads.begun.mockResolvedValue(false)
    expect((await block(asked))?.facts.weekly).toBeNull()
    expect(reads.begun).toHaveBeenCalledWith(request.supabase, COMPANY, 'user-1', '2026-12-26T09:00:00Z')
    // Unread is not a no: the offer does not come back on a guess.
    reads.begun.mockRejectedValue(new Error('timeout'))
    expect((await block(asked))?.facts.weekly).toEqual({ day: 'mon', time: '07:00' })
  })

  it('shows the usual Hem to a read-only member', async () => {
    request.role = 'viewer'
    expect(await block()).toBeNull()
  })
})
