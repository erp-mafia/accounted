/**
 * The scheduled status check for INK2 and INK3 underlag in Skatteverket's
 * eget utrymme: which years it asks about, on whose connection, what it keeps,
 * and when it mails. Skatteverket is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const fetchAllRowsMock = vi.fn()
vi.mock('@/lib/supabase/fetch-all', () => ({ fetchAllRows: (...args: unknown[]) => fetchAllRowsMock(...args) }))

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

let stored: Array<{ key: string; value: unknown }>

function makeSupabase() {
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq']) chain[m] = vi.fn(() => chain)
  chain.in = vi.fn(async () => ({ data: stored, error: null }))
  return { from: vi.fn(() => chain) } as never
}

const upload = (companyId: string, fiscalPeriodId: string, raTom: string, form = 'INK2') => ({
  id: `${companyId}-${fiscalPeriodId}`,
  company_id: companyId,
  fiscal_period_id: fiscalPeriodId,
  form,
  ra_tom: raTom,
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
  stored = []
  fetchAllRowsMock.mockResolvedValue([upload('company-1', FP_2025, '2025-12-31')])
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
    fetchAllRowsMock.mockResolvedValue([
      upload('company-1', FP_2025, '2025-12-31'),
      upload('company-1', FP_2025, '2025-12-31'),
      upload('company-1', FP_2024, '2024-12-31'),
    ])
    stored = [
      {
        key: `income_tax_status_${FP_2024}`,
        value: JSON.stringify({ raTom: '2024-12-31', form: 'INK2', current: row('2024-12-31', 'Slutlig skatt fastställd'), checkedAt: 'x' }),
      },
    ]
    statusesMock.mockResolvedValue({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })

    const results = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })

    expect(statusesMock).toHaveBeenCalledTimes(1)
    expect(results).toEqual([{ companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'waiting' }])
  })

  it('asks nothing for a company without the integration paid for, or with every year filed', async () => {
    hasCapabilityMock.mockResolvedValueOnce(false)
    expect(await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })).toEqual([])

    stored = [
      {
        key: `income_tax_status_${FP_2025}`,
        value: { raTom: '2025-12-31', form: 'INK2', current: row('2025-12-31', 'Deklaration inlämnad'), checkedAt: 'x' },
      },
    ]
    expect(await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })).toEqual([])
    expect(statusesMock).not.toHaveBeenCalled()
  })

  it('asks only from the saved uploads of the last 400 days', async () => {
    const builder: Record<string, ReturnType<typeof vi.fn>> = {}
    for (const m of ['select', 'eq', 'gte', 'order', 'range']) builder[m] = vi.fn(() => builder)
    const client = { from: vi.fn(() => builder) }
    fetchAllRowsMock.mockImplementationOnce(async (fn: (range: { from: number; to: number }) => unknown) => {
      fn({ from: 0, to: 999 })
      return []
    })

    await checkUploadedIncomeTaxReturns(client as never, { now: NOW })

    expect(client.from).toHaveBeenCalledWith('income_tax_return_submissions')
    expect(builder.eq).toHaveBeenCalledWith('outcome', 'saved')
    expect(builder.gte).toHaveBeenCalledWith('created_at', '2025-03-31T08:40:00.000Z')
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
    fetchAllRowsMock.mockResolvedValue([upload('company-1', FP_2025, '2025-12-31'), upload('company-2', FP_2024, '2025-12-31')])
    statusesMock
      .mockRejectedValueOnce(new SkatteverketUnavailableError(new Error('timeout')))
      .mockResolvedValueOnce({ ok: true, statuses: [row('2025-12-31', 'Deklaration utskickad')] })

    const results = await checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })

    expect(results).toEqual([
      { companyId: 'company-1', fiscalPeriodId: FP_2025, outcome: 'error', detail: 'unreachable' },
      { companyId: 'company-2', fiscalPeriodId: FP_2024, outcome: 'waiting' },
    ])
  })

  it('answers nothing to ask before the table reaches the database', async () => {
    fetchAllRowsMock.mockRejectedValue(Object.assign(new Error('relation does not exist'), { code: '42P01' }))
    await expect(checkUploadedIncomeTaxReturns(makeSupabase(), { now: NOW })).resolves.toEqual([])
  })

  it('asks nothing for a company that is not switched on for the send step', async () => {
    vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', 'company-2')
    fetchAllRowsMock.mockResolvedValue([upload('company-1', FP_2025, '2025-12-31'), upload('company-2', FP_2024, '2025-12-31')])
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
