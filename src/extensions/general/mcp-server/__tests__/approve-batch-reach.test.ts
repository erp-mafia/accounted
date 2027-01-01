/**
 * gnubok_approve_pending_operation with batch_id reaches only the companies
 * this connection reaches.
 *
 * A gnubok_stage_across_companies batch spans companies, and the approval
 * reads it through the service role. The read names its companies: the pin
 * when the connection is pinned (`?company=`), else the key's allowlist, and
 * of those only the person's live memberships. A member anywhere else is not
 * read, so it is neither committed nor named in the answer, and the counts
 * leave it out. A person with no pin and no allowlist still approves the
 * whole batch across their companies.
 *
 * The double answers from rows, applying every filter the read sends, so a
 * read that names no companies gets every company's members back, as the
 * service role would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { getMultiUserState } from '@/lib/entitlements/multi-user'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { createRowsMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({
  commit: vi.fn(),
  serviceClient: null as unknown,
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('@/lib/pending-operations/commit', () => ({
  commitPendingOperation: (...args: unknown[]) => mocks.commit(...args),
}))
vi.mock('@/lib/processing-history/append', () => ({ appendProcessingHistory: vi.fn() }))
vi.mock('@/lib/clients/fetch-client-overview', () => ({ getByraMembership: vi.fn().mockResolvedValue(null) }))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/multi-user')>()
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'entitled', graceEndsAt: null }) }
})
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>()
  return {
    ...actual,
    validateApiKey: vi.fn(async () => ({
      userId: USER_ID,
      companyId: HOME,
      scopes: ['companies:read', 'pending_operations:read', 'pending_operations:approve'],
      apiKeyId: 'key-1',
      apiKeyName: 'Test Key',
      mode: 'live',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
    })),
    createServiceClientNoCookies: vi.fn(() => mocks.serviceClient),
  }
})

import { handleMcpRequest, tools } from '../server'

const USER_ID = 'user-1'
/** The connection's company: the pin, the allowlist, or the only membership. */
const HOME = '11111111-1111-4111-8111-111111111111'
/** Another company of the same person in the byrå cases. */
const SECOND = '22222222-2222-4222-8222-222222222222'
/** A third company of the batch. */
const THIRD = '33333333-3333-4333-8333-333333333333'
const BATCH_ID = '8c1f0000-0000-4000-8000-000000000001'
const ENDPOINT = 'http://localhost:3000/api/extensions/ext/mcp-server/mcp'

const OP = {
  home: 'a0000000-0000-4000-8000-000000000001',
  second: 'a0000000-0000-4000-8000-000000000002',
  secondHigh: 'a0000000-0000-4000-8000-000000000003',
  third: 'a0000000-0000-4000-8000-000000000004',
}

const approveTool = tools.find((t) => t.name === 'gnubok_approve_pending_operation')!

function member(id: string, companyId: string, at: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    company_id: companyId,
    batch_id: BATCH_ID,
    status: 'pending',
    operation_type: 'ignore_transaction',
    risk_level: 'low',
    params: {},
    result_data: null,
    created_at: `2026-12-01T10:00:0${at}.000000+00:00`,
    ...overrides,
  }
}

/** One batch over three companies; the types and risks outside HOME differ from HOME's. */
function batchRows() {
  return [
    member(OP.home, HOME, '1'),
    member(OP.second, SECOND, '2', { operation_type: 'categorize_transaction', risk_level: 'medium' }),
    member(OP.secondHigh, SECOND, '3', { operation_type: 'create_voucher', risk_level: 'high' }),
    member(OP.third, THIRD, '4', { operation_type: 'create_supplier' }),
  ]
}

const NAMES: Record<string, string> = { [HOME]: 'Hem AB', [SECOND]: 'Andra AB', [THIRD]: 'Tredje AB' }

/** How a membership differs from a live owner's. */
type Stated = { role?: string; archivedAt?: string }

/**
 * The person's memberships, as company_members rows with their company
 * embedded, in the order given: live owners unless `stated` says otherwise.
 */
function membershipRows(companyIds: string[], stated: Record<string, Stated> = {}) {
  return companyIds.map((companyId, index) => {
    const name = NAMES[companyId] ?? `Bolag ${index}`
    return {
      id: `m-${String(index).padStart(4, '0')}`,
      user_id: USER_ID,
      company_id: companyId,
      role: stated[companyId]?.role ?? 'owner',
      companies: {
        id: companyId,
        name,
        archived_at: stated[companyId]?.archivedAt ?? null,
        company_settings: { company_name: name },
      },
    }
  })
}

function books(memberOf: string[], stated: Record<string, Stated> = {}, pending = batchRows()) {
  return createRowsMockSupabase({
    company_members: membershipRows(memberOf, stated),
    company_settings: Object.entries(NAMES).map(([company_id, company_name]) => ({ company_id, company_name })),
    pending_operations: pending,
  })
}

/** Everything about a company outside HOME that an answer must not carry. */
const OUTSIDE_HOME = [SECOND, THIRD, OP.second, OP.secondHigh, OP.third, 'categorize_transaction', 'create_voucher', 'create_supplier', 'Andra AB', 'Tredje AB']

/** The whole answer when only HOME's member is in reach: nothing else, not even a count. */
const HOME_ONLY_ANSWER = {
  status: 'batch',
  batch_id: BATCH_ID,
  results: [
    {
      operation_id: OP.home,
      company_id: HOME,
      operation_type: 'ignore_transaction',
      risk_level: 'low',
      company_name: 'Hem AB',
      status: 'committed',
      operation_status: 'committed',
    },
  ],
  committed: 1,
  skipped: 0,
  failed: 0,
}

const approveBatch = (supabase: unknown, actor: Record<string, unknown>) =>
  approveTool.execute({ batch_id: BATCH_ID }, HOME, USER_ID, supabase as never, actor as never) as Promise<Record<string, unknown>>

const committedCompanies = () => mocks.commit.mock.calls.map((call) => call[2])

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  mocks.commit.mockResolvedValue({ status: 'committed', data: {}, operation_status: 'committed' })
  vi.mocked(getMultiUserState).mockResolvedValue({ state: 'entitled', graceEndsAt: null })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('gnubok_approve_pending_operation with batch_id: only the companies in reach', () => {
  it('a pinned connection commits and names nothing outside the pin, for a person who is also a member there', async () => {
    const { supabase, findCalls } = books([HOME, SECOND, THIRD])

    const result = await approveBatch(supabase, {
      type: 'api_key',
      id: 'key-1',
      unattendedCommitLimit: null,
      allowedCompanyIds: null,
      pinnedCompanyId: HOME,
    })

    expect(committedCompanies()).toEqual([HOME])
    expect(result).toEqual(HOME_ONLY_ANSWER)
    for (const outside of OUTSIDE_HOME) expect(JSON.stringify(result)).not.toContain(outside)
    // The read itself named the pin only.
    expect(findCalls('pending_operations', 'in')).toEqual([['company_id', [HOME]]])
  })

  it('a key allowed one company commits and names nothing outside its allowlist', async () => {
    const { supabase, findCalls } = books([HOME, SECOND, THIRD])

    const result = await approveBatch(supabase, {
      type: 'api_key',
      id: 'key-1',
      unattendedCommitLimit: null,
      allowedCompanyIds: [HOME],
    })

    expect(committedCompanies()).toEqual([HOME])
    expect(result).toEqual(HOME_ONLY_ANSWER)
    for (const outside of OUTSIDE_HOME) expect(JSON.stringify(result)).not.toContain(outside)
    expect(findCalls('pending_operations', 'in')).toEqual([['company_id', [HOME]]])
  })

  it('a member of one company only learns nothing about the other companies of the batch', async () => {
    const { supabase } = books([HOME])

    const result = await approveBatch(supabase, { type: 'api_key', id: 'key-1', unattendedCommitLimit: null })

    expect(committedCompanies()).toEqual([HOME])
    expect(result).toEqual(HOME_ONLY_ANSWER)
    for (const outside of OUTSIDE_HOME) expect(JSON.stringify(result)).not.toContain(outside)
  })

  it('a batch with no member in reach answers as a batch that does not exist', async () => {
    const actor = { type: 'api_key', id: 'key-1', unattendedCommitLimit: null }
    const elsewhere = createRowsMockSupabase({
      company_members: membershipRows([HOME]),
      company_settings: [],
      pending_operations: batchRows().filter((row) => row.company_id !== HOME),
    }).supabase
    const nowhere = createRowsMockSupabase({
      company_members: membershipRows([HOME]),
      company_settings: [],
      pending_operations: [],
    }).supabase

    const outOfReach = await approveBatch(elsewhere, actor).then(
      () => null,
      (err: Error & { code?: string }) => ({ code: err.code, message: err.message }),
    )
    const unknown = await approveBatch(nowhere, actor).then(
      () => null,
      (err: Error & { code?: string }) => ({ code: err.code, message: err.message }),
    )

    expect(outOfReach).toMatchObject({ code: 'NOT_FOUND' })
    expect(outOfReach).toEqual(unknown)
    for (const outside of OUTSIDE_HOME) expect(outOfReach?.message).not.toContain(outside)
    expect(mocks.commit).not.toHaveBeenCalled()
  })

  it('a person with no pin and no allowlist still approves the batch across every company they are a member of', async () => {
    const { supabase, findCalls } = books([HOME, SECOND, THIRD])

    const result = await approveBatch(supabase, { type: 'api_key', id: 'key-1', unattendedCommitLimit: null })

    // Oldest staged first; the high-risk member is listed for its own approval.
    expect(committedCompanies()).toEqual([HOME, SECOND, THIRD])
    expect(result).toMatchObject({ status: 'batch', committed: 3, skipped: 1, failed: 0 })
    expect(result.results).toEqual([
      expect.objectContaining({ operation_id: OP.home, company_id: HOME, status: 'committed' }),
      expect.objectContaining({ operation_id: OP.second, company_id: SECOND, status: 'committed' }),
      expect.objectContaining({ operation_id: OP.secondHigh, company_id: SECOND, status: 'skipped', reason: 'high_risk_requires_individual_approval' }),
      expect.objectContaining({ operation_id: OP.third, company_id: THIRD, status: 'committed' }),
    ])
    expect(findCalls('pending_operations', 'in')).toEqual([['company_id', [HOME, SECOND, THIRD]]])
  })

  it('leaves a member that skips the check for double booking to an approval of its own', async () => {
    const warning = 'Varningen för dubbel bokföring hoppas över: verifikat A12 (2026-12-20) bokför redan samma belopp.'
    const { supabase } = books([HOME, SECOND], {}, [
      member(OP.home, HOME, '1'),
      member(OP.second, SECOND, '2', {
        operation_type: 'categorize_transaction',
        risk_level: 'medium',
        params: { allow_duplicate: true },
        preview_data: { compliance_warning: warning },
      }),
    ])

    const result = await approveBatch(supabase, { type: 'api_key', id: 'key-1', unattendedCommitLimit: null })

    expect(committedCompanies()).toEqual([HOME])
    expect(result).toMatchObject({ status: 'batch', committed: 1, skipped: 1, failed: 0 })
    expect((result.results as unknown[])[1]).toMatchObject({
      operation_id: OP.second,
      company_id: SECOND,
      status: 'skipped',
      reason: 'skips_duplicate_check_requires_individual_approval',
      compliance_warning: warning,
    })
  })

  it('leaves out an archived company and one the seat gate pauses for the person, and names neither', async () => {
    vi.stubEnv('MULTI_USER_SEAT_GATE', 'true')
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
    vi.mocked(getMultiUserState).mockImplementation(async (_supabase, companyId) => ({
      state: companyId === THIRD ? 'frozen' : 'entitled',
      graceEndsAt: null,
    }))
    const { supabase, findCalls } = books([HOME, SECOND, THIRD], {
      [SECOND]: { archivedAt: '2026-11-30T12:00:00.000Z' },
      [THIRD]: { role: 'member' },
    })

    const result = await approveBatch(supabase, { type: 'api_key', id: 'key-1', unattendedCommitLimit: null })

    expect(committedCompanies()).toEqual([HOME])
    expect(result).toEqual(HOME_ONLY_ANSWER)
    for (const outside of OUTSIDE_HOME) expect(JSON.stringify(result)).not.toContain(outside)
    expect(findCalls('pending_operations', 'in')).toEqual([['company_id', [HOME]]])
  })

  it('reads a reach wider than one slice in slices and commits oldest staged first across them', async () => {
    const companies = Array.from(
      { length: ID_READ_CHUNK + 50 },
      (_, n) => `c0000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    )
    const first = companies[0]
    const last = companies[companies.length - 1]
    // Read in the first slice but staged last; read in the last slice but staged first.
    const { supabase, findCalls } = books(companies, {}, [
      member('a0000000-0000-4000-8000-0000000000a1', first, '9'),
      member('a0000000-0000-4000-8000-0000000000a2', last, '1'),
    ])

    const result = await approveBatch(supabase, { type: 'api_key', id: 'key-1', unattendedCommitLimit: null })

    expect(findCalls('pending_operations', 'in').map(([, ids]) => (ids as string[]).length)).toEqual([ID_READ_CHUNK, 50])
    expect(committedCompanies()).toEqual([last, first])
    expect(result).toMatchObject({ status: 'batch', committed: 2, skipped: 0, failed: 0 })
  })

  it('answers a failed membership read as retryable, before reading the batch', async () => {
    const db = books([HOME, SECOND, THIRD])
    db.setTable('company_members', () => ({
      data: null,
      error: { code: '57014', message: 'canceling statement due to statement timeout' },
    }))

    const refusal = await approveBatch(db.supabase, { type: 'api_key', id: 'key-1', unattendedCommitLimit: null }).then(
      () => null,
      (err: Error & { code?: string }) => ({ code: err.code, message: err.message }),
    )

    expect(refusal).toMatchObject({ code: 'TRANSIENT_ERROR' })
    expect(db.tables()).not.toContain('pending_operations')
    expect(mocks.commit).not.toHaveBeenCalled()
  })
})

describe('gnubok_approve_pending_operation with batch_id through a pinned connection', () => {
  it('commits and names nothing outside the pinned company', async () => {
    mocks.serviceClient = books([HOME, SECOND, THIRD]).supabase
    const url = new URL(ENDPOINT)
    url.searchParams.set('company', HOME)

    const response = await handleMcpRequest(
      new Request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gnubok_sk_test-token' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'gnubok_approve_pending_operation', arguments: { batch_id: BATCH_ID } },
        }),
      }),
    )
    const json = await response.json()
    const result = json.result as { isError?: boolean; content: Array<{ text: string }> }

    expect(result.isError).not.toBe(true)
    expect(committedCompanies()).toEqual([HOME])
    const answer = JSON.parse(result.content[0].text) as Record<string, unknown>
    expect(answer).toMatchObject({ status: 'batch', committed: 1, skipped: 0, failed: 0 })
    for (const outside of OUTSIDE_HOME) expect(result.content[0].text).not.toContain(outside)
  })
})
