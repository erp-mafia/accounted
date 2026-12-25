/**
 * GET /api/v1/companies/:companyId/purchase-categories, the taxonomy
 * gnubok_list_purchase_categories answers, through the operation both share
 * (lib/operations/purchase-categories.ts).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { PURCHASE_CATEGORIES, PURCHASE_CATEGORY_GROUPS, PURCHASE_CATEGORY_VERSION } from '@/lib/categories/purchase-categories'
import { createTableMockSupabase } from '@/tests/helpers'
import { GET } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

/** A key with these scopes, held by the owner. */
function key(scopes: string[]) {
  mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, apiKeyId: 'ak_1', apiKeyName: 'CI key', scopes, mode: 'live' })
}

const get = (query = '') =>
  GET(
    new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/purchase-categories${query}`, {
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key' },
    }),
    { params: Promise.resolve({ companyId: COMPANY_ID }) },
  )

beforeEach(() => {
  vi.clearAllMocks()
  const { supabase } = createTableMockSupabase({ company_members: { data: { company_id: COMPANY_ID, role: 'owner' } } })
  mockServiceClient.mockReturnValue(supabase)
  key(['transactions:read'])
})

describe('GET /purchase-categories', () => {
  it('401 when the API key is rejected, 403 without transactions:read', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await get()).status).toBe(401)
    key(['invoices:read'])
    expect((await get()).status).toBe(403)
  })

  it('400 on a group that does not exist', async () => {
    const res = await get('?group=expense.unknown')
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('answers every category once, with its accounts as strings', async () => {
    const res = await get()
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ version: PURCHASE_CATEGORY_VERSION, country: 'SE' })
    expect(data.groups.map((g: { group: string }) => g.group)).toEqual([...PURCHASE_CATEGORY_GROUPS])
    const categories = data.groups.flatMap((g: { categories: Array<{ code: string; accounts: unknown[] }> }) => g.categories)
    expect(categories.map((c: { code: string }) => c.code).sort()).toEqual(PURCHASE_CATEGORIES.map((c) => c.code).sort())
    const accounts = categories.flatMap((c: { accounts: unknown[] }) => c.accounts)
    expect(accounts.length).toBeGreaterThan(0)
    expect(accounts.every((a: unknown) => typeof a === 'string' && /^\d{4}$/.test(a))).toBe(true)
  })

  it('answers one group when asked for it', async () => {
    const { data } = await (await get('?group=expense.software')).json()
    expect(data.groups).toHaveLength(1)
    expect(data.groups[0]).toMatchObject({
      group: 'expense.software',
      name: 'Programvara och IT-tjänster',
      name_en: 'Software and IT services',
    })
    expect(data.groups[0].categories.map((c: { code: string }) => c.code)).toContain('expense.software.saas')
  })
})
