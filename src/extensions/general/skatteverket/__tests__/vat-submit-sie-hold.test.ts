/**
 * An SIE import of the company that is not finished holds every read of its
 * books (acquire_sie_period_read, answered SIE_IMPORT_UNFINISHED by
 * lib/import/sie-period-read.ts). The momsdeklaration's one-click submit reads
 * the books inside that lease before anything goes to Skatteverket, so the
 * refusal comes first. Both doors answered it as an unexpected failure: the
 * panel's route a 500, an approval a non-recoverable SKATTEVERKET_INTERNAL_ERROR
 * that consumed the operation. Neither said what was in the way.
 *
 * The panel's "Spara utkast" read the books without the lease and saved
 * their figures in Eget utrymme, where "Lås och signera" locks the saved draft
 * for signing without reading the books again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// acquire_sie_period_read's own refusal (migration 20260913200705).
const { HOLD } = vi.hoisted(() => ({
  HOLD: {
    data: null,
    error: { code: '55000', message: 'SIE_IMPORT_HOLD: importen pågår eller är oavslutad: fortsätt eller ångra den' },
  },
}))

const mockSkvRequest = vi.fn()
vi.mock('../lib/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api-client')>()
  return { ...actual, skvRequest: (...args: unknown[]) => mockSkvRequest(...args) }
})

const mockBuildMomsuppgift = vi.fn()
vi.mock('../lib/declaration-prep', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/declaration-prep')>()
  return { ...actual, buildMomsuppgift: (...args: unknown[]) => mockBuildMomsuppgift(...args) }
})

vi.mock('../lib/audit', () => ({ writeSkatteverketAudit: vi.fn() }))

// Reached only by a door that reads the books despite the hold, as the draft
// route did: the completeness verdict then runs for real, with its
// per-verifikat ledger scan stubbed, so such a door answers 200, not a crash.
vi.mock('@/lib/reports/rc-basis-gaps', () => ({ findRcBasisGaps: vi.fn(async () => []) }))

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/has-capability')>()
  return { ...actual, requireCapability: vi.fn().mockResolvedValue(null) }
})

// The approval's own context: the database refuses its read lease.
vi.mock('@/lib/extensions/context-factory', () => ({
  createExtensionContext: () => ({
    supabase: { rpc: vi.fn().mockResolvedValue(HOLD) },
    companyId: 'company-1',
    userId: 'user-1',
    settings: { set: vi.fn().mockResolvedValue(undefined) },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  }),
}))

import type { ExtensionContext } from '@/lib/extensions/types'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { skatteverketExtension } from '../index'
import { COMPLETE_VAT_DECLARATION } from './vat-declaration-fixture'

const UNFINISHED = getErrorEntry('SIE_IMPORT_UNFINISHED')!

/** A member of the company (the write-role gate) whose read lease the database refuses. */
function heldContext(): ExtensionContext {
  const membership = {
    eq: () => membership,
    maybeSingle: async () => ({ data: { role: 'member' }, error: null }),
  }
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'skatteverket',
    requestId: 'req-sie-hold',
    supabase: { from: () => ({ select: () => membership }), rpc: vi.fn().mockResolvedValue(HOLD) },
    emit: vi.fn().mockResolvedValue(undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    settings: {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as ExtensionContext
}

type SkvSubmitFn = (
  supabase: unknown, userId: string, companyId: string, params: Record<string, unknown>,
) => Promise<{ ok: boolean; code?: string; http_status?: number; recoverable?: boolean; error?: string }>

let prevEnv: string | undefined
// handleSkvError logs through the extension's own logger, not ctx.log; its
// error lines reach console.error.
let errorLines: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  errorLines = vi.spyOn(console, 'error').mockImplementation(() => {})
  prevEnv = process.env.SKATTEVERKET_ENABLED
  process.env.SKATTEVERKET_ENABLED = 'true'
})
afterEach(() => {
  errorLines.mockRestore()
  if (prevEnv === undefined) delete process.env.SKATTEVERKET_ENABLED
  else process.env.SKATTEVERKET_ENABLED = prevEnv
})

describe('a momsdeklaration sent while an SIE import is unfinished', () => {
  it('POST /declaration/submit answers 409 SIE_IMPORT_UNFINISHED in the panel shape, and reads and sends nothing', async () => {
    const route = skatteverketExtension.apiRoutes?.find((r) => r.method === 'POST' && r.path === '/declaration/submit')
    expect(route).toBeDefined()
    const ctx = heldContext()

    const response = await route!.handler(
      new Request('https://test.local/api/extensions/ext/skatteverket/declaration/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ periodType: 'monthly', year: 2026, period: 6 }),
      }),
      ctx,
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: UNFINISHED.message_sv, code: 'SIE_IMPORT_UNFINISHED' })
    expect(mockBuildMomsuppgift).not.toHaveBeenCalled()
    expect(mockSkvRequest).not.toHaveBeenCalled()
    expect(ctx.log.error).not.toHaveBeenCalled()
    expect(errorLines).not.toHaveBeenCalled()
  })

  it('an approval is refused SIE_IMPORT_UNFINISHED and kept, to approve again once the import is done', async () => {
    const commitSubmitVatDeclaration = skatteverketExtension.services!.commitSubmitVatDeclaration as unknown as SkvSubmitFn

    const result = await commitSubmitVatDeclaration({}, 'user-1', 'company-1', { period_type: 'monthly', year: 2026, period: 6 })

    expect(result).toEqual({
      ok: false,
      code: 'SIE_IMPORT_UNFINISHED',
      http_status: 409,
      recoverable: true,
      error: UNFINISHED.message_sv,
    })
    expect(mockBuildMomsuppgift).not.toHaveBeenCalled()
    expect(mockSkvRequest).not.toHaveBeenCalled()
  })

  it('POST /declaration/draft saves no draft in Eget utrymme: 409 SIE_IMPORT_UNFINISHED, the books unread', async () => {
    const route = skatteverketExtension.apiRoutes?.find((r) => r.method === 'POST' && r.path === '/declaration/draft')
    expect(route).toBeDefined()
    // What the books would give and Skatteverket would take, were they read.
    mockBuildMomsuppgift.mockResolvedValue({
      redovisare: '165560000000', redovisningsperiod: '202606', momsuppgift: { momsUtgHog: 150 },
      declaration: COMPLETE_VAT_DECLARATION,
    })
    mockSkvRequest.mockResolvedValue({ ok: true, status: 200, json: async () => ({ kontrollResultat: { resultat: [] } }) })
    const ctx = heldContext()

    const response = await route!.handler(
      new Request('https://test.local/api/extensions/ext/skatteverket/declaration/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ periodType: 'monthly', year: 2026, period: 6 }),
      }),
      ctx,
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: UNFINISHED.message_sv, code: 'SIE_IMPORT_UNFINISHED' })
    expect(ctx.supabase.rpc).toHaveBeenCalledWith('acquire_sie_period_read', { p_company_id: 'company-1', p_purpose: 'vat_submission' })
    expect(mockBuildMomsuppgift).not.toHaveBeenCalled()
    expect(mockSkvRequest).not.toHaveBeenCalled()
    expect(ctx.settings.set).not.toHaveBeenCalled()
    expect(ctx.log.error).not.toHaveBeenCalled()
    expect(errorLines).not.toHaveBeenCalled()
  })
})
