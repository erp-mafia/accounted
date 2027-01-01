import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  makeJournalEntry,
} from '@/tests/helpers'

const mockCreateClient = vi.fn()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => mockCreateClient(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

// Every record the route's logger writes, so a test can say at which level
// an outcome was logged.
const logRecords = vi.hoisted(() => [] as { level: string; msg: string }[])
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return {
    ...actual,
    createLogger: (module: string, base = {}) =>
      actual.createTestLogger(module, logRecords as never, base),
  }
})

import { GET } from '../route'

function buildMockSupabase({
  user = { id: 'user-1', email: 'test@test.se' },
  singleResult = null as ReturnType<typeof makeJournalEntry> | null,
  singleError = null as { message: string } | null,
  referencingIds = [] as { id: string }[],
  chainEntries = [] as ReturnType<typeof makeJournalEntry>[],
  k3Transition = { data: null, error: null } as { data: unknown; error: unknown },
  spendRefusal = { data: null, error: null } as { data: unknown; error: unknown },
  // The highest number the series holds; the entry's own when not given.
  seriesEnd = undefined as number | undefined,
} = {}) {
  const fromCalls: string[] = []
  // The status filters of every journal_entries read.
  const statusFilters: unknown[][] = []
  // The K3 transition's pointer, read apart from the call order below.
  const k3Filters: unknown[][] = []

  const mockFrom = vi.fn().mockImplementation((table: string) => {
    if (table === 'k3_transitions') {
      const k3Builder: Record<string, unknown> = {}
      k3Builder.select = vi.fn().mockReturnValue(k3Builder)
      k3Builder.eq = vi.fn().mockImplementation((...args: unknown[]) => {
        k3Filters.push(args)
        return k3Builder
      })
      k3Builder.maybeSingle = vi.fn().mockResolvedValue(k3Transition)
      return k3Builder
    }
    fromCalls.push(table)
    const callIndex = fromCalls.length

    const builder: Record<string, ReturnType<typeof vi.fn>> = {}
    const chainFn = (name: string) => {
      builder[name] = vi.fn().mockReturnValue(builder)
      return builder[name]
    }

    chainFn('select')
    chainFn('eq')
    chainFn('or')
    builder.in = vi.fn().mockImplementation((...args: unknown[]) => {
      if (args[0] === 'status') statusFilters.push(['in', ...args])
      return builder
    })
    builder.neq = vi.fn().mockImplementation((...args: unknown[]) => {
      if (args[0] === 'status') statusFilters.push(['neq', ...args])
      return builder
    })
    chainFn('order')
    chainFn('limit')

    // First call: single entry fetch (the main entry)
    if (callIndex === 1) {
      builder.maybeSingle = vi.fn().mockResolvedValue({
        data: singleResult,
        error: singleError,
      })
    }

    // Second call: reverse lookup for referencing entries
    if (callIndex === 2) {
      const orResult = { data: referencingIds }
      builder.or = vi.fn().mockResolvedValue(orResult)
    }

    // Third+ calls: chain entries fetch or is_last_in_series check
    if (callIndex >= 3) {
      builder.order = vi.fn().mockReturnValue(builder)
      builder.single = vi.fn().mockResolvedValue({
        data: singleResult ? { voucher_number: seriesEnd ?? singleResult.voucher_number } : null,
      })
      // Also handle when .order resolves directly (chain entries fetch)
      const orderResult = { data: chainEntries }
      builder.order = vi.fn().mockImplementation(() => {
        const obj = { ...builder, ...orderResult }
        obj.then = (fn: (v: unknown) => void) => Promise.resolve(fn(orderResult))
        // Support both .limit().single() and direct resolution
        obj.limit = vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({
            data: singleResult ? { voucher_number: seriesEnd ?? singleResult.voucher_number } : null,
          }),
        })
        return obj
      })
    }

    return builder
  })

  return {
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
    from: mockFrom,
    // spend_item_entry_delete_refusal, the card expense rule delete_last_voucher raises by.
    rpc: vi.fn().mockResolvedValue(spendRefusal),
    k3Filters,
    statusFilters,
  }
}

describe('GET /api/bookkeeping/journal-entries/[id]/chain', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    logRecords.length = 0
  })

  it('returns 401 when not authenticated', async () => {
    mockCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
    })

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('answers a malformed id as not found before any query', async () => {
    const supabase = buildMockSupabase()
    mockCreateClient.mockResolvedValue(supabase)
    const request = createMockRequest('/api/bookkeeping/journal-entries/not-an-id/chain')
    const response = await GET(request, createMockRouteParams({ id: 'not-an-id' }))
    expect(response.status).toBe(404)
    expect((await response.json()).error).toMatchObject({ code: 'JOURNAL_ENTRY_NOT_FOUND' })
    // Auth and company reads may run first; the voucher itself is never read.
    expect(supabase.from).not.toHaveBeenCalledWith('journal_entries')
  })

  it('returns 404 when entry not found', async () => {
    mockCreateClient.mockResolvedValue(buildMockSupabase())

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(404)
    expect(body).toEqual({ error: 'Entry not found' })
  })

  it('answers a failed entry read as a server error, not as a missing entry', async () => {
    mockCreateClient.mockResolvedValue(
      buildMockSupabase({ singleError: { message: 'connection reset' } })
    )

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))

    expect(response.status).toBe(500)
  })

  it('returns entry with empty chain for standalone entry', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' })
    mockCreateClient.mockResolvedValue(
      buildMockSupabase({ singleResult: entry, referencingIds: [] })
    )

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { status, body } = await parseJsonResponse<{ data: { entry: unknown; chain: unknown[] } }>(response)

    expect(status).toBe(200)
    expect(body.data.entry).toEqual(entry)
    expect(body.data.chain).toEqual([])
  })

  it('returns entry with chain for corrected entry', async () => {
    const original = makeJournalEntry({
      id: '11111111-1111-4111-8111-111111111111',
      status: 'reversed',
      reversed_by_id: '22222222-2222-4222-8222-222222222222',
    })
    const storno = makeJournalEntry({
      id: '22222222-2222-4222-8222-222222222222',
      source_type: 'storno',
      reverses_id: '11111111-1111-4111-8111-111111111111',
    })
    const correction = makeJournalEntry({
      id: '33333333-3333-4333-8333-333333333333',
      source_type: 'correction',
      correction_of_id: '11111111-1111-4111-8111-111111111111',
    })

    mockCreateClient.mockResolvedValue(
      buildMockSupabase({
        singleResult: original,
        referencingIds: [{ id: '22222222-2222-4222-8222-222222222222' }, { id: '33333333-3333-4333-8333-333333333333' }],
        chainEntries: [storno, correction],
      })
    )

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { status, body } = await parseJsonResponse<{ data: { entry: unknown; chain: unknown[] } }>(response)

    expect(status).toBe(200)
    expect(body.data.entry).toEqual(original)
    expect(body.data.chain).toHaveLength(2)
  })

  // A cancelled verifikat keeps its number, and delete_last_voucher counts it:
  // the one below it is not the last of the series.
  it('reads the end of the series over every numbered verifikat, a cancelled one too', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted', voucher_number: 1 })
    const supabase = buildMockSupabase({ singleResult: entry, seriesEnd: 2 })
    mockCreateClient.mockResolvedValue(supabase)

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { status, body } = await parseJsonResponse<{ data: { is_last_in_series: boolean } }>(response)

    expect(status).toBe(200)
    expect(body.data.is_last_in_series).toBe(false)
    expect(supabase.statusFilters).toEqual([['neq', 'status', 'draft']])
  })

  // PH 212, crm#1438: "Radera verifikat" is offered on the last verifikat of a
  // series, but the database never deletes an SIE-imported one. The page
  // reads delete_block and offers no delete then.
  it('flags an SIE-imported verifikat that is last in its series', async () => {
    const entry = Object.assign(makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' }), { import_batch_id: 'imp-1' })
    mockCreateClient.mockResolvedValue(buildMockSupabase({ singleResult: entry }))

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { status, body } = await parseJsonResponse<{
      data: { is_last_in_series: boolean; delete_block: string | null }
    }>(response)

    expect(status).toBe(200)
    expect(body.data.is_last_in_series).toBe(true)
    expect(body.data.delete_block).toBe('sie_batch_entry')
  })

  it('leaves delete_block empty for an ordinary last verifikat', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' })
    mockCreateClient.mockResolvedValue(buildMockSupabase({ singleResult: entry }))

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { body } = await parseJsonResponse<{
      data: { is_last_in_series: boolean; delete_block: string | null }
    }>(response)

    expect(body.data.is_last_in_series).toBe(true)
    expect(body.data.delete_block).toBeNull()
  })

  // The verifikat a booked transition to K3 was posted with: the database
  // keeps its lines and its date and never deletes it (migrations
  // 20261210142317, 20261210060512). The page reads k3_transition_voucher and
  // offers neither, only its text and the storno.
  type K3Body = { data: { k3_transition_voucher: boolean; delete_block: string | null; is_last_in_series: boolean } }
  const getChain = async () =>
    parseJsonResponse<K3Body>(
      await GET(createMockRequest('/api/bookkeeping/journal-entries/11111111-1111-4111-8111-111111111111/chain'), createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' })),
    )

  it('flags the verifikat the K3 transition names, read by company and verifikat', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted', source_type: 'system' })
    const client = buildMockSupabase({ singleResult: entry, k3Transition: { data: { id: 'k3t-1' }, error: null } })
    mockCreateClient.mockResolvedValue(client)

    const { status, body } = await getChain()

    expect(status).toBe(200)
    expect(body.data.k3_transition_voucher).toBe(true)
    expect(client.k3Filters).toEqual([
      ['company_id', 'company-1'],
      ['journal_entry_id', '11111111-1111-4111-8111-111111111111'],
    ])
    // The delete is not one of the SIE blocks: the page reads the flag.
    expect(body.data.is_last_in_series).toBe(true)
    expect(body.data.delete_block).toBeNull()
  })

  it('leaves the flag off for a system verifikat no transition names', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted', source_type: 'system' })
    mockCreateClient.mockResolvedValue(buildMockSupabase({ singleResult: entry }))

    const { body } = await getChain()

    expect(body.data.k3_transition_voucher).toBe(false)
  })

  it('leaves the flag off for any other verifikat without reading the transition', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' })
    const client = buildMockSupabase({ singleResult: entry, k3Transition: { data: { id: 'k3t-1' }, error: null } })
    mockCreateClient.mockResolvedValue(client)

    const { body } = await getChain()

    expect(body.data.k3_transition_voucher).toBe(false)
    expect(client.from).not.toHaveBeenCalledWith('k3_transitions')
  })

  it('answers the page as before when the transition cannot be read, logged as a warning', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted', source_type: 'system' })
    mockCreateClient.mockResolvedValue(
      buildMockSupabase({ singleResult: entry, k3Transition: { data: null, error: { code: '08006', message: 'connection reset' } } }),
    )

    const { status, body } = await getChain()

    expect(status).toBe(200)
    expect(body.data.k3_transition_voucher).toBe(false)
    expect(logRecords.some((r) => r.level === 'warn' && r.msg === 'failed to read the K3 transition for the verifikat page')).toBe(true)
    expect(logRecords.filter((r) => r.level === 'error')).toEqual([])
  })

  // A card expense's verifikat (migration 20261214161513): delete_last_voucher
  // refuses the verifikat a card expense booked before is linked to, and a
  // storno that released one. The page reads spend_item_delete_block, read
  // by the same rule, and offers no delete where the database refuses it.
  type SpendBody = { data: { spend_item_delete_block: string | null; delete_block: string | null; is_last_in_series: boolean } }
  const getSpendChain = async () =>
    parseJsonResponse<SpendBody>(
      await GET(createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain'), createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' })),
    )

  it('flags the verifikat a card expense is linked to, read by the rule the delete raises by', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' })
    const client = buildMockSupabase({ singleResult: entry, spendRefusal: { data: 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK', error: null } })
    mockCreateClient.mockResolvedValue(client)

    const { status, body } = await getSpendChain()

    expect(status).toBe(200)
    expect(body.data.spend_item_delete_block).toBe('spend_item_link')
    expect(client.rpc).toHaveBeenCalledWith('spend_item_entry_delete_refusal', { p_company_id: 'company-1', p_entry_id: '11111111-1111-4111-8111-111111111111' })
    expect(body.data.is_last_in_series).toBe(true)
    expect(body.data.delete_block).toBeNull()
  })

  it('flags a storno that released a card expense', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' })
    mockCreateClient.mockResolvedValue(
      buildMockSupabase({ singleResult: entry, spendRefusal: { data: 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_STORNO', error: null } }),
    )

    const { body } = await getSpendChain()

    expect(body.data.spend_item_delete_block).toBe('spend_item_storno')
  })

  it('leaves the card expense flag off for a verifikat the rule does not refuse', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' })
    mockCreateClient.mockResolvedValue(buildMockSupabase({ singleResult: entry }))

    const { body } = await getSpendChain()

    expect(body.data.spend_item_delete_block).toBeNull()
    expect(logRecords.filter((r) => r.level === 'warn' || r.level === 'error')).toEqual([])
  })

  it('reads no card expense rule for a draft, which is deleted whatever links it', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'draft' })
    const client = buildMockSupabase({ singleResult: entry, spendRefusal: { data: 'JOURNAL_ENTRY_DELETE_SPEND_ITEM_LINK', error: null } })
    mockCreateClient.mockResolvedValue(client)

    const { body } = await getSpendChain()

    expect(body.data.spend_item_delete_block).toBeNull()
    expect(client.rpc).not.toHaveBeenCalled()
  })

  it('answers the page as before when the card expense rule cannot be read, logged as a warning', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' })
    mockCreateClient.mockResolvedValue(
      buildMockSupabase({ singleResult: entry, spendRefusal: { data: null, error: { code: '08006', message: 'connection reset' } } }),
    )

    const { status, body } = await getSpendChain()

    expect(status).toBe(200)
    expect(body.data.spend_item_delete_block).toBeNull()
    expect(logRecords.some((r) => r.level === 'warn' && r.msg === 'failed to read the card expense delete rule for the verifikat page')).toBe(true)
    expect(logRecords.filter((r) => r.level === 'error')).toEqual([])
  })

  // #5524: the page offers to take the IB mark off only where the database
  // would, and asks nothing for any other verifikat.
  describe('the accounts an opening balance leaves out', () => {
    const getLeftOut = async () =>
      parseJsonResponse<{ data: { opening_balance_leaves_out: string[] } }>(
        await GET(createMockRequest('/api/bookkeeping/journal-entries/11111111-1111-4111-8111-111111111111/chain'), createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' })),
      )
    const withRpc = (entry: ReturnType<typeof makeJournalEntry>, answer: unknown) => {
      const client = buildMockSupabase({ singleResult: entry })
      client.rpc = vi.fn().mockImplementation(async (fn: string) => (fn === 'marked_opening_balance_left_out' ? answer : { data: null, error: null }))
      mockCreateClient.mockResolvedValue(client)
      return client
    }

    it('are answered for a posted opening balance', async () => {
      const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted', source_type: 'opening_balance' })
      const client = withRpc(entry, { data: [{ account_number: '2081' }, { account_number: '1510' }], error: null })

      expect((await getLeftOut()).body.data.opening_balance_leaves_out).toEqual(['1510', '2081'])
      expect(client.rpc).toHaveBeenCalledWith('marked_opening_balance_left_out', { p_company_id: 'company-1', p_entry_id: '11111111-1111-4111-8111-111111111111' })
    })

    it('are not asked for on an ordinary verifikat', async () => {
      const client = withRpc(makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' }), { data: [{ account_number: '1510' }], error: null })

      expect((await getLeftOut()).body.data.opening_balance_leaves_out).toEqual([])
      expect(client.rpc.mock.calls.map(([fn]) => fn)).not.toContain('marked_opening_balance_left_out')
    })

    it('are none when they cannot be read, and the page still answers', async () => {
      const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted', source_type: 'opening_balance' })
      withRpc(entry, { data: null, error: { message: 'connection reset' } })

      const { status, body } = await getLeftOut()
      expect(status).toBe(200)
      expect(body.data.opening_balance_leaves_out).toEqual([])
      expect(logRecords.some((r) => r.level === 'warn' && r.msg.startsWith('failed to read what the opening balance leaves out'))).toBe(true)
    })
  })
})
