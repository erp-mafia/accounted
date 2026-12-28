/**
 * GET /api/v1/companies/:companyId/reports/vat-registration through the v1
 * door of the operation registry (reports.vat-registration in
 * src/lib/operations/vat-registrations.ts). The figures are covered in
 * lib/vat/registration-report and on real Postgres.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { companyBooks, PUBLISHED, reportOf } from '@/lib/vat/registration-report/__tests__/company-books'
import { createTableMockSupabase } from '@/tests/helpers'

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
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { vatRegistrationsReport } from '@/lib/operations/vat-registrations'
import { GET } from '../route'

const COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ID = '6f1d0000-0000-4000-8000-000000000001'
const BASE = `https://x.test/api/v1/companies/${COMPANY}/reports/vat-registration`
const QUERY = `vat_registration_id=${ID}&year=2026&period=3`

/** One registration with no account, so its period has nothing booked. */
const ROW = {
  id: ID, country: 'NL', vat_number: 'NL123456789B01', currency: 'EUR', rates: ['21.00', '9.00'],
  valid_from: null, valid_to: null, archived_at: '2026-10-01T00:00:00Z', accounts: [],
}

const call = (query: string) =>
  GET(new Request(`${BASE}?${query}`, { headers: { Authorization: 'Bearer test-fixture-not-a-real-key' } }), {
    params: Promise.resolve({ companyId: COMPANY }),
  })

function key(scopes: string[]) {
  ;(validateApiKey as ReturnType<typeof vi.fn>).mockResolvedValue({ userId: 'user-1', companyId: COMPANY, apiKeyId: 'key-1', scopes, mode: 'live' })
}

/** The books: every read of them holds the SIE read lease (lib/import/sie-period-read.ts). */
function books(lease: { data: string | null; error: { code: string; message: string } | null } = { data: 'lease-1', error: null }) {
  const client = createTableMockSupabase({
    company_members: { data: { company_id: COMPANY, role: 'member' } },
    vat_registrations: { data: [ROW] },
    'rpc:acquire_sie_period_read': lease,
    'rpc:finish_sie_period_read': { data: null, error: null },
  })
  ;(createServiceClientNoCookies as ReturnType<typeof vi.fn>).mockReturnValue(client.supabase)
}

beforeEach(() => {
  vi.clearAllMocks()
  key(['reports:read'])
  books()
})

describe('GET /api/v1/companies/:companyId/reports/vat-registration', () => {
  it('needs a key with reports:read', async () => {
    ;(validateApiKey as ReturnType<typeof vi.fn>).mockResolvedValue({ error: 'Invalid API key', status: 401 })
    expect((await call(QUERY)).status).toBe(401)
    key(['bookkeeping:write'])
    expect((await call(QUERY)).status).toBe(403)
  })

  it('refuses a query without a registration, and a quarter that does not exist', async () => {
    expect((await call('year=2026&period=3')).status).toBe(400)
    const response = await call(`vat_registration_id=${ID}&year=2026&period=5`)
    expect(response.status).toBe(400)
    expect(JSON.stringify(await response.json())).toContain('There is no period 5: give 1 to 4 when period_type is quarterly.')
  })

  it('answers 404 for a registration that is not the company’s', async () => {
    const response = await call(`vat_registration_id=${COMPANY}&year=2026&period=3`)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'VAT_REGISTRATION_NOT_FOUND' } })
  })

  it('answers a nil return for an archived registration nothing is booked on', async () => {
    const response = await call(QUERY)
    expect(response.status).toBe(200)
    const { data } = (await response.json()) as { data: Record<string, unknown> }
    expect(data).toMatchObject({
      registration: { vat_registration_id: ID, country: 'NL', archived: true },
      period: { period_type: 'quarterly', start: '2026-07-01', end: '2026-09-30' },
      nil_return: true,
      tie_out: { rows: [], ok: true },
    })
  })

  it('documents every field the report has, and no other', () => {
    const { report } = reportOf(companyBooks(['quarterly', 2026, 3]), { published: PUBLISHED })
    // The unit fixture names its rows by key; the doors answer uuids.
    const withIds = JSON.parse(JSON.stringify(report).replaceAll(
      /"(vat_registration_id|journal_entry_id|customer_id)":"[^"]+"/g, `"$1":"${ID}"`,
    ))
    expect(vatRegistrationsReport.output.parse(withIds)).toEqual(withIds)
  })

  it('waits for an SIE import that has put only some of the books in', async () => {
    books({ data: null, error: { code: '55000', message: 'SIE_IMPORT_HOLD: importen pågår eller är oavslutad' } })
    const response = await call(QUERY)
    expect(response.status).toBe(409)
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('SIE_IMPORT_UNFINISHED')
  })
})
