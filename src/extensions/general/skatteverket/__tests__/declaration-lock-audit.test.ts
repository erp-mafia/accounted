import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockSkvRequest = vi.fn()
const mockWriteSkatteverketAudit = vi.fn()

vi.mock('../lib/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api-client')>()
  return {
    ...actual,
    skvRequest: (...args: unknown[]) => mockSkvRequest(...args),
  }
})

vi.mock('../lib/audit', () => ({
  writeSkatteverketAudit: (...args: unknown[]) => mockWriteSkatteverketAudit(...args),
}))

// The company's own redovisare, which the lock route now reads instead of the URL's.
vi.mock('../lib/declaration-prep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/declaration-prep')>()),
  resolveRedovisare: vi.fn(async () => '165560000000'),
}))

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/has-capability')>()
  return {
    ...actual,
    requireCapability: vi.fn().mockResolvedValue(null),
  }
})

import type { ExtensionContext } from '@/lib/extensions/types'
import { RAML_UTKAST_GET } from '@/tests/fixtures/skatteverket-momsdeklaration'
import { skatteverketExtension } from '../index'
import { asSkvUnavailable } from '../lib/api-client'
import { VAT_LOCKED_UNANSWERED_SV } from '../lib/vat-submit'
import { NO_ANSWER } from './skv-no-answer-fixture'

/** The write-role gate reads company_members; this caller is a member. */
function memberSupabase() {
  const membership = {
    eq: () => membership,
    maybeSingle: async () => ({ data: { role: 'member' }, error: null }),
  }
  return { from: () => ({ select: () => membership }) }
}

function makeContext(): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'skatteverket',
    requestId: 'req-lock-audit',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supabase: memberSupabase() as any,
    emit: vi.fn().mockResolvedValue(undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    settings: {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}

function lockRoute() {
  const route = skatteverketExtension.apiRoutes?.find(
    (candidate) => candidate.method === 'PUT' && candidate.path === '/declaration/lock',
  )
  expect(route).toBeDefined()
  return route!
}

describe('direct VAT declaration lock audit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // The transport writes the row inside skvRequest (transport-audit.test.ts
  // counts it); the route only names the guard-read label and writes none.
  it('labels the lock for the reset guards and persists the signing state after the call', async () => {
    mockSkvRequest.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ signeringsLank: 'https://skv.test/sign/vat' }),
    })
    const ctx = makeContext()
    const response = await lockRoute().handler(
      new Request(
        'https://test.local/api/extensions/ext/skatteverket/declaration/lock?redovisare=165560000000&redovisningsperiod=202606',
        { method: 'PUT' },
      ),
      ctx,
    )

    expect(response.status).toBe(200)
    expect(mockSkvRequest).toHaveBeenCalledWith(
      ctx.supabase,
      'user-1',
      'company-1',
      'PUT',
      '/las/165560000000/202606',
      { endpoint: 'declaration/lock', agRegistreradId: '165560000000', redovisningsperiod: '202606' },
    )
    expect(mockWriteSkatteverketAudit).not.toHaveBeenCalled()
    expect(ctx.settings.set).toHaveBeenCalledWith(
      'submission_202606',
      expect.stringContaining('"status":"draft_locked"'),
    )
    expect(mockSkvRequest.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(ctx.settings.set).mock.invocationCallOrder[0]!,
    )
  })

  it('stores the period the page names, for the deadline and Att göra', async () => {
    mockSkvRequest.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ signeringsLank: 'https://skv.test/sign/vat' }),
    })
    const ctx = makeContext()
    await lockRoute().handler(
      new Request(
        'https://test.local/api/extensions/ext/skatteverket/declaration/lock?redovisare=165560000000&redovisningsperiod=202606&periodType=quarterly&year=2026&period=2',
        { method: 'PUT' },
      ),
      ctx,
    )

    const [, stored] = vi.mocked(ctx.settings.set).mock.calls[0]!
    expect(JSON.parse(stored as string)).toMatchObject({
      status: 'draft_locked', redovisningsperiod: '202606', periodType: 'quarterly', year: 2026, period: 2,
    })
  })

  it('does not persist a rejected lock', async () => {
    mockSkvRequest.mockResolvedValue({
      ok: false,
      status: 409,
      text: async () => 'already locked',
    })
    const ctx = makeContext()
    const response = await lockRoute().handler(
      new Request(
        'https://test.local/api/extensions/ext/skatteverket/declaration/lock?redovisare=165560000000&redovisningsperiod=202606',
        { method: 'PUT' },
      ),
      ctx,
    )

    expect(response.status).toBe(409)
    expect(mockWriteSkatteverketAudit).not.toHaveBeenCalled()
    expect(ctx.settings.set).not.toHaveBeenCalled()
  })

  // MOMS-08: the chain's lock step. A lock with no answer in time may have
  // been made; GET /utkast says whether it was (`last`).
  it('a lock with no answer in time, made all the same, says so and where to sign: 504, nothing stored', async () => {
    mockSkvRequest
      .mockRejectedValueOnce(asSkvUnavailable(NO_ANSWER[0][1]())) // las: no answer
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ...RAML_UTKAST_GET, last: true }) }) // utkast read
    const ctx = makeContext()
    const response = await lockRoute().handler(
      new Request(
        'https://test.local/api/extensions/ext/skatteverket/declaration/lock?redovisare=165560000000&redovisningsperiod=202606',
        { method: 'PUT' },
      ),
      ctx,
    )

    expect(response.status).toBe(504)
    await expect(response.json()).resolves.toEqual({ error: VAT_LOCKED_UNANSWERED_SV, locked_without_link: true })
    expect(mockSkvRequest.mock.calls[1].slice(3, 5)).toEqual(['GET', '/utkast/165560000000/202606'])
    expect(ctx.settings.set).not.toHaveBeenCalled()
  })

  it('a lock with no answer in time, not made, answers as before: Skatteverket did not answer', async () => {
    mockSkvRequest
      .mockRejectedValueOnce(asSkvUnavailable(NO_ANSWER[0][1]())) // las: no answer
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => RAML_UTKAST_GET }) // utkast read: not locked
    const ctx = makeContext()
    const response = await lockRoute().handler(
      new Request(
        'https://test.local/api/extensions/ext/skatteverket/declaration/lock?redovisare=165560000000&redovisningsperiod=202606',
        { method: 'PUT' },
      ),
      ctx,
    )

    expect(response.status).toBe(503)
    await expect(response.json()).resolves.toMatchObject({ code: 'SKATTEVERKET_UNAVAILABLE' })
    expect(ctx.settings.set).not.toHaveBeenCalled()
  })
})
