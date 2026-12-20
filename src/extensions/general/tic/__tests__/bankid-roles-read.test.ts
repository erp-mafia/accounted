/**
 * The company roles a BankID identification brings (refreshCompanyRoles in
 * ../index.ts): read at sign-in, at sign-up and when BankID is linked, beside
 * the answer to the person and never in its way.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, createRowsMockSupabase, parseJsonResponse, testRoutes } from '@/tests/helpers'

/** What the routes handed to after(), run by the test once it has the answer. */
const later = vi.hoisted(() => ({ tasks: [] as Array<() => unknown> }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => unknown) => {
    later.tasks.push(task)
  },
}))

vi.mock('../lib/bankid-client', () => ({
  startBankIdAuth: vi.fn(),
  pollBankIdSession: vi.fn(),
  collectBankIdResult: vi.fn(),
  cancelBankIdSession: vi.fn(),
  requestEnrichment: vi.fn(),
  fetchEnrichmentData: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn(), createClient: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../lib/bankid-confirmation-mail', () => ({
  sendBankIdSignupConfirmation: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/legal/acceptance', () => ({ recordSignupAcceptances: vi.fn() }))
vi.mock('@/lib/auth/brand-signup-gate', () => ({
  evaluateBrandSignupGate: vi.fn().mockResolvedValue({ allowed: true }),
  readInviteTokenFromCookieHeader: vi.fn().mockReturnValue(null),
}))

import { fetchEnrichmentData, requestEnrichment } from '../lib/bankid-client'
import { hashPersonalNumber } from '@/lib/auth/bankid'
import { requireAuth } from '@/lib/auth/require-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { ticExtension } from '../index'
import { BANKID_FLOW_COOKIE, BANKID_FLOW_ID_HEADER, signBankIdFlow, type BankIdFlowMode } from '../lib/bankid-flow-cookie'
import { sealBankIdResult } from '../lib/bankid-flow-result'
import { TICAPIError } from '../lib/tic-types'

const ANNA = { personalNumber: '199001011234', givenName: 'Anna', surname: 'Andersson', name: 'Anna Andersson' }
const ROLE = {
  companyId: 12345,
  companyRegistrationNumber: '5566778899',
  legalName: 'Exempel AB',
  legalEntityType: 'AB',
  positionTypes: ['LE'],
  positionDescriptions: ['Styrelseledamot'],
  positionStart: '2020-01-15',
  positionEnd: null,
  companyStatus: '',
}
const ENRICHED = {
  enrichmentId: 'enr-1',
  sessionId: 'test-session',
  status: 'Completed' as const,
  requestedTypes: ['SPAR' as const, 'CompanyRoles' as const],
  completedTypes: ['SPAR' as const, 'CompanyRoles' as const],
  secureUrl: '/api/v1/enrichment/data/abc',
  secureUrlExpiresAtUtc: '2026-12-11T12:00:00Z',
}
const DATA = {
  personalNumber: ANNA.personalNumber,
  name: ANNA.name,
  enrichedAtUtc: '2026-12-11T11:30:00Z',
  companyRoles: [ROLE],
}
const TIMED_OUT = new TICAPIError('Request timeout', undefined, 'TIMEOUT')

type Row = Record<string, unknown>

/** The database as the routes see it; `rows` is live, `stored()` the roles written. `spent`: the session was claimed before. */
function database(rows: { bankid_identities: Row[] }, { spent = false, deleteFails = false }: { spent?: boolean; deleteFails?: boolean } = {}) {
  const writes: { table: string; method: string; row: unknown }[] = []
  const { supabase } = createRowsMockSupabase({ ...rows, bankid_enrichment: [], bankid_consumed_sessions: [] }, writes, {
    answerWrite: (write) => {
      // The test rows are live: a deleted link is gone for the next read.
      if (write.table === 'bankid_identities' && write.method === 'delete') {
        if (deleteFails) return { data: null, error: { code: 'XX000', message: 'boom' } }
        rows.bankid_identities.length = 0
      }
      return spent && write.table === 'bankid_consumed_sessions' ? { data: null, error: { code: '23505', message: 'duplicate key' } } : undefined
    },
  })
  const admin = {
    createUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null }),
    updateUserById: vi.fn().mockResolvedValue({ data: {}, error: null }),
    generateLink: vi.fn().mockResolvedValue({ data: { properties: { hashed_token: 'magic-token-hash' } }, error: null }),
    getUserById: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1', email: 'anna@example.com' } } }),
  }
  vi.mocked(createServiceClient).mockReturnValue({ ...supabase, auth: { admin } } as unknown as ReturnType<typeof createServiceClient>)
  return {
    admin,
    stored: () => writes.filter((w) => w.table === 'bankid_enrichment').map((w) => w.row),
    claimed: () => writes.filter((w) => w.table === 'bankid_consumed_sessions').map((w) => w.row),
    bound: () => writes.filter((w) => w.table === 'bankid_identities').map((w) => w.row),
  }
}

const linkedIdentity = (): Row => ({
  user_id: 'user-1',
  personal_number_hash: hashPersonalNumber(ANNA.personalNumber),
  email_verified_at: '2026-01-01T00:00:00Z',
})

async function ask(path: '/bankid/complete' | '/bankid/link', mode: BankIdFlowMode, body?: unknown, openedBy = 'user-1'): Promise<Response> {
  const route = testRoutes(ticExtension).find((r) => r.method === 'POST' && r.path === path)
  if (!route) throw new Error(`POST ${path} not found`)
  const cookie = await signBankIdFlow({
    version: 1,
    sessionId: 'test-session',
    flowId: 'flow-1',
    mode,
    userId: mode === 'link' ? openedBy : undefined,
    startedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    result: sealBankIdResult(ANNA),
  })
  return route.handler(
    createMockRequest(`/api/extensions/ext/tic${path}`, {
      method: 'POST',
      headers: { cookie: `${BANKID_FLOW_COOKIE}=${encodeURIComponent(cookie)}`, [BANKID_FLOW_ID_HEADER]: 'flow-1' },
      body,
    }),
  )
}

/** The doors a BankID identification ends at, each with the answer that means it worked. */
const DOORS = [
  {
    door: 'sign-in',
    rows: () => ({ bankid_identities: [linkedIdentity()] }),
    ask: () => ask('/bankid/complete', 'login'),
    worked: { data: { tokenHash: 'magic-token-hash', type: 'magiclink', isNewUser: false } },
  },
  {
    door: 'sign-up',
    rows: () => ({ bankid_identities: [] }),
    ask: () => ask('/bankid/complete', 'signup', { email: 'anna@example.com' }),
    worked: { data: { status: 'confirmation_sent', email: 'anna@example.com' } },
  },
  {
    door: 'linking',
    rows: () => ({ bankid_identities: [] }),
    ask: () => ask('/bankid/link', 'link'),
    worked: { data: { linked: true } },
  },
  {
    door: 'linking a BankID the account already has',
    rows: () => ({ bankid_identities: [linkedIdentity()] }),
    ask: () => ask('/bankid/link', 'link'),
    worked: { data: { linked: true, alreadyLinked: true } },
  },
]

/** Real event-loop turns (WebCrypto in the flow cookie needs them) until `check` holds, for five seconds at most. */
async function until(check: () => boolean): Promise<void> {
  const start = Date.now()
  while (!check() && Date.now() - start < 5_000) await new Promise((resolve) => setImmediate(resolve))
  expect(check()).toBe(true)
}

/** Let what after() was given run to its end, every pause in it included. */
async function afterTheAnswer(): Promise<void> {
  const rest = Promise.all(later.tasks.map((task) => task()))
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  await rest
}

/** A promise the test settles itself: TIC taking its time. */
function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
  later.tasks = []
  vi.stubEnv('BANKID_ENCRYPTION_KEY', 'a'.repeat(64))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' }, supabase: {}, error: null } as unknown as Awaited<ReturnType<typeof requireAuth>>)
  vi.mocked(requestEnrichment).mockReset().mockResolvedValue(ENRICHED)
  vi.mocked(fetchEnrichmentData).mockReset().mockResolvedValue(DATA)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe.each(DOORS)('company roles at $door', ({ rows, ask: askDoor, worked }) => {
  it('are stored for the person', async () => {
    const db = database(rows())

    const { status, body } = await parseJsonResponse(await askDoor())

    expect(status).toBe(200)
    expect(body).toEqual(worked)
    expect(db.stored()).toEqual([{ user_id: 'user-1', company_roles: [ROLE], enriched_at_utc: DATA.enrichedAtUtc }])
  })

  it('hold the answer for three seconds at most, and are stored after it', async () => {
    const tic = pending<typeof ENRICHED>()
    vi.mocked(requestEnrichment).mockReturnValue(tic.promise)
    const db = database(rows())
    let answer: Response | undefined
    void askDoor().then((response) => {
      answer = response
    })
    await until(() => vi.mocked(requestEnrichment).mock.calls.length === 1)

    await vi.advanceTimersByTimeAsync(2_999)
    expect(answer).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await until(() => answer !== undefined)

    const { status, body } = await parseJsonResponse(answer!)
    expect(status).toBe(200)
    expect(body).toEqual(worked)
    expect(db.stored()).toEqual([])

    // The platform keeps the instance for what after() was given and no
    // longer, so that must not end before the roles are stored.
    const storedWhenItEnded = Promise.all(later.tasks.map((task) => task())).then(() => db.stored())
    tic.resolve(ENRICHED)
    await expect(storedWhenItEnded).resolves.toEqual([
      { user_id: 'user-1', company_roles: [ROLE], enriched_at_utc: DATA.enrichedAtUtc },
    ])
  })

  it('are asked for once more when TIC times out', async () => {
    vi.mocked(requestEnrichment).mockRejectedValueOnce(TIMED_OUT)
    const db = database(rows())
    let answer: Response | undefined
    void askDoor().then((response) => {
      answer = response
    })
    await until(() => vi.mocked(requestEnrichment).mock.calls.length === 1)
    await vi.advanceTimersByTimeAsync(3_000)
    await until(() => answer !== undefined)
    await afterTheAnswer()

    expect(answer!.status).toBe(200)
    expect(requestEnrichment).toHaveBeenCalledTimes(2)
    expect(db.stored()).toEqual([{ user_id: 'user-1', company_roles: [ROLE], enriched_at_utc: DATA.enrichedAtUtc }])
  })

  it('never fail the answer, whatever TIC does', async () => {
    vi.mocked(requestEnrichment).mockRejectedValue(TIMED_OUT)
    const db = database(rows())
    let answer: Response | undefined
    void askDoor().then((response) => {
      answer = response
    })
    await until(() => vi.mocked(requestEnrichment).mock.calls.length === 1)
    await vi.advanceTimersByTimeAsync(3_000)
    await until(() => answer !== undefined)
    await afterTheAnswer()

    const { status, body } = await parseJsonResponse(answer!)
    expect(status).toBe(200)
    expect(body).toEqual(worked)
    // Once more and no further: TIC bills and rate limits what it is asked.
    expect(requestEnrichment).toHaveBeenCalledTimes(2)
    expect(db.stored()).toEqual([])
  })
})

describe('what is asked again', () => {
  async function signIn(): Promise<{ stored: () => unknown[] }> {
    const db = database({ bankid_identities: [linkedIdentity()] })
    let answer: Response | undefined
    void ask('/bankid/complete', 'login').then((response) => {
      answer = response
    })
    await until(() => vi.mocked(requestEnrichment).mock.calls.length >= 1)
    await vi.advanceTimersByTimeAsync(3_000)
    await until(() => answer !== undefined)
    await afterTheAnswer()
    expect(answer!.status).toBe(200)
    return db
  }

  it('is not the enrichment TIC has answered: it enriches a session once', async () => {
    vi.mocked(fetchEnrichmentData).mockRejectedValueOnce(new TICAPIError('Bad gateway', 502))
    const db = await signIn()

    expect(requestEnrichment).toHaveBeenCalledTimes(1)
    expect(fetchEnrichmentData).toHaveBeenCalledTimes(2)
    expect(db.stored()).toHaveLength(1)
  })

  it('is not a request TIC refused', async () => {
    vi.mocked(requestEnrichment).mockRejectedValue(
      new TICAPIError('TIC Identity API error: {"error":"Session has already been enriched"}', 400),
    )
    const db = await signIn()

    expect(requestEnrichment).toHaveBeenCalledTimes(1)
    expect(db.stored()).toEqual([])
  })
})

describe('what is stored', () => {
  async function storedFrom(enriched: object, data: object): Promise<unknown[]> {
    vi.mocked(requestEnrichment).mockResolvedValue({ ...ENRICHED, ...enriched })
    vi.mocked(fetchEnrichmentData).mockResolvedValue({ ...DATA, ...data })
    const db = database({ bankid_identities: [linkedIdentity()] })
    expect((await ask('/bankid/complete', 'login')).status).toBe(200)
    return db.stored()
  }

  it('is the fields the app knows of a role, not all TIC sends', async () => {
    const stored = await storedFrom({}, { companyRoles: [{ ...ROLE, signingAuthorityAnalysis: { summary: 'Firman tecknas av styrelsen.' } }] })
    expect(stored).toEqual([{ user_id: 'user-1', company_roles: [ROLE], enriched_at_utc: DATA.enrichedAtUtc }])
  })

  it('is no roles for a person TIC knows to have none', async () => {
    const stored = await storedFrom({ completedTypes: ['SPAR'] }, { companyRoles: undefined })
    expect(stored).toEqual([{ user_id: 'user-1', company_roles: [], enriched_at_utc: DATA.enrichedAtUtc }])
  })

  it('stays as it was when TIC could not read the roles', async () => {
    const stored = await storedFrom({ status: 'PartiallyCompleted', completedTypes: ['SPAR'] }, { companyRoles: undefined })
    expect(stored).toEqual([])
  })
})

describe('roles that arrive late', () => {
  it('are dropped when the BankID is no longer the account\'s', async () => {
    const tic = pending<typeof ENRICHED>()
    vi.mocked(requestEnrichment).mockReturnValue(tic.promise)
    const identities = [linkedIdentity()]
    const db = database({ bankid_identities: identities })
    let answer: Response | undefined
    void ask('/bankid/complete', 'login').then((response) => {
      answer = response
    })
    await until(() => vi.mocked(requestEnrichment).mock.calls.length === 1)
    await vi.advanceTimersByTimeAsync(3_000)
    await until(() => answer !== undefined)

    // Unlinked, and another person's BankID linked, while TIC still worked.
    identities.splice(0, 1, { ...linkedIdentity(), personal_number_hash: hashPersonalNumber('198001011234') })
    tic.resolve(ENRICHED)
    await afterTheAnswer()

    expect(db.stored()).toEqual([])
  })
})

describe('linking a BankID the account already has', () => {
  it('spends the identification and binds nothing', async () => {
    const db = database({ bankid_identities: [linkedIdentity()] })
    expect((await ask('/bankid/link', 'link')).status).toBe(200)

    expect(db.claimed()).toEqual([{ session_id: 'test-session' }])
    expect(db.bound()).toEqual([])
  })

  it('reads no roles off an identification that is already spent', async () => {
    const db = database({ bankid_identities: [linkedIdentity()] }, { spent: true })
    const { status, body } = await parseJsonResponse(await ask('/bankid/link', 'link'))

    expect(status).toBe(200)
    expect(body).toEqual({ data: { linked: true, alreadyLinked: true } })
    expect(requestEnrichment).not.toHaveBeenCalled()
    expect(db.stored()).toEqual([])
  })

  it('is refused, and spends and reads nothing, when the BankID is another account\'s', async () => {
    const db = database({ bankid_identities: [{ ...linkedIdentity(), user_id: 'user-2' }] })
    const { status, body } = await parseJsonResponse<{ error?: string }>(await ask('/bankid/link', 'link'))

    expect(status).toBe(409)
    expect(body.error).toBe('already_linked')
    expect(requestEnrichment).not.toHaveBeenCalled()
    expect(db.claimed()).toEqual([])
    expect(db.stored()).toEqual([])
  })

  it('is refused, and spends and reads nothing, when another user opened the flow', async () => {
    const db = database({ bankid_identities: [linkedIdentity()] })
    const { status } = await parseJsonResponse(await ask('/bankid/link', 'link', undefined, 'user-2'))

    expect(status).toBe(400)
    expect(requestEnrichment).not.toHaveBeenCalled()
    expect(db.claimed()).toEqual([])
    expect(db.stored()).toEqual([])
  })
})

describe('linking a BankID to an account that has another', () => {
  it('is refused with a code of its own, and spends, binds and reads nothing', async () => {
    const db = database({ bankid_identities: [{ ...linkedIdentity(), personal_number_hash: hashPersonalNumber('198001011234') }] })
    const { status, body } = await parseJsonResponse<{ error?: string }>(await ask('/bankid/link', 'link'))

    expect(status).toBe(409)
    expect(body.error).toBe('other_bankid_linked')
    expect(requestEnrichment).not.toHaveBeenCalled()
    expect(db.claimed()).toEqual([])
    expect(db.bound()).toEqual([])
    expect(db.stored()).toEqual([])
  })
})

describe('linking BankID to an account whose signup link was never confirmed', () => {
  const pendingUser = { id: 'user-1', email: 'anna@example.com', app_metadata: { bankid_pending: true, has_password: false } }
  const signedIn = () =>
    vi.mocked(requireAuth).mockResolvedValue({ user: pendingUser, supabase: {}, error: null } as unknown as Awaited<ReturnType<typeof requireAuth>>)

  it.each([
    ['the same BankID', ANNA.personalNumber],
    ['another BankID', '198001011234'],
  ])('replaces the pending link, %s', async (_case, pendingNumber) => {
    signedIn()
    const db = database({
      bankid_identities: [{ ...linkedIdentity(), personal_number_hash: hashPersonalNumber(pendingNumber), email_verified_at: null }],
    })
    db.admin.getUserById.mockResolvedValue({ data: { user: pendingUser } })

    const { status, body } = await parseJsonResponse(await ask('/bankid/link', 'link'))

    expect(status).toBe(200)
    expect(body).toEqual({ data: { linked: true } })
    expect(db.bound().at(-1)).toMatchObject({
      user_id: 'user-1',
      personal_number_hash: hashPersonalNumber(ANNA.personalNumber),
      email_verified_at: expect.any(String),
    })
    expect(db.admin.updateUserById).toHaveBeenCalledWith('user-1', { app_metadata: { has_password: false, bankid_pending: null } })
  })

  it('links nothing when the pending link cannot be removed', async () => {
    signedIn()
    const db = database({ bankid_identities: [{ ...linkedIdentity(), email_verified_at: null }] }, { deleteFails: true })
    db.admin.getUserById.mockResolvedValue({ data: { user: pendingUser } })

    expect((await ask('/bankid/link', 'link')).status).toBe(500)
    expect(db.claimed()).toEqual([])
    expect(db.admin.updateUserById).not.toHaveBeenCalled()
  })

  it('links nothing when the account cannot be read', async () => {
    signedIn()
    const db = database({ bankid_identities: [{ ...linkedIdentity(), email_verified_at: null }] })
    db.admin.getUserById.mockResolvedValue({ data: { user: null } } as never)

    expect((await ask('/bankid/link', 'link')).status).toBe(500)
    expect(db.claimed()).toEqual([])
    expect(db.bound()).toEqual([])
  })
})
