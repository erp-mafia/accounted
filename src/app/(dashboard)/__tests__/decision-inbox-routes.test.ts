import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The decision inbox's routes (ATT_GORA_LIST_COMPANY_IDS with the booking
// screen, lib/env/att-gora-list-switch.ts isDecisionInboxEnabled): /att-gora
// itself, /att-bokfora, which leads there, and /pending/[id], whose link to
// one proposal opens that row there. With the switch off every address
// answers as before. Walked through the real route functions.

const redirect = vi.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`)
})
vi.mock('next/navigation', () => ({
  redirect: (url: string) => redirect(url),
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND')
  },
}))

vi.mock('@/components/decision-inbox/DecisionInbox', () => ({ DecisionInbox: () => null }))
vi.mock('@/components/bookkeeping/ToBookList', () => ({ ToBookList: () => null }))
vi.mock('../pending/page', () => ({ default: () => null }))

const state = vi.hoisted(() => ({
  user: { id: 'user-1' } as { id: string } | null,
  companyId: 'company-1' as string | null,
}))
const reads = vi.hoisted(() => ({
  whyNotNewInbox: vi.fn(),
  loadCompanyCapabilities: vi.fn(),
  readInkorgFocusCompany: vi.fn(),
}))
vi.mock('@/lib/inkorg/inbox-page', () => ({
  companyInboxReads: () => ({ inRollout: true, extensionExists: true, sandboxLocked: () => false, hasCapability: () => true }),
  whyNotNewInbox: (...args: unknown[]) => reads.whyNotNewInbox(...args),
}))
vi.mock('@/lib/modules/capabilities', () => ({
  loadCompanyCapabilities: (...args: unknown[]) => reads.loadCompanyCapabilities(...args),
}))
vi.mock('@/lib/inkorg/focus-company', () => ({
  readInkorgFocusCompany: (...args: unknown[]) => reads.readInkorgFocusCompany(...args),
}))

// The next step Hem names, read for the Inkorg too, and the person's preferences row.
const nextStepReads = vi.hoisted(() => ({
  readNextStepFacts: vi.fn(),
  loadAiConnection: vi.fn(),
  preferences: { data: null } as { data: unknown },
}))
vi.mock('@/lib/worklist/next-step-facts', () => ({
  readNextStepFacts: (...args: unknown[]) => nextStepReads.readNextStepFacts(...args),
}))
vi.mock('@/lib/onboarding/ai-clients.server', () => ({
  loadAiConnection: (...args: unknown[]) => nextStepReads.loadAiConnection(...args),
}))
const supabase = {
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => nextStepReads.preferences }) }) }),
}

vi.mock('../request-context', () => ({
  getDashboardAuthContext: async () => ({ supabase, user: state.user }),
  getDashboardCompanyId: async () => state.companyId,
  getDashboardSettings: async () => ({ data: { is_sandbox: false, entity_type: 'aktiebolag', accounting_method: 'accrual' }, error: null }),
  redirectInvoicerOffPage: async () => undefined,
}))

const { default: DecisionInboxRoute } = await import('../att-gora/page')
const { default: ToBookRoute } = await import('../att-bokfora/page')
const { default: PendingReviewRoute } = await import('../pending/[id]/page')
const { DecisionInbox } = await import('@/components/decision-inbox/DecisionInbox')
const { ToBookList } = await import('@/components/bookkeeping/ToBookList')
const { default: PendingOperationsPage } = await import('../pending/page')

type Answer = { to: string } | { shown: unknown; props: Record<string, unknown> }

async function answer(render: () => Promise<{ type: unknown; props: Record<string, unknown> }>): Promise<Answer> {
  try {
    const page = await render()
    return { shown: page.type, props: page.props }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message.startsWith('NEXT_REDIRECT:')) return { to: message.slice('NEXT_REDIRECT:'.length) }
    throw err
  }
}

const review = (id: string, query: Record<string, string> = {}) =>
  answer(() => PendingReviewRoute({ params: Promise.resolve({ id }), searchParams: Promise.resolve(query) }))

function switchOn(on: { list: boolean; bookingScreen: boolean }) {
  vi.stubEnv('ATT_GORA_LIST_COMPANY_IDS', on.list ? 'company-1' : '')
  vi.stubEnv('BOOKING_SCREEN_COMPANY_IDS', on.bookingScreen ? 'company-1' : '')
}

beforeEach(() => {
  vi.clearAllMocks()
  state.user = { id: 'user-1' }
  state.companyId = 'company-1'
  reads.whyNotNewInbox.mockResolvedValue(null)
  reads.loadCompanyCapabilities.mockResolvedValue(null)
  reads.readInkorgFocusCompany.mockResolvedValue({ startable: { supplierInvoices: true }, ownerAccount: null, paymentAccounts: [] })
  nextStepReads.readNextStepFacts.mockResolvedValue(null)
  nextStepReads.loadAiConnection.mockResolvedValue({ connected: false, clients: [] })
  nextStepReads.preferences = { data: null }
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('with the decision inbox switched on', () => {
  beforeEach(() => switchOn({ list: true, bookingScreen: true }))

  it('/att-gora shows the inbox, with documents in its pane where Inkommande is the new page', async () => {
    const shown = await answer(DecisionInboxRoute)
    expect('shown' in shown && shown.shown).toBe(DecisionInbox)
    expect('props' in shown && shown.props).toMatchObject({ documentsOnDesk: true, startable: { supplierInvoices: true }, ownerAccount: null })
    expect(reads.readInkorgFocusCompany).toHaveBeenCalledTimes(1)
  })

  it('/att-gora leads a document to the old inbox where Inkommande is still the workspace, and reads no focus facts', async () => {
    reads.whyNotNewInbox.mockResolvedValue('outside_rollout')
    const shown = await answer(DecisionInboxRoute)
    expect('props' in shown && shown.props).toMatchObject({ documentsOnDesk: false })
    expect(reads.readInkorgFocusCompany).not.toHaveBeenCalled()
  })

  it('/att-gora reads the next step Hem names, with the AI connection, so the inbox offers the same', async () => {
    const facts = {
      client: 'claude',
      preparation: { lastPreparedAt: null, regular: false },
      approveHref: '/att-gora?grupp=godkann',
      weeklyAnsweredAt: null,
      now: '2026-12-20T12:00:00.000Z',
    }
    nextStepReads.readNextStepFacts.mockResolvedValue(facts)
    nextStepReads.loadAiConnection.mockResolvedValue({ connected: true, clients: ['claude'] })
    const shown = await answer(DecisionInboxRoute)
    expect('props' in shown && shown.props).toMatchObject({ nextStep: facts, agentConnected: true })
    expect(nextStepReads.readNextStepFacts).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', expect.any(Date))
  })

  it('/att-gora shows the line about the moved pages to someone who has been here a while, until they close it', async () => {
    nextStepReads.preferences = { data: { ui_state: {}, created_at: '2026-01-05T10:00:00.000Z' } }
    const due = await answer(DecisionInboxRoute)
    expect('props' in due && due.props).toMatchObject({ movedHereLine: true })

    nextStepReads.preferences = { data: { ui_state: { inkorg_moved_seen: '2026-12-01T10:00:00.000Z' }, created_at: '2026-01-05T10:00:00.000Z' } }
    const closed = await answer(DecisionInboxRoute)
    expect('props' in closed && closed.props).toMatchObject({ movedHereLine: false })
  })

  it('/att-bokfora leads to the inbox', async () => {
    expect(await answer(ToBookRoute)).toEqual({ to: '/att-gora' })
  })

  it('a link to one proposal opens its row in the inbox', async () => {
    expect(await review('op-1')).toEqual({ to: '/att-gora?rad=op%3Aop-1' })
  })

  it("Att godkänna's own walk, and the inbox's way to the full review, keep the review", async () => {
    const shown = await review('op-1', { granska: '1' })
    expect('shown' in shown && shown.shown).toBe(PendingOperationsPage)
  })

  it('still sends a signed-out visitor to the login page first', async () => {
    state.user = null
    expect(await answer(DecisionInboxRoute)).toEqual({ to: '/login' })
    expect(await answer(ToBookRoute)).toEqual({ to: '/login' })
  })
})

describe('with the decision inbox switched off, every address answers as before', () => {
  it.each([
    { list: false, bookingScreen: true },
    { list: true, bookingScreen: false },
    { list: false, bookingScreen: false },
  ])('list $list, booking screen $bookingScreen', async (on) => {
    switchOn(on)
    // /att-gora does not exist for the company: Hem, as Att bokföra outside its rollout.
    expect(await answer(DecisionInboxRoute)).toEqual({ to: '/' })
    const toBook = await answer(ToBookRoute)
    if (on.bookingScreen) expect('shown' in toBook && toBook.shown).toBe(ToBookList)
    else expect(toBook).toEqual({ to: '/' })
    const proposal = await review('op-1')
    expect('shown' in proposal && proposal.shown).toBe(PendingOperationsPage)
    expect(reads.readInkorgFocusCompany).not.toHaveBeenCalled()
  })

  it('without a company', async () => {
    switchOn({ list: true, bookingScreen: true })
    state.companyId = null
    expect(await answer(DecisionInboxRoute)).toEqual({ to: '/' })
    const proposal = await review('op-1')
    expect('shown' in proposal && proposal.shown).toBe(PendingOperationsPage)
  })
})
