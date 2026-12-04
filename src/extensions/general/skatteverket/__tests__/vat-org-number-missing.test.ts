/**
 * The momsdeklaration routes for a company without an organisationsnummer:
 * SKV_ORG_NUMBER_MISSING (400) with the sentence that says where the number
 * is filled in, before anything is read from the books or sent to
 * Skatteverket. resolveRedovisare threw a bare Error, which these routes
 * answered as a 500 and logged as an unexpected failure.
 *
 * The real resolver reads both stored copies of the number
 * (lib/company/org-number.ts), and neither holds one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
const { records } = vi.hoisted(() => ({ records: [] as Array<{ level: string; msg: string }> }))
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return { ...actual, createLogger: (module: string, base = {}) => actual.createTestLogger(module, records as never, base) }
})

const mockSkvRequest = vi.fn()
vi.mock('../lib/api-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api-client')>()
  return { ...actual, skvRequest: (...args: unknown[]) => mockSkvRequest(...args) }
})

const mockCalculateVatDeclaration = vi.fn()
vi.mock('@/lib/reports/vat-declaration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/reports/vat-declaration')>()
  return { ...actual, calculateVatDeclaration: (...args: unknown[]) => mockCalculateVatDeclaration(...args) }
})

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/has-capability')>()
  return { ...actual, requireCapability: vi.fn().mockResolvedValue(null) }
})

import type { ExtensionContext } from '@/lib/extensions/types'
import { createTableMockSupabase } from '@/tests/helpers'
import { skatteverketExtension } from '../index'

const NO_NUMBER = { data: { org_number: null, entity_type: 'aktiebolag' } }

function makeContext(): ExtensionContext {
  const { supabase } = createTableMockSupabase({
    company_members: { data: { role: 'owner' } },
    company_settings: NO_NUMBER,
    companies: NO_NUMBER,
    'rpc:acquire_sie_period_read': { data: 'lease-1' },
    'rpc:finish_sie_period_read': { data: true },
  })
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'skatteverket',
    requestId: 'req-org-number-missing',
    supabase,
    emit: vi.fn().mockResolvedValue(undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    settings: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue(undefined), clear: vi.fn() },
  } as unknown as ExtensionContext
}

function route(path: string) {
  const found = skatteverketExtension.apiRoutes?.find((candidate) => candidate.method === 'POST' && candidate.path === path)
  if (!found) throw new Error(`no route POST ${path}`)
  return found
}

const post = (path: string) =>
  new Request(`https://test.local/api/extensions/ext/skatteverket${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ periodType: 'monthly', year: 2026, period: 6 }),
  })

beforeEach(() => {
  vi.clearAllMocks()
  records.length = 0
})

describe('the momsdeklaration routes, for a company without an organisationsnummer', () => {
  it.each(['/declaration/validate', '/declaration/draft', '/declaration/submit'])(
    '%s answers SKV_ORG_NUMBER_MISSING and where the number is filled in, sending nothing',
    async (path) => {
      const ctx = makeContext()

      const response = await route(path).handler(post(path), ctx)

      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: 'Organisationsnummer saknas. Organisationsnumret fylls i under Inställningar → Företagsuppgifter.',
        code: 'SKV_ORG_NUMBER_MISSING',
      })
      expect(mockCalculateVatDeclaration).not.toHaveBeenCalled()
      expect(mockSkvRequest).not.toHaveBeenCalled()
      // A setting the person fills in, not a failure of ours.
      expect(records.filter((record) => record.level === 'error')).toEqual([])
      expect(vi.mocked(ctx.log.error)).not.toHaveBeenCalled()
    },
  )
})
