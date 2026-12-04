/**
 * The skattekonto sync for a company without an organisationsnummer:
 * SKV_ORG_NUMBER_MISSING (400) with the sentence that says where the number is
 * filled in, before Skatteverket is called. The sync threw its own bare Error,
 * which "Hämta nu" answered as a 500 and an agent or integration (v1
 * skattekonto.sync) as an unknown error to retry.
 *
 * The real resolver reads both stored copies of the number
 * (lib/company/org-number.ts), and neither holds one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/has-capability')>()
  return { ...actual, requireCapability: vi.fn().mockResolvedValue(null), hasCapability: vi.fn().mockResolvedValue(true) }
})

const mockResolveReadAuth = vi.fn()
vi.mock('../lib/resolve-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/resolve-auth')>()
  return { ...actual, resolveReadAuth: (...args: unknown[]) => mockResolveReadAuth(...args) }
})

const mockGetSaldo = vi.fn()
const mockGetTransaktioner = vi.fn()
vi.mock('../lib/skattekonto-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/skattekonto-client')>()
  return {
    ...actual,
    getSaldo: (...args: unknown[]) => mockGetSaldo(...args),
    getTransaktioner: (...args: unknown[]) => mockGetTransaktioner(...args),
  }
})

import type { ExtensionContext } from '@/lib/extensions/types'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { createTableMockSupabase } from '@/tests/helpers'
import { skatteverketExtension } from '../index'
import { syncSkattekonto } from '../lib/skattekonto-sync'

const NO_NUMBER = { data: { org_number: null, entity_type: 'aktiebolag' } }

function makeContext(): ExtensionContext {
  const { supabase } = createTableMockSupabase({
    company_members: { data: { role: 'owner' } },
    company_settings: NO_NUMBER,
    companies: NO_NUMBER,
  })
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'skatteverket',
    requestId: 'req-skattekonto-org-number-missing',
    supabase,
    emit: vi.fn().mockResolvedValue(undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    settings: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue(undefined), clear: vi.fn() },
  } as unknown as ExtensionContext
}

function route(method: string, path: string) {
  const found = skatteverketExtension.apiRoutes?.find((r) => r.method === method && r.path === path)
  if (!found) throw new Error(`${method} ${path} must be registered`)
  return found
}

beforeEach(() => {
  vi.clearAllMocks()
  mockResolveReadAuth.mockImplementation(async (supabase: unknown, companyId: string, opts: { userId?: string }) => ({
    ok: true,
    auth: { mode: 'user', supabase, userId: opts.userId ?? 'user-1', companyId },
    source: 'user',
    tokenUserId: opts.userId ?? 'user-1',
  }))
})

describe('the skattekonto sync for a company without an organisationsnummer', () => {
  it('refuses with SKV_ORG_NUMBER_MISSING before asking Skatteverket', async () => {
    await expect(syncSkattekonto(makeContext())).rejects.toMatchObject({ code: 'SKV_ORG_NUMBER_MISSING' })
    expect(mockGetSaldo).not.toHaveBeenCalled()
    expect(mockGetTransaktioner).not.toHaveBeenCalled()
  })

  it('answers "Hämta nu" (POST /skattekonto/sync) 400 with the sentence that says where the number is filled in', async () => {
    const ctx = makeContext()

    const res = await route('POST', '/skattekonto/sync').handler(
      new Request('https://test.local/api/extensions/ext/skatteverket/skattekonto/sync', { method: 'POST' }),
      ctx,
    )

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: getErrorEntry('SKV_ORG_NUMBER_MISSING')!.message_sv,
      code: 'SKV_ORG_NUMBER_MISSING',
    })
    expect(mockGetSaldo).not.toHaveBeenCalled()
  })
})
