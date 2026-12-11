/**
 * The Hem checklist's next momsdeklaration is the first one due on or after
 * the Swedish calendar day (accounted#18). 23:30 UTC is already the next day
 * in Stockholm, in summer (UTC+2) and in winter (UTC+1).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'

const { auth } = vi.hoisted(() => ({ auth: { supabase: null as unknown } }))

vi.mock('../request-context', () => ({ getDashboardAuthContext: async () => auth }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn(), createClient: vi.fn() }))
vi.mock('@/lib/skatteverket/ombud-access', () => ({
  hasSkatteverketOmbudReadAccess: vi.fn(async () => false),
  isSkatteverketOmbudEnabled: vi.fn(async () => false),
  getSkatteverketOmbudAppointment: vi.fn(async () => ({ state: 'none', predatesOptIn: false })),
}))
vi.mock('@/lib/onboarding/ai-clients.server', () => ({
  readAiConnection: vi.fn(async () => ({ connected: false, clients: [] })),
  readFirstTaskClient: vi.fn(async () => null),
}))
// The migration extension on, whatever extensions.config.json enables where
// the suite runs (CI's unit job builds the registry without it): a stop at an
// old system's login or file names that system only with the extension.
vi.mock('@/lib/extensions/_generated/enabled-extensions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/extensions/_generated/enabled-extensions')>()
  return { ...actual, ENABLED_EXTENSION_IDS: new Set([...actual.ENABLED_EXTENSION_IDS, 'arcim-migration']) }
})
vi.mock('@/lib/providers/unfinished-connect', () => ({ findUnfinishedConnect: vi.fn(async () => null) }))
vi.mock('@/components/onboarding/NewUserChecklist', () => ({ default: () => null }))
vi.mock('@/components/dashboard/AttGoraSection', () => ({ default: () => null }))
vi.mock('@/components/dashboard/ResumePane', () => ({ default: () => null }))
vi.mock('@/components/dashboard/HemNotices', () => ({ HemNotices: () => null }))
vi.mock('@/lib/worklist', () => ({}))
vi.mock('@/lib/worklist/resume', () => ({}))
vi.mock('@/lib/worklist/missing-underlag', () => ({}))
vi.mock('@/lib/notices', () => ({}))
vi.mock('@/lib/notices/categories', () => ({}))

import { HemChecklistSection } from '../hem-sections'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('HemChecklistSection: next momsdeklaration from the Swedish day', () => {
  it.each([
    ['summer', '2026-07-01T23:30:00Z', '2026-07-02'],
    ['winter', '2026-01-15T23:30:00Z', '2026-01-16'],
  ])('%s: at %s it reads deadlines due from %s', async (_season, instant, today) => {
    const mock = createQueuedMockSupabase()
    auth.supabase = mock.supabase

    await HemChecklistSection({
      companyId: 'company-1',
      userId: 'user-1',
      now: new Date(instant),
      initialSetup: {} as never,
      vatRegistered: true,
      momsPeriod: 'quarterly' as never,
    })

    expect(mock.findCall('deadlines', 'gte')).toEqual(['due_date', today])
  })
})

describe('HemChecklistSection: receipts and skipped steps', () => {
  it('counts a document a person put in toward the receipts step, and reads this user\'s skipped steps', async () => {
    const mock = createQueuedMockSupabase()
    auth.supabase = mock.supabase

    await HemChecklistSection({
      companyId: 'company-1',
      userId: 'user-1',
      now: new Date('2026-10-28T08:00:00Z'),
      initialSetup: {} as never,
      vatRegistered: false,
      momsPeriod: null,
    })

    expect(mock.findCall('document_attachments', 'eq')).toEqual(['company_id', 'company-1'])
    const [column, sources] = mock.findCall('document_attachments', 'in') as [string, string[]]
    expect(column).toBe('upload_source')
    expect(sources).toContain('file_upload')
    expect(sources).not.toContain('api')
    expect(mock.findCall('user_preferences', 'eq')).toEqual(['user_id', 'user-1'])
  })
})

describe('HemChecklistSection: a move of the books that stopped part way', () => {
  /** Every read answers empty, but this user's ui_state. */
  function supabaseWith(uiState: unknown) {
    return createTableMockSupabase({ user_preferences: { data: { ui_state: uiState } } }).supabase
  }

  it('hands Kom igång where this person\'s move stopped, opening the act there', async () => {
    auth.supabase = supabaseWith({ books_move: { 'company-1': { step: 'sie', provider: 'visma' } } })

    const element = (await HemChecklistSection({
      companyId: 'company-1',
      userId: 'user-1',
      now: new Date('2026-12-01T08:00:00Z'),
      initialSetup: {} as never,
      vatRegistered: false,
      momsPeriod: null,
    })) as { props: { unfinishedMove: unknown } }

    expect(element.props.unfinishedMove).toEqual({ step: 'sie', provider: 'visma', href: '/onboarding/books?provider=visma' })
  })

  it('names nothing when no move stopped', async () => {
    auth.supabase = supabaseWith({})

    const element = (await HemChecklistSection({
      companyId: 'company-1',
      userId: 'user-1',
      now: new Date('2026-12-01T08:00:00Z'),
      initialSetup: {} as never,
      vatRegistered: false,
      momsPeriod: null,
    })) as { props: { unfinishedMove: unknown } }

    expect(element.props.unfinishedMove).toBeNull()
  })
})
