/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(),
}))

// The route logs through '@/lib/logger' (accounted#115): its warn/error lines
// are observed through these recorders.
const { warnRecorder, errorRecorder } = vi.hoisted(() => ({
  warnRecorder: vi.fn(),
  errorRecorder: vi.fn(),
}))
vi.mock('@/lib/logger', () => {
  const logger = {
    info: vi.fn(),
    warn: warnRecorder,
    error: errorRecorder,
    child: (): unknown => logger,
  }
  return { createLogger: () => logger }
})

vi.mock('@/lib/init', () => ({
  ensureInitialized: vi.fn(),
}))

vi.mock('@/lib/auth/cron', () => ({
  verifyCronSecret: vi.fn().mockReturnValue(null),
}))

vi.mock('@/extensions/general/skatteverket/lib/api-client', () => {
  class SkatteverketAuthError extends Error {
    constructor(
      message: string,
      public readonly code: string,
    ) {
      super(message)
      this.name = 'SkatteverketAuthError'
    }
  }
  return {
    SkatteverketAuthError,
    skvRequest: vi.fn(),
    skvRequestWithAuth: vi.fn(),
    getSkatteverketEnvironment: vi.fn(() => 'test'),
  }
})

vi.mock('@/extensions/general/skatteverket/lib/connection-store', () => ({
  getConnection: vi.fn().mockResolvedValue(null),
}))

vi.mock('@/extensions/general/skatteverket/lib/grant-probe', () => ({
  recordGrantRefusal: vi.fn().mockResolvedValue('withdrawn'),
}))

vi.mock('@/extensions/general/skatteverket/lib/token-store', () => ({
  RECONSENT_ERROR_CODES: [
    'SESSION_EXPIRED',
    'REFRESH_EXHAUSTED',
    'MISSING_SCOPE',
    'TOKEN_CORRUPTED',
  ] as const,
  markNeedsReconsent: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/extensions/general/skatteverket/lib/kvittens-notification', () => ({
  sendKvittensNotification: vi.fn().mockResolvedValue({ sent: true }),
}))

vi.mock('@/lib/vat/filing-record-store', () => ({
  recordVatFilingConfirmed: vi.fn().mockResolvedValue({ created: false, changed: true }),
}))

vi.mock('@/lib/deadlines/complete-tax-deadline', () => ({
  completeTaxDeadline: vi.fn().mockResolvedValue({ completed: 1 }),
}))

vi.mock('@/lib/entitlements/has-capability', () => ({
  hasCapability: vi.fn().mockResolvedValue(true),
}))

// The company's own redovisare: the cron reads it, never the stored state's.
vi.mock('@/lib/company/org-number', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/org-number')>()),
  companyRedovisare: vi.fn().mockResolvedValue('165560000000'),
}))

import { GET, maxDuration } from '../route'
import { createClient } from '@supabase/supabase-js'
import { verifyCronSecret } from '@/lib/auth/cron'
import { skvRequestWithAuth, SkatteverketAuthError } from '@/extensions/general/skatteverket/lib/api-client'
import { sendKvittensNotification } from '@/extensions/general/skatteverket/lib/kvittens-notification'
import { completeTaxDeadline } from '@/lib/deadlines/complete-tax-deadline'
import { recordVatFilingConfirmed } from '@/lib/vat/filing-record-store'
import { markNeedsReconsent } from '@/extensions/general/skatteverket/lib/token-store'
import { recordGrantRefusal } from '@/extensions/general/skatteverket/lib/grant-probe'
import { companyMembersChain } from '@/tests/helpers'
import { RAML_INLAMNAT_GET, inlamnadUppgift } from '@/tests/fixtures/skatteverket-momsdeklaration'

const mockCreateClient = vi.mocked(createClient)
const mockVerifyCronSecret = vi.mocked(verifyCronSecret)
const mockSkvRequest = vi.mocked(skvRequestWithAuth)
const mockSendKvittensNotification = vi.mocked(sendKvittensNotification)
const mockCompleteTaxDeadline = vi.mocked(completeTaxDeadline)
const mockRecordVatFilingConfirmed = vi.mocked(recordVatFilingConfirmed)
const mockMarkNeedsReconsent = vi.mocked(markNeedsReconsent)
const mockRecordGrantRefusal = vi.mocked(recordGrantRefusal)

function makeRequest() {
  return new Request('http://localhost/api/extensions/skatteverket/vat/kvittenser/cron', {
    headers: { authorization: 'Bearer test-secret' },
  })
}

// As the lock step stores it (lib/vat-lock-state.ts): nothing was on file
// for the period when it was locked, an hour and a half before the run.
const LOCKED_STATE = {
  status: 'draft_locked',
  redovisare: '165560000000',
  redovisningsperiod: '202606',
  periodType: 'monthly',
  year: 2026,
  period: 6,
  signeringsLank: 'https://skv.test/sign/abc',
  lockedAt: '2026-07-01T07:00:00.000Z',
  kvittenserAtLock: [],
  updatedAt: '2026-07-01T07:00:01.000Z',
}

/** One filing of the period in Skatteverket's /inlamnat shape (RAML 200_inlamnatGET). */
const filing = (kvittensnummer: string, inlamnadTidpunkt = '2026-07-01T08:00:00Z') =>
  inlamnadUppgift(kvittensnummer, inlamnadTidpunkt, '202606')

/** A 200 from /inlamnat: the list of every filing of the period. */
const onFile = (...filings: unknown[]) => ({ ok: true, status: 200, json: async () => filings }) as any

/** The chain the route flipped the state through, if any. */
const updateChain = (client: any) =>
  client.from.mock.results.map((r: any) => r.value).find((chain: any) => chain.update?.mock.calls.length > 0)

function makeSupabaseStub(
  tables: Record<string, { data: unknown; error?: unknown; updateError?: unknown; updated?: unknown[] }>,
) {
  return {
    from: vi.fn((table: string) => {
      // Every token owner is still a member, unless a test says otherwise.
      if (table === 'company_members' && !tables.company_members) {
        const owners = ((tables.skatteverket_tokens?.data ?? []) as Array<{ user_id: string }>).map((row) => row.user_id)
        return companyMembersChain(owners)
      }
      const result = tables[table] ?? { data: null, error: null }
      const resolved = { data: result.data, error: result.error ?? null }
      const chain: any = {}
      let isUpdate = false
      for (const method of ['select', 'eq', 'is', 'in', 'like', 'order', 'limit', 'range', 'delete', 'insert']) {
        chain[method] = vi.fn(() => chain)
      }
      chain.update = vi.fn(() => {
        isUpdate = true
        return chain
      })
      chain.maybeSingle = vi.fn().mockResolvedValue(resolved)
      chain.single = vi.fn().mockResolvedValue(resolved)
      // An update answers the rows it changed (`updated`, one row unless a
      // test says the compare-and-set missed) or `updateError`.
      chain.then = (resolve: (v: unknown) => void) =>
        resolve(
          !isUpdate
            ? resolved
            : result.updateError
              ? { data: null, error: result.updateError }
              : { data: result.updated ?? [{ id: 'row-1' }], error: null },
        )
      return chain
    }),
  } as any
}

function stubHappyTables(state: Record<string, unknown> = LOCKED_STATE) {
  return makeSupabaseStub({
    extension_data: {
      data: [{ company_id: 'comp-1', key: 'submission_202606', value: JSON.stringify(state) }],
    },
    skatteverket_tokens: { data: [{ user_id: 'user-1', status: 'active' }] },
  })
}

describe('VAT kvittenser cron', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>
  let logSpy: ReturnType<typeof vi.spyOn>
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SKATTEVERKET_ENABLED = 'true'
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.supabase.co'
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-key'
    mockVerifyCronSecret.mockReturnValue(null)
    mockMarkNeedsReconsent.mockResolvedValue(undefined)
    mockRecordGrantRefusal.mockResolvedValue('withdrawn')
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // A run on the schedule that does not open a six-hour window, so the
    // standing-failure report is a warning unless a test says otherwise
    // (cron-error-slot.ts decides on the run's start time alone).
    vi.useFakeTimers({ now: new Date('2026-07-01T08:30:00Z'), toFake: ['Date'] })
  })

  afterEach(() => {
    vi.useRealTimers()
    errorSpy.mockRestore()
    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('returns 401 when cron auth fails', async () => {
    mockVerifyCronSecret.mockReturnValueOnce(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }) as any,
    )
    const res = await GET(makeRequest())
    expect(res.status).toBe(401)
    expect(mockCreateClient).not.toHaveBeenCalled()
  })

  it('no-ops when the extension flag is off', async () => {
    process.env.SKATTEVERKET_ENABLED = 'false'
    const res = await GET(makeRequest())
    const body = await res.json()
    expect(body.processed).toBe(0)
    expect(mockCreateClient).not.toHaveBeenCalled()
  })

  it('finds a locked draft behind more than 200 signed and saved states', async () => {
    // Signed and saved states are kept for good and sort first by updated_at:
    // a window over the oldest 200 rows never reached the locked one.
    const settled = Array.from({ length: 250 }, (_, i) => ({
      company_id: `comp-${i}`,
      key: 'submission_202605',
      value: JSON.stringify({ ...LOCKED_STATE, status: i % 2 ? 'signed' : 'draft_saved' }),
    }))
    mockCreateClient.mockReturnValueOnce(makeSupabaseStub({
      extension_data: {
        data: [...settled, { company_id: 'comp-late', key: 'submission_202609', value: JSON.stringify({ ...LOCKED_STATE, redovisningsperiod: '202609', period: 9 }) }],
      },
      skatteverket_tokens: { data: [{ user_id: 'user-1', status: 'active' }] },
    }))
    mockSkvRequest.mockResolvedValueOnce(onFile(inlamnadUppgift('KV-9', '2026-10-12T10:00:00Z', '202609')))

    const body = await (await GET(makeRequest())).json()

    expect(mockSkvRequest).toHaveBeenCalledTimes(1)
    expect(body.results).toEqual([expect.objectContaining({ companyId: 'comp-late', period: '202609', status: 'signed' })])
  })

  it('marks the filing signed, records it on the moms deadline, and notifies', async () => {
    const client = stubHappyTables()
    mockCreateClient.mockReturnValueOnce(client)
    mockSkvRequest.mockResolvedValueOnce(onFile(filing('KV-123')))

    const res = await GET(makeRequest())
    const body = await res.json()

    expect(body.signed).toBe(1)
    expect(body.errors).toBe(0)
    expect(body.results[0]).toMatchObject({ companyId: 'comp-1', period: '202606', status: 'signed' })
    // One audited read; nobody asked, so the row names the token owner whose
    // personal token made the call (a system-credential call would name no one).
    expect(mockSkvRequest).toHaveBeenCalledTimes(1)
    expect(mockSkvRequest.mock.calls[0][3]).toEqual({
      endpoint: 'inlamnat',
      companyId: 'comp-1',
      userId: 'user-1',
      agRegistreradId: '165560000000',
      redovisningsperiod: '202606',
      okStatuses: [404],
    })

    // The state keeps Skatteverket's kvittensnummer and filing time.
    expect(JSON.parse(updateChain(client).update.mock.calls[0][0].value)).toMatchObject({
      status: 'signed',
      kvittensnummer: 'KV-123',
      filedAt: '2026-07-01T08:00:00.000Z',
    })
    expect(mockRecordVatFilingConfirmed).toHaveBeenCalledWith(
      expect.anything(),
      'comp-1',
      { periodType: 'monthly', year: 2026, period: 6 },
      { reference: 'KV-123', filedAt: '2026-07-01T08:00:00.000Z' },
    )
    expect(mockCompleteTaxDeadline).not.toHaveBeenCalled()
    // The mail names the period and the real kvittensnummer (it gave the
    // period in its place), once per filing.
    expect(mockSendKvittensNotification).toHaveBeenCalledWith(expect.anything(), {
      companyId: 'comp-1',
      userId: 'user-1',
      kind: 'vat',
      period: 'juni 2026',
      redovisningsperiod: '202606',
      kvittensnummer: 'KV-123',
      filedAt: '2026-07-01T08:00:00.000Z',
      referenceId: 'vat_comp-1_202606_KV-123',
    })
    expect(errorRecorder).not.toHaveBeenCalled()
  })

  it("reads Skatteverket's own example answer: its kvittensnummer, and its time without a zone as Swedish time", async () => {
    // RAML 200_inlamnatGET: "2025-05-08T11:06:25.721357", filed after a lock
    // taken the day before; the run comes that afternoon.
    vi.setSystemTime(new Date('2025-05-08T12:30:00Z'))
    const client = stubHappyTables({ ...LOCKED_STATE, lockedAt: '2025-05-07T10:00:00.000Z', kvittenserAtLock: undefined })
    mockCreateClient.mockReturnValueOnce(client)
    mockSkvRequest.mockResolvedValueOnce(onFile(...RAML_INLAMNAT_GET))

    const body = await (await GET(makeRequest())).json()

    expect(body.signed).toBe(1)
    expect(JSON.parse(updateChain(client).update.mock.calls[0][0].value)).toMatchObject({
      kvittensnummer: 'cedbf89f-a5ef-4cee-821f-a4cffcf6cc6c',
      filedAt: '2025-05-08T09:06:25.721Z',
    })
  })

  // MOMS-01: /inlamnat lists every filing of the period, so a correction
  // locked over a filed period met the earlier filing on the first run and
  // was recorded, mailed and shown as filed before anyone signed it.
  describe('a correction locked over a period already filed', () => {
    const ORIGINAL = filing('KV-original', '2026-05-12T09:15:00Z')
    const CORRECTION = { ...LOCKED_STATE, kvittenserAtLock: ['KV-original'] }

    it('stays waiting for its signature while Skatteverket has only the earlier filing', async () => {
      const client = stubHappyTables(CORRECTION)
      mockCreateClient.mockReturnValueOnce(client)
      mockSkvRequest.mockResolvedValueOnce(onFile(ORIGINAL))

      const body = await (await GET(makeRequest())).json()

      expect(body.results).toEqual([{ companyId: 'comp-1', period: '202606', status: 'still_pending' }])
      expect(body.signed).toBe(0)
      expect(updateChain(client)).toBeUndefined()
      expect(mockRecordVatFilingConfirmed).not.toHaveBeenCalled()
      expect(mockSendKvittensNotification).not.toHaveBeenCalled()
    })

    it('is signed by the filing made after the lock, and that is the kvittens stored and mailed', async () => {
      const client = stubHappyTables(CORRECTION)
      mockCreateClient.mockReturnValueOnce(client)
      mockSkvRequest.mockResolvedValueOnce(onFile(ORIGINAL, filing('KV-rattelse', '2026-07-01T08:10:00Z')))

      const body = await (await GET(makeRequest())).json()

      expect(body.results).toEqual([{ companyId: 'comp-1', period: '202606', status: 'signed' }])
      expect(JSON.parse(updateChain(client).update.mock.calls[0][0].value)).toMatchObject({
        status: 'signed',
        kvittensnummer: 'KV-rattelse',
        filedAt: '2026-07-01T08:10:00.000Z',
      })
      expect(mockSendKvittensNotification).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ kvittensnummer: 'KV-rattelse', referenceId: 'vat_comp-1_202606_KV-rattelse' }),
      )
    })

    it('a lock stored before the filings on file were kept is settled by the lock time', async () => {
      const { kvittenserAtLock: _k, lockedAt: _l, ...olderLock } = CORRECTION
      mockCreateClient.mockReturnValueOnce(stubHappyTables({ ...olderLock, updatedAt: '2026-06-20T10:00:00.000Z' }))
      mockSkvRequest.mockResolvedValueOnce(onFile(ORIGINAL))
      expect((await (await GET(makeRequest())).json()).results[0].status).toBe('still_pending')

      mockCreateClient.mockReturnValueOnce(stubHappyTables({ ...olderLock, updatedAt: '2026-06-20T10:00:00.000Z' }))
      mockSkvRequest.mockResolvedValueOnce(onFile(ORIGINAL, filing('KV-rattelse', '2026-06-21T07:00:00Z')))
      expect((await (await GET(makeRequest())).json()).results[0].status).toBe('signed')
      expect(mockSendKvittensNotification).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ kvittensnummer: 'KV-rattelse' }),
      )
    })
  })

  it('still reads the single object this app once took the answer to be', async () => {
    const { lockedAt: _l, kvittenserAtLock: _k, updatedAt: _u, ...stateWithoutLock } = LOCKED_STATE
    mockCreateClient.mockReturnValueOnce(stubHappyTables(stateWithoutLock))
    mockSkvRequest.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ kvittensnummer: 'KV-old', tidpunkt: '2026-07-01T08:00:00Z' }),
    } as any)

    const body = await (await GET(makeRequest())).json()

    expect(body.signed).toBe(1)
    expect(mockSendKvittensNotification).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kvittensnummer: 'KV-old', filedAt: '2026-07-01T08:00:00.000Z' }),
    )
  })

  it('quarterly picker params record the quarter', async () => {
    mockCreateClient.mockReturnValueOnce(
      stubHappyTables({ ...LOCKED_STATE, periodType: 'quarterly', period: 2 }),
    )
    mockSkvRequest.mockResolvedValueOnce(onFile(filing('KV-456')))

    await GET(makeRequest())

    expect(mockRecordVatFilingConfirmed).toHaveBeenCalledWith(
      expect.anything(),
      'comp-1',
      { periodType: 'quarterly', year: 2026, period: 2 },
      expect.anything(),
    )
    expect(mockSendKvittensNotification).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ period: 'kvartal 2 2026', redovisningsperiod: '202606' }),
    )
  })

  it('a failing filing record is logged and does not stop the notification', async () => {
    mockCreateClient.mockReturnValueOnce(stubHappyTables())
    mockSkvRequest.mockResolvedValueOnce(onFile(filing('KV-777')))
    mockRecordVatFilingConfirmed.mockRejectedValueOnce(new Error('insert failed'))

    const res = await GET(makeRequest())
    const body = await res.json()

    expect(body.signed).toBe(1)
    expect(mockSendKvittensNotification).toHaveBeenCalled()
    expect(errorRecorder).toHaveBeenCalledWith(
      'Failed to record filing on the moms deadline',
      expect.objectContaining({ companyId: 'comp-1', message: 'insert failed' }),
    )
    errorRecorder.mockClear()
  })

  it('yearly picker params record the filing through the same store as the other cadences', async () => {
    mockCreateClient.mockReturnValueOnce(
      stubHappyTables({ ...LOCKED_STATE, periodType: 'yearly', period: 12 }),
    )
    mockSkvRequest.mockResolvedValueOnce(onFile(filing('KV-999')))

    await GET(makeRequest())

    // The store places the räkenskapsår from the company's settings; the
    // cron only names the period (year = the year it ends, period 1).
    expect(mockRecordVatFilingConfirmed).toHaveBeenCalledWith(
      expect.anything(),
      'comp-1',
      { periodType: 'yearly', year: 2026, period: 1 },
      expect.anything(),
    )
    expect(mockCompleteTaxDeadline).not.toHaveBeenCalled()
  })

  it('legacy state without picker params still flips status but skips the deadline', async () => {
    const { periodType: _pt, year: _y, period: _p, ...legacyState } = LOCKED_STATE
    mockCreateClient.mockReturnValueOnce(stubHappyTables(legacyState))
    mockSkvRequest.mockResolvedValueOnce(onFile(filing('KV-789')))

    const res = await GET(makeRequest())
    const body = await res.json()

    expect(body.signed).toBe(1)
    expect(mockCompleteTaxDeadline).not.toHaveBeenCalled()
    expect(mockRecordVatFilingConfirmed).not.toHaveBeenCalled()
    // Named by its redovisningsperiod alone.
    expect(mockSendKvittensNotification).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ period: '202606', redovisningsperiod: '202606', kvittensnummer: 'KV-789' }),
    )
  })

  it('records still_pending on 404 without touching state', async () => {
    mockCreateClient.mockReturnValueOnce(stubHappyTables())
    mockSkvRequest.mockResolvedValueOnce({ ok: false, status: 404 } as any)

    const res = await GET(makeRequest())
    const body = await res.json()

    expect(body.stillPending).toBe(1)
    expect(body.signed).toBe(0)
    expect(mockCompleteTaxDeadline).not.toHaveBeenCalled()
    expect(mockRecordVatFilingConfirmed).not.toHaveBeenCalled()
    expect(mockSendKvittensNotification).not.toHaveBeenCalled()
  })

  it("a locked draft naming another company's number is never asked about", async () => {
    mockCreateClient.mockReturnValueOnce(stubHappyTables({ ...LOCKED_STATE, redovisare: '165599999999' }))

    const res = await GET(makeRequest())
    const body = await res.json()

    expect(mockSkvRequest).not.toHaveBeenCalled()
    expect(body.signed).toBe(0)
    expect(mockRecordVatFilingConfirmed).not.toHaveBeenCalled()
  })

  it("the read names the company's own number in its 12-digit form", async () => {
    mockCreateClient.mockReturnValueOnce(stubHappyTables({ ...LOCKED_STATE, redovisare: '556000-0000' }))
    mockSkvRequest.mockResolvedValueOnce({ ok: false, status: 404 } as any)

    await GET(makeRequest())

    expect(mockSkvRequest).toHaveBeenCalledWith(
      expect.anything(),
      'GET',
      `/inlamnat/165560000000/${LOCKED_STATE.redovisningsperiod}`,
      expect.objectContaining({ agRegistreradId: '165560000000' })
    )
  })

  it('skips rows that are not draft_locked', async () => {
    mockCreateClient.mockReturnValueOnce(stubHappyTables({ ...LOCKED_STATE, status: 'draft_saved' }))

    const res = await GET(makeRequest())
    const body = await res.json()

    expect(body.processed).toBe(0)
    expect(mockSkvRequest).not.toHaveBeenCalled()
  })

  it('flags reconsent codes as expired_token and marks the connection', async () => {
    mockCreateClient.mockReturnValueOnce(stubHappyTables())
    // The verdict names the token it is about: whose, and which stored row.
    const expired = new SkatteverketAuthError('Sessionen har gått ut.', 'SESSION_EXPIRED')
    expired.tokenRow = { userId: 'user-7', version: { rowId: 'row-7', refreshCount: 3 } }
    mockSkvRequest.mockRejectedValueOnce(expired)

    const res = await GET(makeRequest())
    const body = await res.json()

    expect(body.expired).toBe(1)
    expect(body.results[0]).toMatchObject({ status: 'expired_token', error: 'SESSION_EXPIRED' })
    // That user's row, not one picked again, and only while it is that token.
    expect(mockMarkNeedsReconsent).toHaveBeenCalledWith(expect.anything(), 'user-7', 'comp-1', 'SESSION_EXPIRED', {
      rowId: 'row-7',
      refreshCount: 3,
    })

    // A verdict that names no token flags nothing: there is no row it is about.
    mockMarkNeedsReconsent.mockClear()
    mockCreateClient.mockReturnValueOnce(stubHappyTables())
    mockSkvRequest.mockRejectedValueOnce(new SkatteverketAuthError('Saknar behörighet.', 'MISSING_SCOPE'))
    await GET(makeRequest())
    expect(mockMarkNeedsReconsent).not.toHaveBeenCalled()
  })

  it('starts at a random point in id order and wraps round, so a draft behind one still waiting is reached', async () => {
    // Oldest updated_at first, stopped by the budget, and a still-pending row
    // is never written: the same head was asked about on every run.
    const draft = (id: string, companyId: string) => ({ id, company_id: companyId, key: 'submission_202606', value: JSON.stringify(LOCKED_STATE) })
    mockCreateClient.mockReturnValueOnce(
      makeSupabaseStub({
        extension_data: {
          data: [
            draft('11111111-0000-4000-8000-000000000000', 'comp-a'),
            draft('55555555-0000-4000-8000-000000000000', 'comp-b'),
            draft('99999999-0000-4000-8000-000000000000', 'comp-c'),
          ],
        },
        skatteverket_tokens: { data: [{ user_id: 'user-1', status: 'active' }] },
      }),
    )
    mockSkvRequest.mockResolvedValue({ ok: false, status: 404 } as any)
    const pivot = vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('44444444-0000-4000-8000-000000000000')

    const body = await (await GET(makeRequest())).json()

    expect(body.results.map((r: { companyId: string }) => r.companyId)).toEqual(['comp-b', 'comp-c', 'comp-a'])
    pivot.mockRestore()
    mockSkvRequest.mockReset()
  })

  it('records error for generic failures without aborting the run', async () => {
    mockCreateClient.mockReturnValueOnce(stubHappyTables())
    mockSkvRequest.mockRejectedValueOnce(new Error('fetch failed'))

    const res = await GET(makeRequest())
    const body = await res.json()

    expect(body.errors).toBe(1)
    expect(body.results[0]).toMatchObject({
      status: 'error',
      error: 'Något gick fel. Försök igen, och kontakta supporten om det fortsätter.',
    })
    // Into the run's report by name, never by message; 08:30 opens no
    // six-hour window, so it is a warning (it was an error every run).
    expect(errorRecorder).not.toHaveBeenCalled()
    expect(warnRecorder).toHaveBeenCalledWith('vat kvittens: filings could not be checked at Skatteverket (kinds: Error)', {
      skatteverketErrors: {},
      grantRefused: 0,
      authErrors: {},
      thrown: { Error: 1 },
      companyIds: ['comp-1'],
    })
  })

  it('a failing signed-state update yields an error row and skips deadline + notification', async () => {
    mockCreateClient.mockReturnValueOnce(
      makeSupabaseStub({
        extension_data: {
          data: [{ company_id: 'comp-1', key: 'submission_202606', value: JSON.stringify(LOCKED_STATE) }],
          updateError: { message: 'connection reset', code: '08006' },
        },
        skatteverket_tokens: { data: [{ user_id: 'user-1', status: 'active' }] },
      }),
    )
    mockSkvRequest.mockResolvedValueOnce(onFile(filing('KV-123')))

    const res = await GET(makeRequest())
    const body = await res.json()

    expect(body.signed).toBe(0)
    expect(body.errors).toBe(1)
    expect(body.results[0]).toMatchObject({
      companyId: 'comp-1',
      period: '202606',
      status: 'error',
      error: 'Failed to persist signed state: connection reset',
    })
    expect(mockCompleteTaxDeadline).not.toHaveBeenCalled()
    expect(mockRecordVatFilingConfirmed).not.toHaveBeenCalled()
    expect(mockSendKvittensNotification).not.toHaveBeenCalled()
    expect(errorRecorder).toHaveBeenCalledTimes(1)
  })

  it("never checks a filing on the connection of someone who left the company, nor mails them", async () => {
    mockCreateClient.mockReturnValueOnce(
      makeSupabaseStub({
        extension_data: { data: [{ company_id: 'comp-1', key: 'submission_202606', value: JSON.stringify(LOCKED_STATE) }] },
        skatteverket_tokens: { data: [{ user_id: 'user-left', status: 'active' }] },
        company_members: { data: [] },
      }),
    )

    const body = await (await GET(makeRequest())).json()

    expect(body.results).toEqual([{ companyId: 'comp-1', period: '202606', status: 'no_token' }])
    expect(mockSkvRequest).not.toHaveBeenCalled()
    expect(mockSendKvittensNotification).not.toHaveBeenCalled()
  })

  it('flips the state only if the row is still the one it read, and leaves a state changed meanwhile alone', async () => {
    const READ_AT = '2026-07-01T09:00:00.123456+00:00'
    const SIGNED = onFile(filing('KV-123'))
    const stub = (updated?: unknown[]) =>
      makeSupabaseStub({
        extension_data: {
          data: [{ company_id: 'comp-1', key: 'submission_202606', value: JSON.stringify(LOCKED_STATE), updated_at: READ_AT }],
          ...(updated ? { updated } : {}),
        },
        skatteverket_tokens: { data: [{ user_id: 'user-1', status: 'active' }] },
      })
    // Unchanged since the read: the write goes through, guarded on updated_at.
    const untouched = stub()
    mockCreateClient.mockReturnValueOnce(untouched)
    mockSkvRequest.mockResolvedValueOnce(SIGNED)
    const first = await (await GET(makeRequest())).json()
    expect(first.results[0]).toMatchObject({ status: 'signed' })
    expect(updateChain(untouched).eq.mock.calls).toContainEqual(['updated_at', READ_AT])

    // The user locked a new draft (or the panel stored the kvittens) after
    // the read: the write matches no row, and nothing is completed or mailed
    // from the old snapshot.
    vi.clearAllMocks()
    mockVerifyCronSecret.mockReturnValue(null)
    mockCreateClient.mockReturnValueOnce(stub([]))
    mockSkvRequest.mockResolvedValueOnce(SIGNED)
    const second = await (await GET(makeRequest())).json()
    expect(second.results[0]).toMatchObject({ companyId: 'comp-1', status: 'state_changed' })
    expect(second.signed).toBe(0)
    expect(mockRecordVatFilingConfirmed).not.toHaveBeenCalled()
    expect(mockSendKvittensNotification).not.toHaveBeenCalled()
    expect(errorRecorder).not.toHaveBeenCalled()
  })

  it('reports the reads Skatteverket failed or refused once per run with counts, not in the response body alone', async () => {
    const row = (companyId: string) => ({ company_id: companyId, key: 'submission_202606', value: JSON.stringify(LOCKED_STATE) })
    mockCreateClient.mockReturnValueOnce(
      makeSupabaseStub({
        extension_data: { data: ['comp-1', 'comp-2', 'comp-3', 'comp-4'].map(row) },
        skatteverket_tokens: { data: [{ user_id: 'user-1', status: 'active' }] },
      }),
    )
    mockSkvRequest
      .mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'upstream' } as any)
      .mockRejectedValueOnce(new SkatteverketAuthError('Ombud saknas.', 'OMBUD_GRANT_MISSING'))
      .mockRejectedValueOnce(new SkatteverketAuthError('Nekad.', 'ACCESS_DENIED'))
      // The user revoked the token at Skatteverket: a state, not a failure.
      .mockRejectedValueOnce(new SkatteverketAuthError('Återkallad.', 'TOKEN_REVOKED'))

    const body = await (await GET(makeRequest())).json()

    expect(body.results.map((r: { status: string }) => r.status)).toEqual(['error', 'error', 'expired_token', 'expired_token'])
    // The kinds in the message, sorted: error tracking groups by it.
    const report = ['vat kvittens: filings could not be checked at Skatteverket (kinds: ACCESS_DENIED, OMBUD_GRANT_MISSING, http_500)', {
      skatteverketErrors: { '500': 1 },
      grantRefused: 1,
      authErrors: { ACCESS_DENIED: 1 },
      thrown: {},
      companyIds: ['comp-1', 'comp-2', 'comp-3'],
    }]
    // 08:30 opens no six-hour window: a warning, which reaches nobody.
    expect(errorRecorder).not.toHaveBeenCalled()
    expect(warnRecorder).toHaveBeenCalledWith(...report)
  })

  it('raises the same failures at error level in the run that opens a six-hour window, not in every run', async () => {
    // A declaration that keeps failing stays locked: at error level on every
    // run it was twelve identical reports a day.
    const row = (companyId: string) => ({ company_id: companyId, key: 'submission_202606', value: JSON.stringify(LOCKED_STATE) })
    vi.setSystemTime(new Date('2026-07-01T06:30:00Z'))
    mockCreateClient.mockReturnValueOnce(
      makeSupabaseStub({
        extension_data: { data: [row('comp-1')] },
        skatteverket_tokens: { data: [{ user_id: 'user-1', status: 'active' }] },
      }),
    )
    mockSkvRequest.mockResolvedValueOnce({ ok: false, status: 400, text: async () => 'bad request' } as any)

    await GET(makeRequest())

    expect(errorRecorder).toHaveBeenCalledTimes(1)
    expect(errorRecorder).toHaveBeenCalledWith('vat kvittens: filings could not be checked at Skatteverket (kinds: http_400)', {
      skatteverketErrors: { '400': 1 },
      grantRefused: 0,
      authErrors: {},
      thrown: {},
      companyIds: ['comp-1'],
    })
  })

  function stubTwoCompanyTables() {
    return makeSupabaseStub({
      extension_data: {
        data: [
          { company_id: 'comp-1', key: 'submission_202606', value: JSON.stringify(LOCKED_STATE) },
          { company_id: 'comp-2', key: 'submission_202606', value: JSON.stringify(LOCKED_STATE) },
        ],
      },
      skatteverket_tokens: { data: [{ user_id: 'user-1', status: 'active' }] },
    })
  }

  it('a refused moms read asks the register about the grant instead of revoking it (#115)', async () => {
    mockCreateClient.mockReturnValueOnce(stubTwoCompanyTables())
    mockSkvRequest
      .mockRejectedValueOnce(new SkatteverketAuthError('Ombud saknas.', 'OMBUD_GRANT_MISSING'))
      .mockResolvedValueOnce(onFile(filing('KV-123')))

    const body = await (await GET(makeRequest())).json()

    expect(mockRecordGrantRefusal).toHaveBeenCalledTimes(1)
    expect(mockRecordGrantRefusal).toHaveBeenCalledWith('comp-1', 'moms_ombud')
    expect(body.results[0]).toMatchObject({ companyId: 'comp-1', status: 'error', error: 'OMBUD_GRANT_MISSING' })
  })

  it('a throwing recordGrantRefusal does not abort the remaining companies', async () => {
    mockCreateClient.mockReturnValueOnce(stubTwoCompanyTables())
    mockSkvRequest
      .mockRejectedValueOnce(new SkatteverketAuthError('Ombud saknas.', 'OMBUD_GRANT_MISSING'))
      .mockResolvedValueOnce(onFile(filing('KV-123')))
    mockRecordGrantRefusal.mockRejectedValueOnce(new Error('db outage'))

    const res = await GET(makeRequest())
    const body = await res.json()

    expect(body.processed).toBe(2)
    expect(body.results[0]).toMatchObject({
      companyId: 'comp-1',
      status: 'error',
      error: 'OMBUD_GRANT_MISSING',
    })
    expect(body.results[1]).toMatchObject({ companyId: 'comp-2', status: 'signed' })
    expect(mockRecordGrantRefusal).toHaveBeenCalledTimes(1)
    expect(warnRecorder).toHaveBeenCalledWith('Failed to record the grant refusal', expect.objectContaining({ companyId: 'comp-1' }))
  })

  // Skatteverket's maximum response time is 30 s (Tjänstebeskrivning
  // Momsdeklaration 1.6, 3.4), and a call waits 35 s for it
  // (MOMSDEKLARATION_TIMEOUT_MS, api-client.test.ts). A lock past the 30 days
  // makes two calls, /utkast and /inlamnat.
  it('starts no row after 60 s, so the slowest one (refresh 10 s, second look 1 s, two calls of 35 s, writes, mail) ends inside the 180 s limit', async () => {
    expect(maxDuration).toBe(180)
    // The first read takes `ms` of the run's clock.
    const slowRead = (ms: number) => async () => {
      vi.setSystemTime(Date.now() + ms)
      return { ok: false, status: 404 } as any
    }

    mockCreateClient.mockReturnValueOnce(stubTwoCompanyTables())
    mockSkvRequest.mockImplementationOnce(slowRead(59_999)).mockImplementationOnce(slowRead(0))
    expect((await (await GET(makeRequest())).json()).processed).toBe(2)

    mockCreateClient.mockReturnValueOnce(stubTwoCompanyTables())
    mockSkvRequest.mockImplementationOnce(slowRead(60_001))
    expect((await (await GET(makeRequest())).json()).processed).toBe(1)
    expect(mockSkvRequest).toHaveBeenCalledTimes(3)
  })

  // Tjänstebeskrivning 1.6, 2.2: a draft is "tas bort efter 30 dagar från den
  // tidpunkt då det lästes in om ingen under den tiden arbetat med
  // deklarationsutkastet eller skrivit under det".
  describe('a lock older than the 30 days Skatteverket keeps a draft', () => {
    // Locked 37 days before the run (2026-07-01T08:30Z), never signed.
    const OLD_LOCK = { ...LOCKED_STATE, lockedAt: '2026-05-25T07:00:00.000Z', updatedAt: '2026-05-25T07:00:01.000Z' }
    const gone = { ok: false, status: 404, text: async () => '{"kod":404,"meddelandeTillAnvandare":"Utkast saknas"}' } as any
    const nothingFiled = { ok: false, status: 404 } as any

    it("is retired once Skatteverket answers GET /utkast with 404 and nothing is filed: no link, no more polling, no mail", async () => {
      const client = stubHappyTables(OLD_LOCK)
      mockCreateClient.mockReturnValueOnce(client)
      mockSkvRequest.mockResolvedValueOnce(gone).mockResolvedValueOnce(nothingFiled)

      const body = await (await GET(makeRequest())).json()

      expect(body).toMatchObject({ processed: 1, signed: 0, stillPending: 0, draftsDeleted: 1 })
      expect(body.results[0]).toMatchObject({ companyId: 'comp-1', period: '202606', status: 'draft_deleted' })
      expect(mockSkvRequest).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        'GET',
        '/utkast/165560000000/202606',
        expect.objectContaining({ endpoint: 'declaration/draft/read', okStatuses: [404] }),
      )
      expect(mockSkvRequest).toHaveBeenNthCalledWith(2, expect.anything(), 'GET', '/inlamnat/165560000000/202606', expect.anything())
      const written = JSON.parse(updateChain(client).update.mock.calls[0][0].value)
      expect(written).toMatchObject({
        status: 'draft_expired',
        redovisningsperiod: '202606',
        lockedAt: '2026-05-25T07:00:00.000Z',
        expiredAt: '2026-07-01T08:30:00.000Z',
      })
      expect(written).not.toHaveProperty('signeringsLank')
      // Written over the row as the run read it, like the signed flip.
      expect(updateChain(client).is).toHaveBeenCalledWith('updated_at', null)
      expect(mockRecordVatFilingConfirmed).not.toHaveBeenCalled()
      expect(mockSendKvittensNotification).not.toHaveBeenCalled()
    })

    it('stays waiting while Skatteverket still has the draft (someone worked on it)', async () => {
      const client = stubHappyTables(OLD_LOCK)
      mockCreateClient.mockReturnValueOnce(client)
      mockSkvRequest
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ last: true }) } as any)
        .mockResolvedValueOnce(nothingFiled)

      const body = await (await GET(makeRequest())).json()

      expect(body.results[0]).toMatchObject({ status: 'still_pending' })
      expect(updateChain(client)).toBeUndefined()
    })

    // "I samband med att ett deklarationsutkast skrivs under digitalt tas det
    // bort från Eget utrymme" (2.2): a signed draft answers 404 too.
    it('is signed, not retired, when the 404 is a signature: the filing after the lock is on file', async () => {
      mockCreateClient.mockReturnValueOnce(stubHappyTables(OLD_LOCK))
      mockSkvRequest.mockResolvedValueOnce(gone).mockResolvedValueOnce(onFile(filing('KV-OLD', '2026-06-20T10:00:00Z')))

      const body = await (await GET(makeRequest())).json()

      expect(body.results[0]).toMatchObject({ status: 'signed' })
      expect(body.draftsDeleted).toBe(0)
      expect(mockSendKvittensNotification).toHaveBeenCalledTimes(1)
    })

    it('a correction past the 30 days, with only the earlier filing on file, is asked about too', async () => {
      const correction = { ...OLD_LOCK, kvittenserAtLock: ['KV-FIRST'] }
      mockCreateClient.mockReturnValueOnce(stubHappyTables(correction))
      mockSkvRequest.mockResolvedValueOnce(gone).mockResolvedValueOnce(onFile(filing('KV-FIRST', '2026-05-10T10:00:00Z')))

      const body = await (await GET(makeRequest())).json()

      expect(body.results[0]).toMatchObject({ status: 'draft_deleted' })
    })

    it('a lock younger than 30 days is not asked about', async () => {
      mockCreateClient.mockReturnValueOnce(stubHappyTables())
      mockSkvRequest.mockResolvedValueOnce(nothingFiled)

      const body = await (await GET(makeRequest())).json()

      expect(body.results[0]).toMatchObject({ status: 'still_pending' })
      expect(mockSkvRequest).toHaveBeenCalledTimes(1)
    })

    it('a refused draft read is counted, and the lock is kept for the next run', async () => {
      const client = stubHappyTables(OLD_LOCK)
      mockCreateClient.mockReturnValueOnce(client)
      mockSkvRequest.mockResolvedValueOnce({ ok: false, status: 503, text: async () => '' } as any)

      const body = await (await GET(makeRequest())).json()

      expect(body.results[0]).toMatchObject({ status: 'error', error: 'utkast 503' })
      expect(mockSkvRequest).toHaveBeenCalledTimes(1)
      expect(updateChain(client)).toBeUndefined()
    })

    it('a row someone wrote since the run read it is left to them', async () => {
      const client = makeSupabaseStub({
        extension_data: {
          data: [{ company_id: 'comp-1', key: 'submission_202606', value: JSON.stringify(OLD_LOCK) }],
          updated: [],
        },
        skatteverket_tokens: { data: [{ user_id: 'user-1', status: 'active' }] },
      })
      mockCreateClient.mockReturnValueOnce(client)
      mockSkvRequest.mockResolvedValueOnce(gone).mockResolvedValueOnce(nothingFiled)

      const body = await (await GET(makeRequest())).json()

      expect(body.results[0]).toMatchObject({ status: 'state_changed' })
      expect(body.draftsDeleted).toBe(0)
    })
  })

  it('a throwing markNeedsReconsent does not abort the remaining companies', async () => {
    mockCreateClient.mockReturnValueOnce(stubTwoCompanyTables())
    const expired = new SkatteverketAuthError('Sessionen har gått ut.', 'SESSION_EXPIRED')
    expired.tokenRow = { userId: 'user-1' }
    mockSkvRequest
      .mockRejectedValueOnce(expired)
      .mockResolvedValueOnce(onFile(filing('KV-456')))
    mockMarkNeedsReconsent.mockRejectedValueOnce(new Error('network blip'))

    const res = await GET(makeRequest())
    const body = await res.json()

    expect(body.processed).toBe(2)
    expect(body.results[0]).toMatchObject({
      companyId: 'comp-1',
      status: 'expired_token',
      error: 'SESSION_EXPIRED',
    })
    expect(body.results[1]).toMatchObject({ companyId: 'comp-2', status: 'signed' })
    expect(warnRecorder).toHaveBeenCalledTimes(1)
  })
})
