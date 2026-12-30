/**
 * The company settings through the v1 door of the operation registry
 * (src/lib/operations/company-settings.ts via lib/operations/v1.ts):
 *   GET   /api/v1/companies/:companyId/settings                   settings.get
 *   PATCH /api/v1/companies/:companyId/settings                   settings.update
 *   PATCH /api/v1/companies/:companyId/settings/tax-profile       settings.update-tax-profile
 *   PATCH /api/v1/companies/:companyId/settings/bookkeeping-lock  settings.update-bookkeeping-lock
 *
 * The rules themselves are pinned by the dashboard route tests
 * (src/app/api/settings/__tests__/route.test.ts), which run the same service.
 * Here: auth, scope, the owner/admin gate API keys cannot skip, validation,
 * the public field names, dry run writing nothing, and deadline regeneration
 * happening on a tax-profile save and not on its dry run.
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
// The payee write-through is its own unit (lib/cash-accounts/__tests__/invoice-payee.test.ts).
vi.mock('@/lib/cash-accounts/invoice-payee', () => ({
  propagateLegacyPayeeWrite: vi.fn().mockResolvedValue(['SEK']),
}))
const deadlineMocks = vi.hoisted(() => ({ regenerate: vi.fn().mockResolvedValue({ created: 4, deleted: 4 }) }))
vi.mock('@/lib/tax/deadline-generator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tax/deadline-generator')>()
  return { ...actual, regenerateTaxDeadlinesForUser: deadlineMocks.regenerate }
})

// The correction record goes to audit_log with the service role.
const auditInsert = vi.hoisted(() => vi.fn().mockResolvedValue({ error: null }))
vi.mock('@/lib/supabase/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/server')>()
  return { ...actual, createServiceClient: () => ({ from: () => ({ insert: auditInsert }) }) }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { propagateLegacyPayeeWrite } from '@/lib/cash-accounts/invoice-payee'
import { GET as getSettings, PATCH as updateSettings } from '../route'
import { PATCH as updateTaxProfile } from '../tax-profile/route'
import { PATCH as updateLock } from '../bookkeeping-lock/route'
import { routeRpcCalls } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

interface TableResp {
  data?: unknown
  error?: unknown
  count?: number | null
}

/** Per-table queue (the last entry repeats) that records every (table, method, args). */
function makeClient(byTable: Record<string, TableResp | TableResp[]>) {
  const queues = new Map<string, TableResp[]>()
  for (const [t, val] of Object.entries(byTable)) queues.set(t, Array.isArray(val) ? [...val] : [val])
  const calls: Array<{ table: string; method: string; args: unknown[] }> = []
  const buildChain = (key: string): unknown =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => {
              const q = queues.get(key)
              resolve(q && q.length > 1 ? q.shift()! : (q?.[0] ?? { data: null, error: null }))
            }
          }
          return (...args: unknown[]) => {
            calls.push({ table: key, method: String(prop), args })
            return buildChain(key)
          }
        },
      },
    )
  const updates = (table: string) => calls.filter((c) => c.table === table && c.method === 'update').map((c) => c.args[0])
  return { calls, updates, from: vi.fn((table: string) => buildChain(table)), rpc: vi.fn(() => buildChain('rpc')) }
}

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/settings`
const OWNER = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
const HAS_DEADLINES = { data: null, count: 5, error: null }
const params = { params: Promise.resolve({ companyId: COMPANY_ID }) }

const STORED = {
  company_id: COMPANY_ID,
  entity_type: 'aktiebolag',
  onboarding_complete: true,
  bank_name: 'Testbanken',
  bankgiro: '991-2346',
  default_our_reference: 'Anna Andersson',
  email: 'faktura@acme.test',
  vat_registered: true,
  vat_number: 'SE556677889901',
  moms_period: 'quarterly',
  accounting_method: 'accrual',
  bookkeeping_locked_through: '2026-06-30',
  reminder_days_level_1: 15,
  reminder_days_level_2: 30,
  reminder_days_level_3: 45,
}

function request(url: string, init: RequestInit & { body?: string } = {}): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
      ...((init.headers as Record<string, string>) ?? {}),
    },
  })
}
const patch = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  request(url, { method: 'PATCH', body: JSON.stringify(body), headers })

function withScopes(scopes: string[]) {
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes,
    mode: 'live',
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  withScopes(['companies:read', 'companies:write'])
})

describe('GET /api/v1/companies/:companyId/settings', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    const res = await getSettings(request(BASE), params)
    expect(res.status).toBe(401)
    expect((await res.json()).error.code).toBe('UNAUTHORIZED')
  })

  it('403 without companies:read', async () => {
    withScopes(['reports:read'])
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    const res = await getSettings(request(BASE), params)
    expect(res.status).toBe(403)
    expect((await res.json()).error.code).toBe('INSUFFICIENT_SCOPE')
  })

  it('returns the resource under public names, unset fields as null', async () => {
    const client = makeClient({ company_members: OWNER, company_settings: { data: STORED } })
    mockServiceClient.mockReturnValue(client)
    const res = await getSettings(request(BASE), params)
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({
      company_id: COMPANY_ID,
      contact_person: 'Anna Andersson',
      bankgiro: '991-2346',
      moms_period: 'quarterly',
      accounting_method: 'accrual',
      bookkeeping_locked_through: '2026-06-30',
      website: null,
    })
    expect(data).not.toHaveProperty('default_our_reference')
    // A literal column list, never '*'.
    const select = client.calls.find((c) => c.table === 'company_settings' && c.method === 'select')
    expect(select?.args[0]).not.toBe('*')
  })

  it("returns Nordea's agreement id (crm#1530)", async () => {
    const withColumn = makeClient({
      company_members: OWNER,
      company_settings: { data: { ...STORED, nordea_signer_id: 'NB10000123456', nordea_agreement_id: 'NB123456' } },
    })
    mockServiceClient.mockReturnValue(withColumn)
    const res = await getSettings(request(BASE), params)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ nordea_signer_id: 'NB10000123456', nordea_agreement_id: 'NB123456' })
  })

  it('carries the document inbox address, and null when the company has none or it cannot be read', async () => {
    vi.stubEnv('RESEND_INBOUND_DOMAIN', 'inbox.example.test')
    try {
      const client = makeClient({ company_members: OWNER, company_settings: { data: STORED }, company_inboxes: { data: { local_part: 'acme-ab-7k2q' } } })
      mockServiceClient.mockReturnValue(client)
      const res = await getSettings(request(BASE), params)
      expect(res.status).toBe(200)
      expect((await res.json()).data.inbox_address).toBe('acme-ab-7k2q@inbox.example.test')
      expect(client.calls.filter((c) => c.table === 'company_inboxes' && c.method === 'eq').map((c) => c.args)).toEqual(
        expect.arrayContaining([['company_id', COMPANY_ID], ['status', 'active']]),
      )

      mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, company_settings: { data: STORED }, company_inboxes: { data: null } }))
      expect((await (await getSettings(request(BASE), params)).json()).data.inbox_address).toBeNull()

      mockServiceClient.mockReturnValue(
        makeClient({ company_members: OWNER, company_settings: { data: STORED }, company_inboxes: { data: null, error: { code: '42501', message: 'denied' } } }),
      )
      const failed = await getSettings(request(BASE), params)
      expect(failed.status).toBe(200)
      expect((await failed.json()).data.inbox_address).toBeNull()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('returns the English fine print (crm#1735)', async () => {
    const english = { invoice_late_fee_text_en: 'Interest is charged on late payments.', invoice_credit_terms_text_en: null }
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: OWNER, company_settings: { data: { ...STORED, invoice_late_fee_text: 'Dröjsmålsränta.', ...english } } }),
    )
    const res = await getSettings(request(BASE), params)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ invoice_late_fee_text: 'Dröjsmålsränta.', ...english })
  })

  it('reads without the small-business exemption switch while its column is not there yet, and still returns every stored setting', async () => {
    const stored = {
      ...STORED,
      nordea_agreement_id: 'NB123456',
      invoice_late_fee_text_en: 'Interest is charged on late payments.',
      invoice_ocr_length_digit: true,
      invoice_send_order: ['email'],
    }
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: OWNER, company_settings: { data: { ...stored, vat_small_business_exemption: true } } }),
    )
    const res = await getSettings(request(BASE), params)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ vat_small_business_exemption: true })

    // Vercel serves the code before CI applies the migration: 42703 on the
    // read with every recent column, on the one without only the newest
    // (invoice_logo_size), on the one without invoice_email_show_logo too, on
    // the one without vat_vmb_forenklad too, on
    // the one without vat_byraanstand too, on the one
    // without income_return_required too, on the one without
    // invoice_email_simple too, on the one without ink3_exempt_through too, on
    // the one without invoice_show_org_number too, on the one without
    // receipt_voucher_series too and on the one without peppol_gln too, then
    // the read without the recent columns.
    const beforeMigration = makeClient({
      company_members: OWNER,
      company_settings: [
        { data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } },
        { data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } },
        { data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } },
        { data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } },
        { data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } },
        { data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } },
        { data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } },
        { data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } },
        { data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } },
        { data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } },
        { data: null, error: { code: '42703', message: 'column company_settings.vat_small_business_exemption does not exist' } },
        { data: stored },
      ],
    })
    mockServiceClient.mockReturnValue(beforeMigration)
    const gap = await getSettings(request(BASE), params)
    expect(gap.status).toBe(200)
    expect((await gap.json()).data).toMatchObject({
      bankgiro: '991-2346',
      nordea_agreement_id: 'NB123456',
      invoice_late_fee_text_en: 'Interest is charged on late payments.',
      invoice_ocr_length_digit: true,
      invoice_send_order: ['email'],
      vat_small_business_exemption: null,
    })
    const selects = beforeMigration.calls.filter((c) => c.table === 'company_settings' && c.method === 'select')
    expect(String(selects[0].args[0])).toContain('vat_small_business_exemption')
    expect(String(selects[0].args[0])).toContain('invoice_logo_size')
    expect(String(selects[1].args[0])).not.toContain('invoice_logo_size')
    expect(String(selects[1].args[0])).toContain('invoice_email_show_logo')
    expect(String(selects[2].args[0])).not.toContain('invoice_email_show_logo')
    expect(String(selects[2].args[0])).toContain('vat_vmb_forenklad')
    expect(String(selects[3].args[0])).not.toContain('vat_vmb_forenklad')
    expect(String(selects[3].args[0])).toContain('vat_byraanstand')
    expect(String(selects[4].args[0])).not.toContain('vat_byraanstand')
    expect(String(selects[4].args[0])).toContain('income_return_required')
    expect(String(selects[5].args[0])).not.toContain('income_return_required')
    expect(String(selects[5].args[0])).toContain('invoice_email_simple')
    expect(String(selects[6].args[0])).not.toContain('invoice_email_simple')
    expect(String(selects[6].args[0])).toContain('ink3_exempt_through')
    expect(String(selects[7].args[0])).not.toContain('ink3_exempt_through')
    expect(String(selects[7].args[0])).toContain('invoice_show_org_number')
    expect(String(selects[8].args[0])).not.toContain('invoice_show_org_number')
    expect(String(selects[8].args[0])).toContain('receipt_voucher_series')
    expect(String(selects[9].args[0])).not.toContain('receipt_voucher_series')
    expect(String(selects[9].args[0])).toContain('peppol_gln')
    expect(String(selects[10].args[0])).not.toContain('peppol_gln')
    // The last read drops the recent columns that are not there yet.
    expect(String(selects[11].args[0])).not.toContain('vat_small_business_exemption')
    for (const column of ['nordea_agreement_id', 'invoice_late_fee_text_en', 'invoice_credit_terms_text_en', 'invoice_ocr_length_digit', 'invoice_send_order']) {
      expect(String(selects[11].args[0])).toContain(column)
    }
  })

  it('a viewer may read', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: { data: { company_id: COMPANY_ID, role: 'viewer' } }, company_settings: { data: STORED } }),
    )
    const res = await getSettings(request(BASE), params)
    expect(res.status).toBe(200)
  })

  it('404 NOT_FOUND when the company has no settings row', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, company_settings: { data: null } }))
    const res = await getSettings(request(BASE), params)
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
  })
})

describe('PATCH /api/v1/companies/:companyId/settings', () => {
  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    const res = await updateSettings(patch(BASE, { bank_name: 'X' }), params)
    expect(res.status).toBe(401)
  })

  it('403 INSUFFICIENT_SCOPE without companies:write', async () => {
    withScopes(['companies:read'])
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    const res = await updateSettings(patch(BASE, { bank_name: 'X' }), params)
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('INSUFFICIENT_SCOPE')
    expect(body.error.details.required_scope).toBe('companies:write')
  })

  it('403 FORBIDDEN for a key whose user is a plain member: settings are owner/admin only', async () => {
    const client = makeClient({
      company_members: { data: { company_id: COMPANY_ID, role: 'member' } },
      company_settings: { data: STORED },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(patch(BASE, { phone: '08-1' }), params)
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('FORBIDDEN')
    expect(body.error.details.required_roles).toEqual(['owner', 'admin'])
    expect(client.updates('company_settings')).toHaveLength(0)
  })

  it('400 without an Idempotency-Key', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    const req = new Request(BASE, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer test-fixture-not-a-real-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ bank_name: 'X' }),
    })
    const res = await updateSettings(req, params)
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('400 for an empty body, an invalid bankgiro, an unknown placeholder, and fields owned by another door', async () => {
    for (const body of [
      {},
      { bankgiro: '991-2345' },
      { invoice_email_texts: { sv: { body: 'Se faktura {faktura_nr}.' } } },
      { default_our_reference: 'Sneaky' },
      { vat_registered: true },
      { bookkeeping_locked_through: '2026-01-31' },
    ]) {
      const client = makeClient({ company_members: OWNER, company_settings: { data: STORED } })
      mockServiceClient.mockReturnValue(client)
      const res = await updateSettings(patch(BASE, body), params)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
      expect(client.updates('company_settings')).toHaveLength(0)
    }
  })

  it('400 SETTINGS_REMINDER_DAYS_ORDER when the thresholds would stop increasing', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, company_settings: { data: STORED } }))
    const res = await updateSettings(patch(BASE, { reminder_days_level_2: 60 }), params)
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('SETTINGS_REMINDER_DAYS_ORDER')
  })

  it('updates, maps contact_person onto default_our_reference and writes payment details through', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [{ data: STORED }, { data: { ...STORED, bankgiro: '5050-1055', default_our_reference: 'Bo Berg' } }],
      deadlines: HAS_DEADLINES,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(patch(BASE, { contact_person: 'Bo Berg', bankgiro: '5050-1055' }), params)
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ company_id: COMPANY_ID, contact_person: 'Bo Berg', bankgiro: '5050-1055' })
    // Only the supplied columns reach PostgREST, under the column name.
    expect(JSON.parse(JSON.stringify(client.updates('company_settings')[0]))).toEqual({
      bankgiro: '5050-1055',
      default_our_reference: 'Bo Berg',
    })
    expect(propagateLegacyPayeeWrite).toHaveBeenCalledTimes(1)
    expect(deadlineMocks.regenerate).not.toHaveBeenCalled()
  })

  it('writes the English fine print and refuses one that is not a string (crm#1735)', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [{ data: STORED }, { data: { ...STORED, invoice_credit_terms_text_en: 'Pay within 30 days.' } }],
      deadlines: HAS_DEADLINES,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(patch(BASE, { invoice_credit_terms_text_en: 'Pay within 30 days.' }), params)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ invoice_credit_terms_text_en: 'Pay within 30 days.' })
    expect(JSON.parse(JSON.stringify(client.updates('company_settings')[0]))).toEqual({
      invoice_credit_terms_text_en: 'Pay within 30 days.',
    })

    const refused = makeClient({ company_members: OWNER, company_settings: { data: STORED } })
    mockServiceClient.mockReturnValue(refused)
    const bad = await updateSettings(patch(BASE, { invoice_late_fee_text_en: 42 }), params)
    expect(bad.status).toBe(400)
    expect((await bad.json()).error.code).toBe('VALIDATION_ERROR')
    expect(refused.updates('company_settings')).toHaveLength(0)
  })

  it('accepts the wider non-legal settings, e.g. invoice copy recipients and toggles', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [{ data: STORED }, { data: { ...STORED, quotes_enabled: false } }],
      deadlines: HAS_DEADLINES,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(
      patch(BASE, { quotes_enabled: false, invoice_email_cc_addresses: ['kopia@acme.test'] }),
      params,
    )
    expect(res.status).toBe(200)
    expect(JSON.parse(JSON.stringify(client.updates('company_settings')[0]))).toEqual({
      quotes_enabled: false,
      invoice_email_cc_addresses: ['kopia@acme.test'],
    })
  })

  it('dry run: the merged resource plus what changes, and nothing written', async () => {
    const client = makeClient({ company_members: OWNER, company_settings: { data: STORED }, deadlines: HAS_DEADLINES })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(patch(`${BASE}?dry_run=true`, { contact_person: 'Bo Berg' }), params)
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    const { data } = await res.json()
    expect(data.dry_run).toBe(true)
    expect(data.preview).toMatchObject({
      contact_person: 'Bo Berg',
      bank_name: 'Testbanken',
      changes: { contact_person: 'Bo Berg' },
      previous: { contact_person: 'Anna Andersson' },
      deadlines_will_regenerate: false,
    })
    expect(client.updates('company_settings')).toHaveLength(0)
    expect(propagateLegacyPayeeWrite).not.toHaveBeenCalled()
  })
})

describe('PATCH /api/v1/companies/:companyId/settings: turning dimensions on', () => {
  // Regression: the codes already on journal lines were registered only when
  // the settings page's toggle called the scan after its own save, so turning
  // dimensions on over the API left the registry without the history's codes.
  const tagged = {
    rpc: { data: null, error: null },
    journal_entries: { data: [{ id: 'entry-1' }], error: null },
    journal_entry_lines: {
      data: [{ id: 'line-1', journal_entry_id: 'entry-1', dimensions: { '1': 'KS01', '6': 'P001' } }],
      error: null,
    },
    dimensions: { data: [{ id: 'dim-1', sie_dim_no: 1 }, { id: 'dim-6', sie_dim_no: 6 }], error: null },
  }

  it('registers the codes already on journal lines and says how many', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [{ data: { ...STORED, dimensions_enabled: false } }, { data: { ...STORED, dimensions_enabled: true } }],
      deadlines: HAS_DEADLINES,
      ...tagged,
      dimension_values: [{ data: [{ dimension_id: 'dim-1', code: 'KS01' }], error: null }, { data: [{ id: 'value-1' }], error: null }],
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(patch(BASE, { dimensions_enabled: true }), params)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dimensions_enabled).toBe(true)
    expect(body.meta.warnings).toEqual([expect.objectContaining({ code: 'DIMENSION_CODES_IMPORTED' })])
    expect(body.meta.warnings[0].message_sv).toMatch(/^1 dimensionskoder/)
    expect(client.rpc).toHaveBeenCalledWith('ensure_company_dimensions', { p_company_id: COMPANY_ID })
    // KS01 is registered already: only P001 is added, archived.
    const upsert = client.calls.find((c) => c.table === 'dimension_values' && c.method === 'upsert')
    expect(upsert?.args[0]).toEqual([
      { company_id: COMPANY_ID, dimension_id: 'dim-6', code: 'P001', name: 'P001', is_active: false },
    ])
  })

  it('keeps the save when the registration fails, and says so', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [{ data: { ...STORED, dimensions_enabled: false } }, { data: { ...STORED, dimensions_enabled: true } }],
      deadlines: HAS_DEADLINES,
      rpc: { data: null, error: null },
      journal_entries: { data: null, error: { message: 'statement timeout', code: '57014' } },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(patch(BASE, { dimensions_enabled: true }), params)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dimensions_enabled).toBe(true)
    expect(body.meta.warnings).toEqual([expect.objectContaining({ code: 'DIMENSION_CODES_IMPORT_FAILED' })])
  })

  it('a dry run says the codes will be registered and neither writes nor scans', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: { data: { ...STORED, dimensions_enabled: false } },
      deadlines: HAS_DEADLINES,
      ...tagged,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(patch(`${BASE}?dry_run=true`, { dimensions_enabled: true }), params)
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data.preview).toMatchObject({ dimensions_enabled: true, dimension_codes_will_import: true })
    expect(routeRpcCalls(client.rpc)).toEqual([])
    expect(client.updates('company_settings')).toHaveLength(0)
  })

  it('does not scan when dimensions were already on', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: { data: { ...STORED, dimensions_enabled: true } },
      deadlines: HAS_DEADLINES,
      ...tagged,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(patch(BASE, { dimensions_enabled: true }), params)
    expect(res.status).toBe(200)
    expect(routeRpcCalls(client.rpc)).toEqual([])
    expect((await res.json()).meta.warnings).toBeUndefined()
  })
})

describe('PATCH /api/v1/companies/:companyId/settings: the vacation-year basis', () => {
  const NO_OPEN_BALANCES = { data: null, count: 0, error: null }

  it('setting the calendar year warns that it needs a kollektivavtal (semesterlagen 2 a §)', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [
        { data: { ...STORED, salary_vacation_year_basis: 'statutory_apr_mar' } },
        { data: { ...STORED, salary_vacation_year_basis: 'calendar' } },
      ],
      employee_vacation_balances: NO_OPEN_BALANCES,
      deadlines: HAS_DEADLINES,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(patch(BASE, { salary_vacation_year_basis: 'calendar' }), params)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.salary_vacation_year_basis).toBe('calendar')
    expect(body.meta.warnings).toEqual([expect.objectContaining({ code: 'VACATION_YEAR_NEEDS_COLLECTIVE_AGREEMENT' })])
    expect(JSON.parse(JSON.stringify(client.updates('company_settings')[0]))).toEqual({
      salary_vacation_year_basis: 'calendar',
    })
  })

  it('the dry run, which a staged MCP change shows, carries the same warning and writes nothing', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: { data: { ...STORED, salary_vacation_year_basis: 'statutory_apr_mar' } },
      employee_vacation_balances: NO_OPEN_BALANCES,
      deadlines: HAS_DEADLINES,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(patch(`${BASE}?dry_run=true`, { salary_vacation_year_basis: 'calendar' }), params)
    expect(res.status).toBe(200)
    const { data, meta } = await res.json()
    expect(data.preview.warnings).toEqual([expect.objectContaining({ code: 'VACATION_YEAR_NEEDS_COLLECTIVE_AGREEMENT' })])
    // Where the write answers it too.
    expect(meta.warnings).toEqual(data.preview.warnings)
    expect(client.updates('company_settings')).toHaveLength(0)
  })

  it('setting the statutory 1 April to 31 March year carries no warning', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [
        { data: { ...STORED, salary_vacation_year_basis: 'calendar' } },
        { data: { ...STORED, salary_vacation_year_basis: 'statutory_apr_mar' } },
      ],
      employee_vacation_balances: NO_OPEN_BALANCES,
      deadlines: HAS_DEADLINES,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateSettings(patch(BASE, { salary_vacation_year_basis: 'statutory_apr_mar' }), params)
    expect(res.status).toBe(200)
    expect((await res.json()).meta.warnings).toBeUndefined()
  })
})

describe('PATCH /api/v1/companies/:companyId/settings/tax-profile', () => {
  const URL_ = `${BASE}/tax-profile`

  it('409 ACCOUNTING_METHOD_CHANGE_MID_YEAR when the current fiscal year has posted verifikat', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: { data: { ...STORED, accounting_method: 'accrual' } },
      fiscal_periods: { data: { id: 'fp-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' } },
      journal_entries: { data: null, count: 12, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateTaxProfile(patch(URL_, { accounting_method: 'cash' }), params)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('ACCOUNTING_METHOD_CHANGE_MID_YEAR')
    expect(body.error.details).toMatchObject({ fiscal_period_id: 'fp-2026', posted_entries: 12 })
    expect(client.updates('company_settings')).toHaveLength(0)
  })

  it('corrects the method mid-year with a stated reason and records it as a correction (PH 187)', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [
        { data: { ...STORED, id: 'settings-1', accounting_method: 'accrual' } },
        { data: { ...STORED, id: 'settings-1', accounting_method: 'cash' } },
      ],
      fiscal_periods: { data: { id: 'fp-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' } },
      journal_entries: [{ data: null, count: 112, error: null }, { data: [], count: 0, error: null }],
      invoices: { data: null, count: 0, error: null },
      supplier_invoices: { data: null, count: 0, error: null },
      deadlines: HAS_DEADLINES,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateTaxProfile(
      patch(URL_, { accounting_method: 'cash', accounting_method_correction_reason: 'Fel metod valdes vid inflyttningen' }),
      params,
    )
    expect(res.status).toBe(200)
    expect((await res.json()).data.accounting_method).toBe('cash')
    // The reason is not a column: the row gets the method, audit_log the why.
    expect(client.updates('company_settings')).toEqual([
      expect.not.objectContaining({ accounting_method_correction_reason: expect.anything() }),
    ])
    expect(auditInsert).toHaveBeenCalledWith(expect.objectContaining({
      action: 'GUARD_BYPASSED',
      table_name: 'company_settings',
      new_state: expect.objectContaining({ guard: 'accounting_method_mid_year', reason: 'Fel metod valdes vid inflyttningen' }),
    }))
  })

  it('409 ACCOUNTING_METHOD_CHANGE_OPEN_INVOICES while an open invoice has no verifikat of its own', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: { data: { ...STORED, accounting_method: 'accrual' } },
      fiscal_periods: { data: { id: 'fp-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' } },
      journal_entries: { data: null, count: 12, error: null },
      invoices: { data: null, count: 3, error: null },
      supplier_invoices: { data: null, count: 0, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateTaxProfile(
      patch(URL_, { accounting_method: 'cash', accounting_method_correction_reason: 'Fel metod valdes vid inflyttningen' }),
      params,
    )
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('ACCOUNTING_METHOD_CHANGE_OPEN_INVOICES')
    expect(client.updates('company_settings')).toHaveLength(0)
    expect(auditInsert).not.toHaveBeenCalled()
  })

  it('400 for a correction reason too short to say anything, and for a reason alone', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    const short = await updateTaxProfile(patch(URL_, { accounting_method: 'cash', accounting_method_correction_reason: 'fel' }), params)
    expect(short.status).toBe(400)
    const alone = await updateTaxProfile(patch(URL_, { accounting_method_correction_reason: 'Fel metod valdes vid inflyttningen' }), params)
    expect(alone.status).toBe(400)
  })

  it('lets the method change while the current fiscal year has no posted verifikat (the onboarding fix)', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [
        { data: { ...STORED, accounting_method: 'accrual' } },
        { data: { ...STORED, accounting_method: 'accrual' } },
        { data: { ...STORED, accounting_method: 'cash' } },
      ],
      fiscal_periods: { data: { id: 'fp-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' } },
      journal_entries: { data: null, count: 0, error: null },
      deadlines: HAS_DEADLINES,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateTaxProfile(patch(URL_, { accounting_method: 'cash' }), params)
    expect(res.status).toBe(200)
  })

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    const res = await updateTaxProfile(patch(URL_, { f_skatt: true }), params)
    expect(res.status).toBe(401)
  })

  it('403 FORBIDDEN for a plain member', async () => {
    const client = makeClient({ company_members: { data: { company_id: COMPANY_ID, role: 'member' } }, company_settings: { data: STORED } })
    mockServiceClient.mockReturnValue(client)
    const res = await updateTaxProfile(patch(URL_, { moms_period: 'monthly' }), params)
    expect(res.status).toBe(403)
    expect(client.updates('company_settings')).toHaveLength(0)
  })

  it('400 for a field outside the tax profile and for an invalid VAT number', async () => {
    for (const body of [{ bankgiro: '991-2346' }, { vat_number: 'SE123' }, {}]) {
      mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, company_settings: { data: STORED } }))
      const res = await updateTaxProfile(patch(URL_, body), params)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    }
  })

  it('refuses what the settings page refuses: a registered company without a VAT number', async () => {
    const client = makeClient({ company_members: OWNER, company_settings: { data: { ...STORED, vat_registered: false, vat_number: null } } })
    mockServiceClient.mockReturnValue(client)
    const res = await updateTaxProfile(patch(URL_, { vat_registered: true, moms_period: 'quarterly' }), params)
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('SETTINGS_VAT_NUMBER_REQUIRED')
    expect(client.updates('company_settings')).toHaveLength(0)
  })

  it('refuses a non-calendar fiscal year for an enskild firma (BFL 3 kap.)', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: OWNER, company_settings: { data: { ...STORED, entity_type: 'enskild_firma' } } }),
    )
    const res = await updateTaxProfile(patch(URL_, { fiscal_year_start_month: 7 }), params)
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('SETTINGS_EF_CALENDAR_YEAR')
  })

  it('saves and regenerates the tax deadlines', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [{ data: STORED }, { data: { ...STORED, moms_period: 'monthly' } }],
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateTaxProfile(patch(URL_, { moms_period: 'monthly' }), params)
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ moms_period: 'monthly', deadlines_regenerated: true })
    expect(deadlineMocks.regenerate).toHaveBeenCalledTimes(1)
    expect(deadlineMocks.regenerate.mock.calls[0][1]).toBe(COMPANY_ID)
  })

  it('switching to kontantmetoden turns deferred invoice booking off in the same write', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [{ data: STORED }, { data: { ...STORED, accounting_method: 'cash' } }],
      deadlines: HAS_DEADLINES,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateTaxProfile(patch(URL_, { accounting_method: 'cash' }), params)
    expect(res.status).toBe(200)
    expect(JSON.parse(JSON.stringify(client.updates('company_settings')[0]))).toEqual({
      accounting_method: 'cash',
      defer_invoice_booking: false,
    })
  })

  it('dry run: previews the regeneration, regenerates nothing and writes nothing', async () => {
    const client = makeClient({ company_members: OWNER, company_settings: { data: STORED } })
    mockServiceClient.mockReturnValue(client)
    const res = await updateTaxProfile(patch(`${URL_}?dry_run=true`, { moms_period: 'monthly' }), params)
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data.preview).toMatchObject({
      moms_period: 'monthly',
      changes: { moms_period: 'monthly' },
      previous: { moms_period: 'quarterly' },
      deadlines_will_regenerate: true,
    })
    expect(client.updates('company_settings')).toHaveLength(0)
    expect(deadlineMocks.regenerate).not.toHaveBeenCalled()
  })
})

describe('PATCH /api/v1/companies/:companyId/settings/bookkeeping-lock', () => {
  const URL_ = `${BASE}/bookkeeping-lock`

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    const res = await updateLock(patch(URL_, { bookkeeping_locked_through: '2026-07-31' }), params)
    expect(res.status).toBe(401)
  })

  it('403 FORBIDDEN for a plain member', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: { data: { company_id: COMPANY_ID, role: 'member' } }, company_settings: { data: STORED } }),
    )
    const res = await updateLock(patch(URL_, { bookkeeping_locked_through: '2026-07-31' }), params)
    expect(res.status).toBe(403)
  })

  it('400 for a malformed date and for an empty body', async () => {
    for (const body of [{ bookkeeping_locked_through: '31/07/2026' }, {}, { auto_lock_period_days: 0 }]) {
      mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
      const res = await updateLock(patch(URL_, body), params)
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
  })

  it('moves the lock forward without a warning', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [{ data: STORED }, { data: { ...STORED, bookkeeping_locked_through: '2026-07-31' } }],
      deadlines: HAS_DEADLINES,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateLock(patch(URL_, { bookkeeping_locked_through: '2026-07-31' }), params)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.bookkeeping_locked_through).toBe('2026-07-31')
    expect(body.meta?.warnings ?? body.warnings ?? []).toEqual([])
    expect(JSON.parse(JSON.stringify(client.updates('company_settings')[0]))).toEqual({
      bookkeeping_locked_through: '2026-07-31',
    })
  })

  it('moving it back is allowed, as on the settings page, and says it reopened dates', async () => {
    const client = makeClient({
      company_members: OWNER,
      // The service reads the stored row, the filing record reads the fiscal
      // year that places a yearly period (filed-VAT check), then the update.
      company_settings: [
        { data: STORED },
        { data: STORED },
        { data: { ...STORED, bookkeeping_locked_through: '2026-03-31' } },
      ],
      deadlines: HAS_DEADLINES,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateLock(patch(URL_, { bookkeeping_locked_through: '2026-03-31' }), params)
    expect(res.status).toBe(200)
    expect(JSON.stringify(await res.json())).toContain('BOOKKEEPING_LOCK_MOVED_BACKWARDS')
  })

  // A filed momsdeklaration period: 2026 Q2 (april-june), filed in august.
  const FILED_Q2 = {
    data: [
      {
        id: 'dl-q2',
        tax_deadline_type: 'moms_quarterly',
        tax_period: '2026-Q2',
        is_completed: true,
        completed_at: '2026-08-12T10:00:00Z',
        status: 'completed',
        notes: null,
        due_date: '2026-08-12',
      },
    ],
    error: null,
  }

  it('409 BOOKKEEPING_LOCK_REOPENS_FILED_VAT when a move would reopen a filed period, naming it', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: { data: { ...STORED, bookkeeping_locked_through: '2026-06-30' } },
      deadlines: FILED_Q2,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateLock(patch(URL_, { bookkeeping_locked_through: '2026-04-30' }), params)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('BOOKKEEPING_LOCK_REOPENS_FILED_VAT')
    expect(JSON.stringify(body.error.details)).toContain('2026-Q2')
    expect(client.updates('company_settings')).toHaveLength(0)
  })

  it('acknowledge_filed_vat_periods lets it through and warns what was reopened', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [
        { data: { ...STORED, bookkeeping_locked_through: '2026-06-30' } },
        { data: { ...STORED, bookkeeping_locked_through: '2026-06-30' } },
        { data: { ...STORED, bookkeeping_locked_through: '2026-04-30' } },
      ],
      deadlines: [FILED_Q2, HAS_DEADLINES],
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateLock(
      patch(URL_, { bookkeeping_locked_through: '2026-04-30', acknowledge_filed_vat_periods: true }),
      params,
    )
    expect(res.status).toBe(200)
    expect(JSON.stringify(await res.json())).toContain('BOOKKEEPING_LOCK_REOPENED_FILED_VAT')
  })

  it('a lock move that stays behind every filed period needs no acknowledgement', async () => {
    const client = makeClient({
      company_members: OWNER,
      company_settings: [
        { data: { ...STORED, bookkeeping_locked_through: '2026-09-30' } },
        { data: { ...STORED, bookkeeping_locked_through: '2026-09-30' } },
        { data: { ...STORED, bookkeeping_locked_through: '2026-07-31' } },
      ],
      deadlines: [FILED_Q2, HAS_DEADLINES],
    })
    mockServiceClient.mockReturnValue(client)
    const res = await updateLock(patch(URL_, { bookkeeping_locked_through: '2026-07-31' }), params)
    expect(res.status).toBe(200)
  })

  it('dry run of removing the lock warns and writes nothing', async () => {
    const client = makeClient({ company_members: OWNER, company_settings: { data: STORED }, deadlines: HAS_DEADLINES })
    mockServiceClient.mockReturnValue(client)
    const res = await updateLock(patch(`${URL_}?dry_run=true`, { bookkeeping_locked_through: null }), params)
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data.preview.bookkeeping_locked_through).toBeNull()
    expect(data.preview.warnings).toEqual([expect.objectContaining({ code: 'BOOKKEEPING_LOCK_MOVED_BACKWARDS' })])
    expect(client.updates('company_settings')).toHaveLength(0)
  })
})
