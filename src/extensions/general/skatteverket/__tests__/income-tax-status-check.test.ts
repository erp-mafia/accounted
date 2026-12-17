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
  createExtensionContext: (_supabase: unknown, userId: string, companyId: string) => ({ userId, companyId }),
}))

const userReadAuthMock = vi.fn()
vi.mock('../lib/resolve-auth', () => ({ resolveUserReadAuth: (...args: unknown[]) => userReadAuthMock(...args) }))

const statusesMock = vi.fn()
vi.mock('../lib/income-tax-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-client')>()),
  getIncomeTaxStatuses: (...args: unknown[]) => statusesMock(...args),
}))

const recordMock = vi.fn()
vi.mock('../lib/income-tax-status', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-status')>()),
  recordIncomeTaxStatus: (...args: unknown[]) => recordMock(...args),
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
const USER_AUTH = { mode: 'user', supabase: {}, userId: 'owner-1', companyId: 'company-1' }

interface UploadRow {
  id: string
  company_id: string
  fiscal_period_id: string
  form: string
  ra_tom: string
  created_at: string
}

/** The saved uploads the query answers, newest first as it orders them. */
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
    for (const m of ['select', 'eq', 'gte', 'like', 'order']) {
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

const upload = (companyId: string, fiscalPeriodId: string, raTom: string, form = 'INK2'): UploadRow => ({
  id: `${companyId}-${fiscalPeriodId}`,
  company_id: companyId,
  fiscal_period_id: fiscalPeriodId,
  form,
  ra_tom: raTom,
  created_at: '2026-05-01T10:00:00.000Z',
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

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1')
  vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', '*')
  uploads = [upload('company-1', FP_2025, '2025-12-31')]
  stored = []
  uploadsError = null
  filters = {}
  hasCapabilityMock.mockResolvedValue(true)
  redovisareMock.mockResolvedValue('165560000000')
  userReadAuthMock.mockResolvedValue({ ok: true, auth: USER_AUTH, source: 'user', tokenUserId: 'owner-1' })
  recordMock.mockResolvedValue(undefined)
  notifyMock.mockResolvedValue({ sent: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('checkUploadedIncomeTaxReturns', () => {
  it('keeps a filed year, mails the person whose connection asked, and says it was filed', async () => {
    statusesMock.mockResolvedValue({ ok: true, statuses: [row('2025-12-31', 'Deklaration inlämnad', '2026-05-04')] })

    const results = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })

    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'filed' }])
    expect(statusesMock).toHaveBeenCalledWith(USER_AUTH, '165560000000', { companyId: 'company-1', userId: 'owner-1' })
    expect(recordMock).toHaveBeenCalledWith({ userId: 'owner-1', companyId: 'company-1' }, FP_2025, {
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
      referenceId: 'income_tax_company-1_2025-12-31',
    })
  })

  it('keeps a year still waiting for its signature, without a mail', async () => {
    statusesMock.mockResolvedValue({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })

    const results = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })

    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'waiting' }])
    expect(recordMock).toHaveBeenCalledTimes(1)
    expect(notifyMock).not.toHaveBeenCalled()
  })

  it("asks once per company for all its years, and skips a year already seen filed or decided", async () => {
    uploads = [
      upload('company-1', FP_2025, '2025-12-31'),
      upload('company-1', FP_2025, '2025-12-31'),
      upload('company-1', FP_2024, '2024-12-31'),
    ]
    stored = [
      kept(
        'company-1',
        FP_2024,
        JSON.stringify({ raTom: '2024-12-31', form: 'INK2', current: row('2024-12-31', 'Slutlig skatt fastställd'), checkedAt: 'x', environment: 'test' }),
      ),
    ]
    statusesMock.mockResolvedValue({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })

    const results = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })

    expect(statusesMock).toHaveBeenCalledTimes(1)
    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'waiting' }])
  })

  it('asks nothing for a company without the integration paid for, or with every year filed', async () => {
    hasCapabilityMock.mockResolvedValueOnce(false)
    expect(await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })).toEqual([])

    hasCapabilityMock.mockClear()
    stored = [
      kept('company-1', FP_2025, {
        raTom: '2025-12-31',
        form: 'INK2',
        current: row('2025-12-31', 'Deklaration inlämnad'),
        checkedAt: 'x',
        environment: 'test',
      }),
    ]
    expect(await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })).toEqual([])
    expect(hasCapabilityMock).not.toHaveBeenCalled()
    expect(statusesMock).not.toHaveBeenCalled()
  })

  it("reads another company's kept status as no answer for this one", async () => {
    stored = [
      kept('company-2', FP_2025, {
        raTom: '2025-12-31',
        form: 'INK2',
        current: row('2025-12-31', 'Deklaration inlämnad'),
        checkedAt: 'x',
        environment: 'test',
      }),
    ]
    statusesMock.mockResolvedValue({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })

    const results = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })

    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'waiting' }])
  })

  it("asks about a real underlag although Skatteverket's test service once listed the year as filed", async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.skatteverket.se/foretag/inkomstdeklaration/v1')
    stored = [
      kept('company-1', FP_2025, {
        raTom: '2025-12-31',
        form: 'INK2',
        current: row('2025-12-31', 'Deklaration inlämnad'),
        checkedAt: 'x',
        environment: 'test',
      }),
    ]
    statusesMock.mockResolvedValue({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })

    const results = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })

    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'waiting' }])
  })

  it('asks only from the saved uploads of the last 400 days, to the Skatteverket service it asks', async () => {
    uploads = []
    await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })

    expect(filters.income_tax_return_submissions).toContainEqual(['eq', 'outcome', 'saved'])
    expect(filters.income_tax_return_submissions).toContainEqual(['gte', 'created_at', '2025-03-31T08:40:00.000Z'])
    expect(filters.income_tax_return_submissions).toContainEqual(['eq', 'environment', 'test'])
    // Nothing uploaded: the kept statuses are not read either.
    expect(filters.extension_data).toBeUndefined()

    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.skatteverket.se/foretag/inkomstdeklaration/v1')
    filters = {}
    await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })
    expect(filters.income_tax_return_submissions).toContainEqual(['eq', 'environment', 'production'])
  })

  it('starts at a random company and wraps round, so the budget never leaves the same ones out', async () => {
    // Ids picked around the pivots below; newest upload first is A, C, B.
    const A = '1aaaaaaa-0000-4000-8000-000000000000'
    const B = '5bbbbbbb-0000-4000-8000-000000000000'
    const C = '9ccccccc-0000-4000-8000-000000000000'
    uploads = [upload(A, FP_2025, '2025-12-31'), upload(C, FP_2025, '2025-12-31'), upload(B, FP_2025, '2025-12-31')]
    statusesMock.mockResolvedValue({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })
    const order = async (pivot: string) =>
      (await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW, pivot })).map((result) => result.companyId)

    expect(await order('30000000-0000-4000-8000-000000000000')).toEqual([B, C, A])
    expect(await order('70000000-0000-4000-8000-000000000000')).toEqual([C, A, B])
    expect(await order('f0000000-0000-4000-8000-000000000000')).toEqual([A, B, C])

    // With no pivot given the start is drawn per run: every company comes first in some run.
    const first = new Set<string>()
    for (let run = 0; run < 200 && first.size < 3; run++) {
      first.add((await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW }))[0].companyId)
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

    const results = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW, budgetMs: 60_000, pivot: 'a' })
    clock.mockRestore()

    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'waiting' }])
  })

  it('without a usable connection asks nothing and says so', async () => {
    userReadAuthMock.mockResolvedValue({ ok: false, reason: 'needs_reconsent' })

    const results = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })

    expect(results).toEqual([
      { companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'no_connection', detail: 'needs_reconsent' },
    ])
    expect(statusesMock).not.toHaveBeenCalled()
  })

  it('flags a dead session on the token it was reached on, but never a missing role or scope', async () => {
    const expired = new SkatteverketAuthError('Sessionen har gått ut.', 'SESSION_EXPIRED')
    expired.tokenRow = { userId: 'owner-1', version: { rowId: 'row-1', refreshCount: 3 } }
    statusesMock.mockRejectedValueOnce(expired)

    const first = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })

    expect(first).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'error', detail: 'SESSION_EXPIRED' }])
    expect(reconsentMock).toHaveBeenCalledWith(expect.anything(), 'owner-1', 'company-1', 'SESSION_EXPIRED', {
      rowId: 'row-1',
      refreshCount: 3,
    })

    reconsentMock.mockClear()
    const noRole = new SkatteverketAuthError('Ingen behörighet.', 'BEHORIGHET_SAKNAS')
    noRole.tokenRow = { userId: 'owner-1', version: { rowId: 'row-1', refreshCount: 3 } }
    statusesMock.mockRejectedValueOnce(noRole)
    await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })
    expect(reconsentMock).not.toHaveBeenCalled()
  })

  it('one company failing does not stop the next', async () => {
    uploads = [upload('company-1', FP_2025, '2025-12-31'), upload('company-2', FP_2024, '2025-12-31')]
    statusesMock
      .mockRejectedValueOnce(new SkatteverketUnavailableError(new Error('timeout')))
      .mockResolvedValueOnce({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })

    const results = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW, pivot: 'a' })

    expect(results).toEqual([
      { companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'error', detail: 'unreachable' },
      { companyId: 'company-2', fiscalPeriodId: FP_2024, outcome: 'waiting' },
    ])
  })

  it('answers nothing to ask before the table reaches the database', async () => {
    uploadsError = { code: '42P01', message: 'relation does not exist' }
    await expect(checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })).resolves.toEqual([])
  })

  it('asks nothing for a company that is not switched on for the send step', async () => {
    vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', 'company-2')
    uploads = [upload('company-1', FP_2025, '2025-12-31'), upload('company-2', FP_2024, '2025-12-31')]
    statusesMock.mockResolvedValue({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })

    const results = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })

    expect(results).toEqual([{ companyId: 'company-2', fiscalPeriodId: FP_2024, outcome: 'waiting' }])
  })

  it('asks nothing while the API is off', async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')
    expect(await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })).toEqual([])
    expect(statusesMock).not.toHaveBeenCalled()
  })
})
