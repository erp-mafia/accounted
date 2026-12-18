/**
 * The scheduled status check for INK2 and INK3 underlag in Skatteverket's
 * eget utrymme: which years it asks about, on whose connection, what it keeps,
 * and when it mails. Skatteverket is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const hasCapabilityMock = vi.fn()
vi.mock('@/lib/entitlements/has-capability', () => ({ hasCapability: (...args: unknown[]) => hasCapabilityMock(...args) }))

const redovisareMock = vi.fn()
vi.mock('@/lib/company/org-number', () => ({ companyRedovisare: (...args: unknown[]) => redovisareMock(...args) }))

vi.mock('@/lib/extensions/context-factory', () => ({
  createExtensionContext: (supabase: unknown, userId: string, companyId: string) => ({
    supabase,
    userId,
    companyId,
    settings: {
      get: async (key: string) => stored.find((kept) => kept.company_id === companyId && kept.key === key)?.value ?? null,
      set: async (key: string, value: unknown) => {
        stored = [
          ...stored.filter((kept) => kept.company_id !== companyId || kept.key !== key),
          { id: `${companyId}-${key}`, company_id: companyId, key, value },
        ]
      },
    },
  }),
}))

vi.mock('@/lib/deadlines/complete-tax-deadline', () => ({ completeTaxDeadline: vi.fn(async () => ({ completed: 1 })) }))

const userReadAuthMock = vi.fn()
vi.mock('../lib/resolve-auth', () => ({ resolveUserReadAuth: (...args: unknown[]) => userReadAuthMock(...args) }))

const statusesMock = vi.fn()
vi.mock('../lib/income-tax-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-client')>()),
  getIncomeTaxStatuses: (...args: unknown[]) => statusesMock(...args),
}))

const notifyMock = vi.fn()
vi.mock('../lib/kvittens-notification', () => ({ sendKvittensNotification: (...args: unknown[]) => notifyMock(...args) }))

const reconsentMock = vi.fn()
vi.mock('../lib/token-store', () => ({
  markNeedsReconsent: (...args: unknown[]) => reconsentMock(...args),
  RECONSENT_ERROR_CODES: ['SESSION_EXPIRED', 'REFRESH_EXHAUSTED', 'MISSING_SCOPE', 'TOKEN_CORRUPTED'],
}))

import { SkatteverketAuthError, SkatteverketUnavailableError } from '../lib/api-client'
import { checkUploadedIncomeTaxReturns } from '../lib/income-tax-status-check'

const NOW = new Date('2026-05-05T08:40:00.000Z')
const FP_2025 = '0d1f6a52-3c55-4a8e-9a43-2f8f4f3c1b01'
const FP_2024 = '7c2b9e14-5d1a-4f3e-8b6c-1a2b3c4d5e6f'
const PRODUCTION = 'https://api.skatteverket.se/foretag/inkomstdeklaration/v1'
const TEST_SERVICE = 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1'
const authOf = (userId: string) => ({ mode: 'user', supabase: {}, userId, companyId: 'company-1' })

interface UploadRow {
  id: string
  company_id: string
  fiscal_period_id: string
  form: string
  ra_tom: string
  outcome: string
  created_at: string
  fiscal_periods: { period_end: string }
}

/** The uploads the query answers, newest first as it orders them. */
let uploads: UploadRow[]
/** The kept statuses, one row per company and year. */
let stored: Array<{ id: string; company_id: string; key: string; value: unknown }>
let uploadsError: { code: string; message: string } | null
/** The filters each table was read with, as [method, ...arguments]. */
let filters: Record<string, unknown[][]>

function makeSupabase() {
  const from = vi.fn((table: string) => {
    const asked = (filters[table] ??= [])
    const chain: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'in', 'gte', 'like', 'order']) {
      chain[m] = vi.fn((...args: unknown[]) => {
        asked.push([m, ...args])
        return chain
      })
    }
    chain.range = vi.fn(async (first: number, last: number) => {
      if (table === 'income_tax_return_submissions') {
        return uploadsError ? { data: null, error: uploadsError } : { data: uploads.slice(first, last + 1), error: null }
      }
      if (table === 'extension_data') return { data: stored.slice(first, last + 1), error: null }
      throw new Error(`unexpected read of ${table}`)
    })
    return chain
  })
  return { from } as never
}

const upload = (
  companyId: string,
  fiscalPeriodId: string,
  raTom: string,
  createdAt = '2026-05-01T10:00:00.000Z',
  outcome = 'saved',
): UploadRow => ({
  id: `${companyId}-${fiscalPeriodId}-${createdAt}`,
  company_id: companyId,
  fiscal_period_id: fiscalPeriodId,
  form: 'INK2',
  ra_tom: raTom,
  outcome,
  created_at: createdAt,
  fiscal_periods: { period_end: raTom },
})

const kept = (companyId: string, fiscalPeriodId: string, value: unknown) => ({
  id: `kept-${companyId}-${fiscalPeriodId}`,
  company_id: companyId,
  key: `income_tax_status_${fiscalPeriodId}`,
  value,
})

const row = (raTom: string, status: string, statusDatum: string | null = null) => ({
  raTom,
  deklarationstyp: 'INK2',
  status,
  statusDatum,
})

/** A state kept for 2025 that shows a signed return. */
const filedOn = (statusDatum: string | null, checkedAt = '2026-05-02T08:40:00.000Z', environment = 'production') =>
  kept('company-1', FP_2025, {
    raTom: '2025-12-31',
    form: 'INK2',
    current: row('2025-12-31', 'Deklaration inlämnad', statusDatum),
    checkedAt,
    filed: { statusDatum, checkedAt },
    filedBefore: null,
    environment,
  })

/** Skatteverket's next answer about 2025. */
const skatteverketSays = (status: string, statusDatum: string | null = null) =>
  statusesMock.mockResolvedValueOnce({ ok: true, statuses: [row('2025-12-31', status, statusDatum)] })

const run = (options: Parameters<typeof checkUploadedIncomeTaxReturns>[1] = {}) =>
  checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW, ...options })

/** The outcome for the one year, or undefined when nothing was asked. */
const outcomeOf = async () => (await run())[0]?.outcome

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', PRODUCTION)
  vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', '*')
  statusesMock.mockReset()
  uploads = [upload('company-1', FP_2025, '2025-12-31')]
  stored = []
  uploadsError = null
  filters = {}
  hasCapabilityMock.mockResolvedValue(true)
  redovisareMock.mockResolvedValue('165560000000')
  userReadAuthMock.mockReset()
  userReadAuthMock.mockResolvedValue({ ok: true, auth: authOf('owner-1'), source: 'user', tokenUserId: 'owner-1' })
  notifyMock.mockResolvedValue({ sent: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('checkUploadedIncomeTaxReturns', () => {
  it('keeps a filed year, mails the person whose connection asked, and says it was filed', async () => {
    skatteverketSays('Deklaration inlämnad', '2026-05-04')

    const results = await run()

    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'filed' }])
    expect(statusesMock).toHaveBeenCalledWith(authOf('owner-1'), '165560000000', { companyId: 'company-1', userId: 'owner-1' })
    expect(JSON.parse(stored[0].value as string)).toMatchObject({
      raTom: '2025-12-31',
      form: 'INK2',
      current: row('2025-12-31', 'Deklaration inlämnad', '2026-05-04'),
      checkedAt: NOW.toISOString(),
    })
    expect(notifyMock).toHaveBeenCalledWith(expect.anything(), {
      companyId: 'company-1',
      userId: 'owner-1',
      kind: 'income_tax',
      period: 'räkenskapsåret 2025',
      kvittensnummer: null,
      filedAt: '2026-05-04',
      referenceId: 'income_tax_company-1_2025-12-31_2026-05-04',
    })
  })

  it("keeps what Skatteverket's test service says, and mails nobody about it", async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', TEST_SERVICE)
    skatteverketSays('Deklaration inlämnad', '2026-05-04')
    expect(await outcomeOf()).toBe('filed')
    expect(JSON.parse(stored[0].value as string)).toMatchObject({ environment: 'test' })
    expect(notifyMock).not.toHaveBeenCalled()
  })

  describe('an underlag that corrects a return already filed', () => {
    beforeEach(() => {
      // The first one was signed on 20 April; the correction was sent on 1 May.
      uploads = [
        upload('company-1', FP_2025, '2025-12-31'),
        upload('company-1', FP_2025, '2025-12-31', '2026-04-20T08:00:00.000Z'),
      ]
      stored = [filedOn('2026-04-20', '2026-05-01T09:59:00.000Z')]
    })

    it('is asked about until it is signed, and the mail goes out then, not for the return it corrects', async () => {
      skatteverketSays('Deklaration inlämnad', '2026-04-20')
      expect(await outcomeOf()).toBe('waiting')
      expect(notifyMock).not.toHaveBeenCalled()

      skatteverketSays('Deklaration inlämnad', '2026-05-03')
      expect(await outcomeOf()).toBe('filed')
      expect(notifyMock).toHaveBeenCalledTimes(1)
      expect(notifyMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ filedAt: '2026-05-03', referenceId: 'income_tax_company-1_2025-12-31_2026-05-03' }),
      )
      expect(await outcomeOf()).toBeUndefined()
    })

    it('gets no mail about that return when this check is the first to see it', async () => {
      stored = []
      skatteverketSays('Deklaration inlämnad', '2026-04-20')
      expect(await outcomeOf()).toBe('waiting')
      expect(notifyMock).not.toHaveBeenCalled()
    })

    it('is known as signed on the day it was sent: the earlier return had taken the earlier underlag', async () => {
      skatteverketSays('Deklaration inlämnad', '2026-05-01')
      expect(await outcomeOf()).toBe('filed')
      expect(notifyMock).toHaveBeenCalledTimes(1)
      // Nothing is left to ask about.
      expect(await outcomeOf()).toBeUndefined()
    })

    it('is mailed about once when Skatteverket names no day, and then asked about no more', async () => {
      skatteverketSays('Deklaration inlämnad')
      expect(await outcomeOf()).toBe('filed')
      expect(notifyMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ filedAt: null, referenceId: 'income_tax_company-1_2025-12-31' }),
      )
      expect(await outcomeOf()).toBeUndefined()
    })
  })

  describe('a return the status cannot tell apart from another', () => {
    it.each(['saved', 'unknown', 'skv_failing'])(
      'is mailed about once, still asked about, and mailed about again once a later day shows the newer one signed (%s)',
      async (outcome) => {
        // Both sent on 1 May, the second saved or without an answer that says.
        uploads = [
          upload('company-1', FP_2025, '2025-12-31', '2026-05-01T11:00:00.000Z', outcome),
          upload('company-1', FP_2025, '2025-12-31', '2026-05-01T08:00:00.000Z'),
        ]
        for (const expected of ['filed', 'waiting']) {
          skatteverketSays('Deklaration inlämnad', '2026-05-01')
          expect(await outcomeOf()).toBe(expected)
        }
        expect(notifyMock).toHaveBeenCalledTimes(1)

        skatteverketSays('Deklaration inlämnad', '2026-05-04')
        expect(await outcomeOf()).toBe('filed')
        expect(notifyMock).toHaveBeenCalledTimes(2)
        expect(notifyMock.mock.lastCall?.[1]).toMatchObject({
          filedAt: '2026-05-04',
          referenceId: 'income_tax_company-1_2025-12-31_2026-05-04',
        })
        expect(await outcomeOf()).toBeUndefined()
      },
    )

    it('is asked about for 30 days after it was sent, when no later return comes to tell them apart', async () => {
      // Sent on 1 May without an answer that says whether it was saved; a return from that day came in.
      uploads = [upload('company-1', FP_2025, '2025-12-31', '2026-05-01T10:00:00.000Z', 'unknown')]
      stored = [filedOn('2026-05-01')]
      const asked = async (now: string) => {
        statusesMock.mockReset()
        skatteverketSays('Deklaration inlämnad', '2026-05-01')
        const results = await run({ now: new Date(now) })
        return statusesMock.mock.calls.length > 0 && results.length > 0
      }

      expect(await asked('2026-05-30T08:00:00.000Z')).toBe(true)
      expect(await asked('2026-05-31T10:00:00.000Z')).toBe(false)
      expect(await asked('2027-05-01T08:00:00.000Z')).toBe(false)
      expect(notifyMock).not.toHaveBeenCalled()
    })

    it('is asked about no more when Skatteverket names no day: nothing would tell them apart', async () => {
      stored = [filedOn(null)]
      expect(await run()).toEqual([])
      expect(statusesMock).not.toHaveBeenCalled()
    })
  })

  it('asks about an underlag that Skatteverket never answered for: it may be there, and signed', async () => {
    uploads = [upload('company-1', FP_2025, '2025-12-31', '2026-05-01T10:00:00.000Z', 'unknown')]
    // A return from the day it was sent may be another one: still asked about.
    skatteverketSays('Deklaration inlämnad', '2026-05-01')
    expect(await outcomeOf()).toBe('filed')
    skatteverketSays('Deklaration inlämnad', '2026-05-04')
    expect(await outcomeOf()).toBe('filed')
    expect(notifyMock).toHaveBeenCalledTimes(2)
    expect(await outcomeOf()).toBeUndefined()
  })

  it('asks about the year although a status kept for its earlier last day says filed', async () => {
    const { value } = filedOn('2026-05-04', '2026-05-05T06:00:00.000Z')
    stored = [kept('company-1', FP_2025, { ...(value as object), raTom: '2025-11-30' })]
    skatteverketSays('Deklaration utskickad')
    expect(await outcomeOf()).toBe('waiting')
  })

  it('asks nothing about an underlag sent before the räkenskapsår was given another last day', async () => {
    uploads = [{ ...upload('company-1', FP_2025, '2025-12-31'), fiscal_periods: { period_end: '2026-04-30' } }]
    expect(await run()).toEqual([])
    expect(statusesMock).not.toHaveBeenCalled()
  })

  it('keeps a year still waiting for its signature, without a mail', async () => {
    skatteverketSays('Deklaration utskickad')

    const results = await run()

    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'waiting' }])
    expect(stored).toHaveLength(1)
    expect(notifyMock).not.toHaveBeenCalled()
  })

  it("asks once per company for all its years, and skips a year already seen filed or decided", async () => {
    uploads = [
      upload('company-1', FP_2025, '2025-12-31'),
      upload('company-1', FP_2025, '2025-12-31'),
      upload('company-1', FP_2024, '2024-12-31', '2025-05-01T10:00:00.000Z'),
    ]
    stored = [
      kept(
        'company-1',
        FP_2024,
        JSON.stringify({
          raTom: '2024-12-31',
          form: 'INK2',
          current: row('2024-12-31', 'Slutlig skatt fastställd'),
          checkedAt: '2025-12-12T08:40:00.000Z',
          environment: 'production',
        }),
      ),
    ]
    skatteverketSays('Deklaration utskickad')

    const results = await run()

    expect(statusesMock).toHaveBeenCalledTimes(1)
    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'waiting' }])
  })

  it('asks nothing for a company without the integration paid for, or with every year filed', async () => {
    hasCapabilityMock.mockResolvedValueOnce(false)
    expect(await run()).toEqual([])

    hasCapabilityMock.mockClear()
    stored = [filedOn('2026-05-02', '2026-05-03T08:40:00.000Z')]
    expect(await run()).toEqual([])
    expect(hasCapabilityMock).not.toHaveBeenCalled()
    expect(statusesMock).not.toHaveBeenCalled()
  })

  it("reads another company's kept status as no answer for this one", async () => {
    stored = [{ ...filedOn('2026-05-04', '2026-05-05T06:00:00.000Z'), company_id: 'company-2' }]
    skatteverketSays('Deklaration utskickad')

    const results = await run()

    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'waiting' }])
  })

  it("asks about a real underlag although Skatteverket's test service once listed the year as filed", async () => {
    stored = [filedOn('2026-05-04', '2026-05-05T06:00:00.000Z', 'test')]
    skatteverketSays('Deklaration utskickad')

    const results = await run()

    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'waiting' }])
  })

  it('asks only about uploads of the last 400 days that were or may have been saved, at the Skatteverket service it asks', async () => {
    uploads = []
    await run()

    expect(filters.income_tax_return_submissions).toContainEqual(['in', 'outcome', ['saved', 'unknown', 'skv_failing']])
    expect(filters.income_tax_return_submissions).toContainEqual(['gte', 'created_at', '2025-03-31T08:40:00.000Z'])
    expect(filters.income_tax_return_submissions).toContainEqual(['eq', 'environment', 'production'])
    // Nothing uploaded: the kept statuses are not read either.
    expect(filters.extension_data).toBeUndefined()

    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', TEST_SERVICE)
    filters = {}
    await run()
    expect(filters.income_tax_return_submissions).toContainEqual(['eq', 'environment', 'test'])
  })

  it('starts at a random company and wraps round, so the budget never leaves the same ones out', async () => {
    // Ids picked around the pivots below; newest upload first is A, C, B.
    const A = '1aaaaaaa-0000-4000-8000-000000000000'
    const B = '5bbbbbbb-0000-4000-8000-000000000000'
    const C = '9ccccccc-0000-4000-8000-000000000000'
    uploads = [upload(A, FP_2025, '2025-12-31'), upload(C, FP_2025, '2025-12-31'), upload(B, FP_2025, '2025-12-31')]
    statusesMock.mockResolvedValue({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })
    const order = async (pivot: string) => (await run({ pivot })).map((result) => result.companyId)

    expect(await order('30000000-0000-4000-8000-000000000000')).toEqual([B, C, A])
    expect(await order('70000000-0000-4000-8000-000000000000')).toEqual([C, A, B])
    expect(await order('f0000000-0000-4000-8000-000000000000')).toEqual([A, B, C])

    // With no pivot given the start is drawn per run: every company comes first in some run.
    const first = new Set<string>()
    for (let turn = 0; turn < 200 && first.size < 3; turn++) {
      first.add((await run())[0].companyId)
    }
    expect(first).toEqual(new Set([A, B, C]))
  })

  it('starts no new company once the time budget has passed', async () => {
    uploads = [upload('company-1', FP_2025, '2025-12-31'), upload('company-2', FP_2025, '2025-12-31')]
    const clock = vi.spyOn(Date, 'now')
    let ms = 1_000_000
    clock.mockImplementation(() => ms)
    statusesMock.mockImplementation(async () => {
      ms += 61_000
      return { ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] }
    })

    const results = await run({ budgetMs: 60_000, pivot: 'a' })
    clock.mockRestore()

    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'waiting' }])
  })

  it('without a usable connection asks nothing and says so', async () => {
    userReadAuthMock.mockResolvedValue({ ok: false, reason: 'needs_reconsent' })

    const results = await run()

    expect(results).toEqual([
      { companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'no_connection', detail: 'needs_reconsent' },
    ])
    expect(statusesMock).not.toHaveBeenCalled()
  })

  describe('when the person who connected last has no role at Skatteverket', () => {
    /** The company's live connections, newest first: the next one that is not excepted is used. */
    const connected = (...userIds: string[]) =>
      userReadAuthMock.mockImplementation(async (_supabase: unknown, _companyId: string, opts: { exceptUserIds?: string[] } = {}) => {
        const userId = userIds.find((id) => !opts.exceptUserIds?.includes(id))
        return userId
          ? { ok: true, auth: authOf(userId), source: 'user', tokenUserId: userId }
          : { ok: false, reason: 'no_token' }
      })
    const noRole = () => new SkatteverketAuthError('Ingen behörighet.', 'BEHORIGHET_SAKNAS')

    it("asks on the next member's connection, and mails that person", async () => {
      connected('bookkeeper', 'vd')
      statusesMock.mockRejectedValueOnce(noRole())
      skatteverketSays('Deklaration inlämnad', '2026-05-04')

      expect(await outcomeOf()).toBe('filed')

      expect(statusesMock.mock.calls.map(([auth]) => auth.userId)).toEqual(['bookkeeper', 'vd'])
      expect(notifyMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: 'vd' }))
    })

    it('says the role is missing when nobody connected has one, and stops at any other refusal', async () => {
      connected('bookkeeper', 'assistant')
      statusesMock.mockRejectedValueOnce(noRole()).mockRejectedValueOnce(noRole())
      expect(await run()).toEqual([
        { companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'error', detail: 'BEHORIGHET_SAKNAS' },
      ])
      expect(statusesMock).toHaveBeenCalledTimes(2)

      statusesMock.mockClear()
      statusesMock.mockRejectedValueOnce(new SkatteverketAuthError('Åtkomst nekad.', 'ACCESS_DENIED'))
      expect((await run())[0].detail).toBe('ACCESS_DENIED')
      expect(statusesMock).toHaveBeenCalledTimes(1)
    })
  })

  it('flags a dead session on the token it was reached on, but never a missing role or scope', async () => {
    const expired = new SkatteverketAuthError('Sessionen har gått ut.', 'SESSION_EXPIRED')
    expired.tokenRow = { userId: 'owner-1', version: { rowId: 'row-1', refreshCount: 3 } }
    statusesMock.mockRejectedValueOnce(expired)

    const first = await run()

    expect(first).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'error', detail: 'SESSION_EXPIRED' }])
    expect(reconsentMock).toHaveBeenCalledWith(expect.anything(), 'owner-1', 'company-1', 'SESSION_EXPIRED', {
      rowId: 'row-1',
      refreshCount: 3,
    })

    reconsentMock.mockClear()
    for (const code of ['BEHORIGHET_SAKNAS', 'ACCESS_DENIED'] as const) {
      const refused = new SkatteverketAuthError('Nekad.', code)
      refused.tokenRow = { userId: 'owner-1', version: { rowId: 'row-1', refreshCount: 3 } }
      statusesMock.mockRejectedValueOnce(refused)
      userReadAuthMock
        .mockResolvedValueOnce({ ok: true, auth: authOf('owner-1'), source: 'user', tokenUserId: 'owner-1' })
        .mockResolvedValueOnce({ ok: false, reason: 'no_token' })
      expect((await run())[0].detail).toBe(code)
      userReadAuthMock.mockReset()
    }
    expect(reconsentMock).not.toHaveBeenCalled()
  })

  it('one company failing does not stop the next', async () => {
    uploads = [upload('company-1', FP_2025, '2025-12-31'), upload('company-2', FP_2024, '2025-12-31')]
    statusesMock
      .mockRejectedValueOnce(new SkatteverketUnavailableError(new Error('timeout')))
      .mockResolvedValueOnce({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })

    const results = await run({ pivot: 'a' })

    expect(results).toEqual([
      { companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'error', detail: 'unreachable' },
      { companyId: 'company-2', fiscalPeriodId: FP_2024, outcome: 'waiting' },
    ])
  })

  it('answers nothing to ask before the table reaches the database', async () => {
    uploadsError = { code: '42P01', message: 'relation does not exist' }
    await expect(run()).resolves.toEqual([])
  })

  it('asks nothing for a company that is not switched on for the send step', async () => {
    vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', 'company-2')
    uploads = [upload('company-1', FP_2025, '2025-12-31'), upload('company-2', FP_2024, '2025-12-31')]
    statusesMock.mockResolvedValue({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })

    const results = await run()

    expect(results).toEqual([{ companyId: 'company-2', fiscalPeriodId: FP_2024, outcome: 'waiting' }])
  })

  it('asks nothing while the API is off', async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')
    expect(await run()).toEqual([])
    expect(statusesMock).not.toHaveBeenCalled()
  })
})
