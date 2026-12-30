/**
 * Hem's sections read what they show themselves: the page hands them who is
 * asking and for which company, and waits for none of it. These pin whose
 * rows each shared read asks for, and that what it answers reaches the block
 * that shows it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'
import { createRowsMockSupabase, createTableMockSupabase, withImportedEntries } from '@/tests/helpers'
import { parsePlace } from '@/lib/worklist/decision-inbox-address'

// React's cache() memoizes only inside a server render: the same per-module
// memo stands in for one request (as in request-context.test.ts).
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  cache: <A extends unknown[], R>(fn: (...args: A) => R) => {
    const memo = new Map<string, R>()
    return (...args: A): R => {
      const key = JSON.stringify(args)
      if (!memo.has(key)) memo.set(key, fn(...args))
      return memo.get(key) as R
    }
  },
}))

const SERVICE_CLIENT = vi.hoisted(() => ({ role: 'service' }))
const request = vi.hoisted(() => ({ supabase: null as unknown, role: 'owner', settings: {} as Record<string, unknown> | null }))
const reads = vi.hoisted(() => ({
  readAiConnection: vi.fn(),
  readFirstTaskClient: vi.fn(),
  hasSkatteverketOmbudReadAccess: vi.fn(),
  listSupplierInvoiceAttestsDue: vi.fn(async () => []),
  listDocumentsToSign: vi.fn(async () => []),
  listReturnsToSign: vi.fn(async (): Promise<unknown[]> => []),
  questionsEnabled: vi.fn(() => false),
  nextStepEnabled: vi.fn(() => false),
  decisionInboxEnabled: vi.fn(() => false),
  overviewEnabled: vi.fn(() => false),
  hemBlockNodes: vi.fn((ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, `block ${id}`]))),
  startHemBlockReads: vi.fn(),
  loadAiClientsBoundTo: vi.fn(),
  readAgentPreparation: vi.fn(),
  countPreparedBankRows: vi.fn(),
  readMoveReceipt: vi.fn(),
}))

vi.mock('../request-context', () => ({
  getDashboardAuthContext: async () => ({ supabase: request.supabase }),
  getDashboardCompanyRole: async () => request.role,
  getDashboardSettings: async () => ({ data: request.settings, error: null }),
}))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => SERVICE_CLIENT }))
vi.mock('@/lib/onboarding/ai-clients.server', () => ({
  readAiConnection: reads.readAiConnection,
  readFirstTaskClient: reads.readFirstTaskClient,
  loadAiClientsBoundTo: reads.loadAiClientsBoundTo,
}))
vi.mock('@/lib/env/hem-next-step-switch', () => ({ isHemNextStepEnabled: reads.nextStepEnabled }))
vi.mock('@/lib/env/att-gora-list-switch', () => ({ isDecisionInboxEnabled: reads.decisionInboxEnabled }))
vi.mock('@/lib/env/hem-overview-switch', () => ({ isHemOverviewEnabled: reads.overviewEnabled }))
vi.mock('../hem-blocks', () => ({ hemBlockNodes: reads.hemBlockNodes, startHemBlockReads: reads.startHemBlockReads }))
vi.mock('@/lib/worklist/agent-preparation', () => ({
  readAgentPreparation: reads.readAgentPreparation,
  countPreparedBankRows: reads.countPreparedBankRows,
}))
vi.mock('@/lib/skatteverket/ombud-access', () => ({
  hasSkatteverketOmbudReadAccess: reads.hasSkatteverketOmbudReadAccess,
  isSkatteverketOmbudEnabled: vi.fn(async () => false),
  getSkatteverketOmbudAppointment: vi.fn(async () => ({ state: 'none', predatesOptIn: false })),
}))
vi.mock('@/lib/env/company-questions-switch', () => ({ isCompanyQuestionsEnabled: reads.questionsEnabled }))
vi.mock('@/lib/worklist', () => {
  const none = vi.fn(async () => [])
  return {
    getWorklistCounts: vi.fn(async () => ({ counts: {} })),
    listAttestedToPayDue: none,
    listBankSwitchDue: none,
    listDocumentsToSign: reads.listDocumentsToSign,
    listExpensePayoutsDue: none,
    listPaymentsFailedDue: none,
    listPaymentsPaidTwiceDue: none,
    listPaymentsToSignDue: none,
    listPaymentsVerificationDue: none,
    listReturnsToSign: reads.listReturnsToSign,
    listSkattekontoPaymentDue: vi.fn(async () => null),
    listSuggestedMatches: none,
    listSupplierInvoiceAttestsDue: reads.listSupplierInvoiceAttestsDue,
    listSupplierPayeeChangesDue: none,
    SUGGESTED_MATCH_SCAN_CAP: 100,
  }
})
vi.mock('@/lib/worklist/resume', () => ({ listResumeItems: vi.fn(async () => []) }))
vi.mock('@/lib/worklist/missing-underlag', () => ({ listMissingUnderlagSample: vi.fn(async () => null) }))
vi.mock('@/lib/suggestions/list', () => ({ listOpenSuggestions: vi.fn(async () => []) }))
vi.mock('@/lib/questions/app-answer', () => ({ countOpenQuestions: vi.fn(async () => 0) }))
vi.mock('@/lib/grants/review', () => ({ loadGrantReview: vi.fn(async () => null) }))
vi.mock('@/lib/notices', () => ({}))
vi.mock('@/lib/notices/categories', () => ({ expiringBankConnectionsFrom: () => [] }))
vi.mock('@/lib/providers/unfinished-connect', () => ({ findUnfinishedConnect: vi.fn(async () => null) }))
vi.mock('@/lib/providers/move-receipt', () => ({ readMoveReceipt: reads.readMoveReceipt }))
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }))
vi.mock('@/components/onboarding/NewUserChecklist', () => ({ default: () => null }))
vi.mock('@/components/dashboard/AttGoraSection', () => ({ default: () => null }))
vi.mock('@/components/dashboard/HemAgentQuestions', () => ({ HemAgentQuestions: () => null }))
vi.mock('@/components/dashboard/HemMoveReceipt', () => ({ HemMoveReceipt: () => null }))
vi.mock('@/components/dashboard/HemNotices', () => ({ HemNotices: () => null }))
vi.mock('@/components/dashboard/LeftAfterKnownLine', () => ({ LeftAfterKnownLine: () => null }))
vi.mock('@/components/dashboard/ResumePane', () => ({ default: () => null }))

const CONNECTION = { connected: true, clients: ['claude'] }

async function freshRequest() {
  vi.resetModules()
  return { reads: await import('../hem-reads'), sections: await import('../hem-sections') }
}

let db: ReturnType<typeof createTableMockSupabase>
beforeEach(() => {
  vi.clearAllMocks()
  db = createTableMockSupabase({ skatteverket_tokens: { count: 0 } })
  request.supabase = db.supabase
  request.role = 'owner'
  request.settings = {}
  reads.readAiConnection.mockResolvedValue(CONNECTION)
  reads.readFirstTaskClient.mockResolvedValue('claude')
  reads.hasSkatteverketOmbudReadAccess.mockResolvedValue(false)
  reads.questionsEnabled.mockReturnValue(false)
  reads.nextStepEnabled.mockReturnValue(false)
  reads.decisionInboxEnabled.mockReturnValue(false)
  reads.overviewEnabled.mockReturnValue(false)
  reads.readMoveReceipt.mockResolvedValue(null)
})

describe("Hem's shared reads", () => {
  it('asks for the agent connection of the person who is signed in, once', async () => {
    const hem = (await freshRequest()).reads

    expect(await hem.readHemFirstTaskClient('user-1')).toBe('claude')
    expect(await hem.readHemAiConnection('user-1')).toEqual(CONNECTION)

    expect(reads.readAiConnection.mock.calls).toEqual([[SERVICE_CLIENT, 'user-1']])
    expect(reads.readFirstTaskClient.mock.calls).toEqual([[SERVICE_CLIENT, 'user-1', CONNECTION]])
  })

  it.each([
    { tokens: 0, ombud: false, connected: false },
    { tokens: 1, ombud: false, connected: true },
    { tokens: 0, ombud: true, connected: true },
  ])('reads Skatteverket as connected by the person themselves or by the ombud ($tokens, $ombud)', async ({ tokens, ombud, connected }) => {
    db.setTable('skatteverket_tokens', { count: tokens })
    reads.hasSkatteverketOmbudReadAccess.mockResolvedValue(ombud)

    expect(await (await freshRequest()).reads.readSkatteverketConnected('company-1', 'user-1')).toBe(connected)

    expect(db.findCalls('skatteverket_tokens', 'eq')).toEqual([
      ['user_id', 'user-1'],
      ['company_id', 'company-1'],
      ['status', 'active'],
    ])
    expect(reads.hasSkatteverketOmbudReadAccess).toHaveBeenCalledWith('company-1')
  })
})

describe('what Hem reads reaches what shows it', () => {
  const panes = async (view: 'hem' | 'borja' = 'hem') => {
    const { sections } = await freshRequest()
    return (await sections.HemPanesSection({
      companyId: 'company-1',
      userId: 'user-1',
      now: new Date('2026-12-11T08:00:00Z'),
      setupOpen: false,
      view,
      checklist: 'Kom igång',
    })) as ReactElement<Record<string, unknown>>
  }

  it('gives the list the agent, its first task and the Skatteverket state', async () => {
    db.setTable('skatteverket_tokens', { count: 1 })

    expect((await panes()).props).toMatchObject({
      aiConnection: CONNECTION,
      firstTaskClient: 'claude',
      hasSkatteverketConnection: true,
      afterHeadline: 'Kom igång',
    })
    expect(reads.listSupplierInvoiceAttestsDue).toHaveBeenCalledWith(db.supabase, 'company-1', 'user-1')
    expect(reads.listDocumentsToSign).toHaveBeenCalledWith(db.supabase, 'company-1', 'user-1', expect.any(Date))
  })

  it("asks about Accounted's questions above Kom igång, on Hem alone, until somebody has answered", async () => {
    reads.questionsEnabled.mockReturnValue(true)
    request.settings = { agent_questions_decided_at: null }

    const asked = (await panes()).props.afterHeadline as ReactElement<{ children: [ReactElement, unknown] }>
    const [ask, below] = asked.props.children
    expect(ask.props).toEqual({ companyId: 'company-1', filled: true })
    expect(below).toBe('Kom igång')

    expect((await panes('borja')).props.afterHeadline).toBeNull()

    request.settings = { agent_questions_decided_at: '2026-12-01T08:00:00Z' }
    expect((await panes()).props.afterHeadline).toBe('Kom igång')
  })

  it('hands Hem as an overview the blocks and pages this person chose in this company, and where their Claude starts', async () => {
    const page = { title: 'Hela bolaget', url: 'https://claude.ai/artifact/abc' }
    reads.overviewEnabled.mockReturnValue(true)
    reads.loadAiClientsBoundTo.mockResolvedValue(['claude'])
    db.setTable('user_preferences', {
      data: {
        ui_state: {
          hem_blocks: { 'company-1': { order: ['tax_account', 'bank'], on: ['tax_account'] }, 'company-2': { order: ['costs'], on: ['costs'] } },
          hem_pages: { 'company-1': [page], 'company-2': [{ title: 'Annan', url: 'https://claude.ai/artifact/def' }] },
        },
      },
    })

    expect((await panes()).props.overview).toMatchObject({ pages: [page], claude: 'here', blocks: { tax_account: 'block tax_account' }, hasDrafts: false })
    expect(reads.loadAiClientsBoundTo).toHaveBeenCalledWith(SERVICE_CLIENT, 'user-1', 'company-1')
    // Only what is shown is read.
    expect(reads.startHemBlockReads.mock.calls[0][0]).toEqual(['tax_account'])
    expect(reads.hemBlockNodes.mock.calls[0][0]).toEqual(['tax_account'])
  })

  it.each([
    { bound: [], clients: ['claude'], claude: 'elsewhere' },
    { bound: ['chatgpt'], clients: ['chatgpt'], claude: 'none' },
  ])('says a Claude that starts in another company, or none, apart ($claude)', async ({ bound, clients, claude }) => {
    reads.overviewEnabled.mockReturnValue(true)
    reads.loadAiClientsBoundTo.mockResolvedValue(bound)
    reads.readAiConnection.mockResolvedValue({ connected: true, clients })

    expect((await panes()).props.overview).toMatchObject({ claude })
  })

  it('shows the default when the choices could not be read, and says so, so nothing is stored over them', async () => {
    reads.overviewEnabled.mockReturnValue(true)
    db.setTable('user_preferences', { data: null, error: { message: 'timeout', code: '57014' } })
    expect((await panes()).props.overview).toMatchObject({ unread: true, pages: [], choice: { on: ['month', 'bank', 'result', 'deadlines', 'tax_account'] } })
  })

  describe('what the overview offers a company with nothing connected', () => {
    const overview = async (setupOpen: boolean) => {
      reads.overviewEnabled.mockReturnValue(true)
      reads.loadAiClientsBoundTo.mockResolvedValue([])
      // Nothing booked, imported or connected.
      request.supabase = createRowsMockSupabase(withImportedEntries({ journal_entries: [], sie_imports: [], transactions: [], bank_connections: [], skatteverket_tokens: [], user_preferences: [] })).supabase
      const { sections } = await freshRequest()
      const { props } = (await sections.HemPanesSection({ companyId: 'company-1', userId: 'user-1', now: new Date('2026-12-11T08:00:00Z'), setupOpen })) as ReactElement<{ overview: Record<string, unknown> }>
      const [[ids, { offers }]] = reads.hemBlockNodes.mock.calls as unknown as [[string[], { offers: unknown }]]
      return { overview: props.overview, ids, offers }
    }
    const NOTHING = { bank: null, books: null, skatteverket: null }

    it('has each empty block connect what fills it once Kom igång is closed', async () => {
      request.settings = { initial_setup_path: 'bank', initial_setup_completed_at: '2026-11-01T08:00:00Z' }
      const { overview: shown, ids, offers } = await overview(false)
      expect(ids).toEqual(['month', 'bank', 'result', 'deadlines', 'tax_account'])
      expect(offers).toEqual({ bank: { state: { kind: 'none' } }, books: { setupCompleted: true }, skatteverket: { ombudEnabled: false, ombudWaiting: false } })
      expect(shown).toMatchObject({ waiting: [], connects: { bank: true, tax_account: true } })
    })

    it('does not ask a new business for old books', async () => {
      request.settings = { initial_setup_path: 'fresh', initial_setup_dismissed_at: '2026-11-01T08:00:00Z' }
      expect((await overview(false)).offers).toMatchObject({ books: null, bank: { state: { kind: 'none' } } })
    })

    it('does not ask for old books when the answer about them could not be read', async () => {
      request.settings = null
      expect((await overview(false)).offers).toMatchObject({ books: null })
    })

    it('holds the empty blocks back while Kom igång is open: its steps connect the same things', async () => {
      const { overview: shown, ids, offers } = await overview(true)
      expect(ids).toEqual(['deadlines'])
      expect(offers).toEqual(NOTHING)
      expect(shown).toMatchObject({ waiting: ['month', 'bank', 'result', 'tax_account'], connects: { bank: false, tax_account: false } })
    })

    it.each([true, false])('offers a read-only member nothing, and shows the blocks as they are (Kom igång open: %s)', async (setupOpen) => {
      request.role = 'viewer'
      const { overview: shown, ids, offers } = await overview(setupOpen)
      expect(ids).toHaveLength(5)
      expect(offers).toEqual(NOTHING)
      expect(shown).toMatchObject({ waiting: [], connects: { bank: false, tax_account: false } })
    })
  })

  it('offers no bank or Skatteverket when they are connected, or when the bank could not be read', async () => {
    reads.overviewEnabled.mockReturnValue(true)
    db.setTable('skatteverket_tokens', { count: 1 })
    db.setTable('bank_connections', { data: null, error: { message: 'timeout', code: '57014' } })
    expect((await panes()).props.overview).toMatchObject({ connects: { bank: false, tax_account: false } })
  })

  it('does not wait for the next deadline, which it has as a block', async () => {
    reads.overviewEnabled.mockReturnValue(true)
    await panes()
    expect(db.findCalls('deadlines', 'select')).toHaveLength(0)
  })

  it('is the list as before where the overview is off, and in Börja', async () => {
    expect((await panes()).props.overview).toBeNull()
    reads.overviewEnabled.mockReturnValue(true)
    expect((await panes('borja')).props.overview).toBeNull()
    expect(reads.startHemBlockReads).not.toHaveBeenCalled()
  })

  it('shows the receipt of a move after Kom igång, on Hem alone, by when this person closed the last one', async () => {
    const receipt = { sources: [], notIn: [], left: null, href: '/import?mode=migration' }
    reads.readMoveReceipt.mockResolvedValue(receipt)
    db.setTable('user_preferences', { data: { ui_state: { move_receipt_closed: { 'company-1': '2026-12-05T08:00:00Z', 'company-2': '2026-12-09T08:00:00Z' } } } })

    const shown = (await panes()).props.afterHeadline as ReactElement<{ children: [unknown, unknown, ReactElement] }>
    const [, above, below] = shown.props.children
    expect(above).toBe('Kom igång')
    expect(below.props).toEqual({ receipt, companyId: 'company-1' })

    const [client, companyId, now, readClosedAt] = reads.readMoveReceipt.mock.calls[0]
    expect([client, companyId, now]).toEqual([db.supabase, 'company-1', new Date('2026-12-11T08:00:00Z')])
    expect(await readClosedAt()).toBe('2026-12-05T08:00:00Z')
    expect(db.findCalls('user_preferences', 'eq')).toContainEqual(['user_id', 'user-1'])

    reads.readMoveReceipt.mockClear()
    expect((await panes('borja')).props.afterHeadline).toBeNull()
    expect(reads.readMoveReceipt).not.toHaveBeenCalled()
  })

  it('shows Hem without a receipt that cannot be read, and never reads one for a read-only member', async () => {
    reads.readMoveReceipt.mockRejectedValue(new Error('no answer'))
    expect((await panes()).props.afterHeadline).toBe('Kom igång')

    reads.readMoveReceipt.mockClear()
    request.role = 'viewer'
    expect((await panes()).props.afterHeadline).toBe('Kom igång')
    expect(reads.readMoveReceipt).not.toHaveBeenCalled()
  })

  it('reads nothing for the next step of a company it is not switched on for', async () => {
    expect((await panes()).props).toMatchObject({ nextStep: null, preparedBankRows: 0 })
    expect(reads.nextStepEnabled).toHaveBeenCalledWith('company-1')
    expect(db.findCalls('user_preferences', 'eq')).toEqual([])
    expect(reads.loadAiClientsBoundTo).not.toHaveBeenCalled()
    expect(reads.readAgentPreparation).not.toHaveBeenCalled()
    expect(reads.countPreparedBankRows).not.toHaveBeenCalled()
  })

  it('hands Hem what the next step is picked from, and Hem and Börja the same count of prepared rows', async () => {
    const preparation = { lastPreparedAt: '2026-12-02T08:00:00Z', regular: false }
    reads.nextStepEnabled.mockReturnValue(true)
    reads.loadAiClientsBoundTo.mockResolvedValue(['chatgpt', 'claude'])
    reads.readAgentPreparation.mockResolvedValue(preparation)
    reads.countPreparedBankRows.mockResolvedValue(11)
    db.setTable('user_preferences', { data: { ui_state: { weekly_run_answered: { 'company-1': '2026-12-05T08:00:00Z' } } } })

    const hem = (await panes()).props
    expect(hem.nextStep).toEqual({ client: 'claude', preparation, approveHref: '/pending', weeklyAnsweredAt: '2026-12-05T08:00:00Z', now: '2026-12-11T08:00:00.000Z' })
    expect(hem.preparedBankRows).toBe(11)
    expect(reads.readAgentPreparation).toHaveBeenCalledWith(db.supabase, 'company-1', new Date('2026-12-11T08:00:00Z'))
    expect(reads.countPreparedBankRows).toHaveBeenCalledWith(db.supabase, 'company-1', { untriagedOnly: true })
    // The clients whose connection starts in this company: the run's prompt names none.
    expect(reads.loadAiClientsBoundTo).toHaveBeenCalledWith(SERVICE_CLIENT, 'user-1', 'company-1')
    expect((await panes('borja')).props).toMatchObject({ nextStep: null, preparedBankRows: 11 })
  })

  it('approves in the Godkänn group of Inkorg where the decision inbox is the one inbox', async () => {
    reads.nextStepEnabled.mockReturnValue(true)
    reads.decisionInboxEnabled.mockReturnValue(true)
    reads.loadAiClientsBoundTo.mockResolvedValue([])
    reads.readAgentPreparation.mockResolvedValue({ lastPreparedAt: null, regular: false })
    reads.countPreparedBankRows.mockResolvedValue(0)

    const { approveHref } = (await panes()).props.nextStep as { approveHref: string }
    expect(approveHref).toBe('/att-gora?grupp=godkann')
    expect(parsePlace(new URL(approveHref, 'https://example.test').searchParams.get('grupp'))).toBe('godkann')
  })

  it.each([true, false])('ticks off the connect step of Kom igång once an agent is connected (%s)', async (connected) => {
    reads.readAiConnection.mockResolvedValue({ connected, clients: [] })
    const { sections } = await freshRequest()

    const checklist = (await sections.HemChecklistSection({
      companyId: 'company-1',
      userId: 'user-1',
      now: new Date('2026-12-11T08:00:00Z'),
      initialSetup: {} as never,
      vatRegistered: false,
      momsPeriod: null,
    })) as ReactElement<Record<string, unknown>>

    expect(checklist.props.hasMcpKey).toBe(connected)
    expect(reads.readAiConnection).toHaveBeenCalledWith(SERVICE_CLIENT, 'user-1')
  })
})

describe('an empty list in a company that has booked nothing here', () => {
  type Row = Record<string, unknown>
  const verifikat = (source_type: string, extra: Row = {}): Row => ({
    id: `je-${source_type}`, company_id: 'company-1', status: 'posted', entry_date: '2026-03-01', source_type, ...extra,
  })
  const IMPORTED = [verifikat('import', { import_batch_id: 'imp-1' }), verifikat('opening_balance', { import_batch_id: 'imp-1' })]
  const BANK_ROW = { id: 't-1', company_id: 'company-1' }

  const emptyStateProps = async (rows: { journal_entries: Row[]; transactions?: Row[]; bank_connections?: Row[] }, setupOpen: boolean) => {
    request.supabase = createRowsMockSupabase(withImportedEntries({
      sie_imports: rows.journal_entries.includes(IMPORTED[0]) ? [{ id: 'imp-1', company_id: 'company-1', status: 'completed' }] : [],
      transactions: [],
      bank_connections: [],
      ...rows,
    })).supabase
    const { sections } = await freshRequest()
    const { props } = (await sections.HemPanesSection({
      companyId: 'company-1',
      userId: 'user-1',
      now: new Date('2026-12-11T08:00:00Z'),
      setupOpen,
    })) as ReactElement<{ emptyLedger: boolean; noBankFeed: boolean }>
    return { emptyLedger: props.emptyLedger, noBankFeed: props.noBankFeed }
  }

  it('does not count the imported books as got going, with Kom igång closed or open', async () => {
    expect(await emptyStateProps({ journal_entries: IMPORTED }, false)).toEqual({ emptyLedger: false, noBankFeed: true })
    expect(await emptyStateProps({ journal_entries: IMPORTED }, true)).toEqual({ emptyLedger: true, noBankFeed: false })
  })

  it('counts a verifikat booked here, beside imported books or alone', async () => {
    const done = { emptyLedger: false, noBankFeed: false }
    const booked = verifikat('manual', { entry_date: '2026-04-01' })
    for (const setupOpen of [false, true]) {
      expect(await emptyStateProps({ journal_entries: [...IMPORTED, booked] }, setupOpen)).toEqual(done)
      expect(await emptyStateProps({ journal_entries: [booked] }, setupOpen)).toEqual(done)
    }
  })

  it('leaves imported books whose bank rows can arrive the ordinary empty list, with Kom igång closed or open', async () => {
    const done = { emptyLedger: false, noBankFeed: false }
    for (const setupOpen of [false, true]) {
      expect(await emptyStateProps({ journal_entries: IMPORTED, transactions: [BANK_ROW] }, setupOpen)).toEqual(done)
      expect(await emptyStateProps({
        journal_entries: IMPORTED,
        bank_connections: [{ id: 'b-1', company_id: 'company-1', status: 'active' }],
      }, setupOpen)).toEqual(done)
    }
  })

  it('still points a company with no books at all to the open Kom igång, with a bank or without', async () => {
    const notStarted = { emptyLedger: true, noBankFeed: false }
    expect(await emptyStateProps({ journal_entries: [] }, true)).toEqual(notStarted)
    expect(await emptyStateProps({ journal_entries: [], transactions: [BANK_ROW] }, true)).toEqual(notStarted)
  })

  it('never reads a failed ledger read as nothing booked', async () => {
    const failing = createTableMockSupabase()
    failing.setTable('journal_entries', { data: null, error: { message: 'timeout', code: '57014' } })
    failing.setTable('transactions', { data: [], count: 0 })
    failing.setTable('bank_connections', { data: [] })
    for (const setupOpen of [false, true]) {
      request.supabase = failing.supabase
      const { sections } = await freshRequest()
      const { props } = (await sections.HemPanesSection({
        companyId: 'company-1', userId: 'user-1', now: new Date('2026-12-11T08:00:00Z'), setupOpen,
      })) as ReactElement<Record<string, unknown>>
      expect(props).toMatchObject({ emptyLedger: false, noBankFeed: false })
    }
  })
})

describe('the declarations that wait for a signature at Skatteverket', () => {
  it('are read once, for their rows and for the counts', async () => {
    const waiting = [{ kind: 'vat', tax_period: '2026-Q3' }]
    reads.listReturnsToSign.mockResolvedValueOnce(waiting)
    const { sections } = await freshRequest()
    const now = new Date('2026-12-11T08:00:00Z')
    const { props } = (await sections.HemPanesSection({ companyId: 'company-1', userId: 'user-1', now, setupOpen: false })) as ReactElement<Record<string, unknown>>
    expect(props.returnsToSign).toEqual(waiting)
    expect(reads.listReturnsToSign.mock.calls).toEqual([[db.supabase, 'company-1', now]])
    const { getWorklistCounts } = await import('@/lib/worklist')
    const options = vi.mocked(getWorklistCounts).mock.calls.at(-1)?.[2]
    await expect(options?.returnsToSign).resolves.toEqual(waiting)
  })
})

describe('a bank connection that stopped part way', () => {
  const COMPANY = { company_id: 'company-1', aggregator: 'open_payments', bank_name: 'SEB' }
  const WAITING = { ...COMPANY, id: 'b-1', status: 'pending_selection', consent_expires: '2027-03-01T00:00:00Z' }
  const REFUSED = { ...COMPANY, id: 'b-2', status: 'revoked', attempt_state: 'failed', attempt_failure_code: 'PSU_ACCOUNT_MISSING' }
  const ACTIVE = { ...COMPANY, id: 'b-3', status: 'active' }

  const sectionProps = async () => {
    const { sections } = await freshRequest()
    const shared = { companyId: 'company-1', userId: 'user-1', now: new Date('2026-12-11T08:00:00Z') }
    const panes = (await sections.HemPanesSection({ ...shared, setupOpen: false })) as ReactElement<Record<string, unknown>>
    const checklist = (await sections.HemChecklistSection({ ...shared, initialSetup: {} as never, vatRegistered: false, momsPeriod: null })) as ReactElement<Record<string, unknown>>
    return { panes: panes.props, checklist: checklist.props }
  }

  it.each([
    { rows: [WAITING], state: { kind: 'choose_accounts', bankName: 'SEB', connection: { id: 'b-1', aggregator: 'open_payments' } }, connected: false },
    { rows: [REFUSED], state: { kind: 'refused', bankName: 'SEB', failureCode: 'PSU_ACCOUNT_MISSING' }, connected: false },
    { rows: [REFUSED, ACTIVE], state: { kind: 'active' }, connected: true },
    { rows: [], state: { kind: 'none' }, connected: false },
  ])('tells Kom igång and the list the same: $state.kind', async ({ rows, state, connected }) => {
    db.setTable('bank_connections', { data: rows })
    const { panes, checklist } = await sectionProps()
    expect(panes).toMatchObject({ bankState: state, hasActiveBankConnection: connected })
    expect(checklist).toMatchObject({ bankState: state, hasBankConnected: connected })
  })

  it('reads the connections once for the whole page', async () => {
    await sectionProps()
    expect(db.findCalls('bank_connections', 'select')).toHaveLength(1)
    expect(db.findCalls('bank_connections', 'eq')).toEqual([['company_id', 'company-1']])
  })

  it('claims no state when the connections could not be read, and counts the bank as connected', async () => {
    db.setTable('bank_connections', { data: null, error: { message: 'timeout', code: '57014' } })
    const { panes, checklist } = await sectionProps()
    expect(panes).toMatchObject({ bankState: null, hasActiveBankConnection: true, noBankFeed: false })
    expect(checklist).toMatchObject({ bankState: null })
  })
})
