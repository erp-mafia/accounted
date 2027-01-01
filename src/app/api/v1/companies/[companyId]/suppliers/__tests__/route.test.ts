/**
 * Integration tests for the v1 suppliers vertical (Phase 4 PR-1).
 *
 * Mirrors the customers test pattern: a Proxy-backed Supabase mock returns
 * whatever the route awaits, keyed by table name. Each suite focuses on
 * outcome (status / body shape) rather than query mechanics: the wrapper
 * already validates auth, scope, idempotency, and dry-run resolution.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      `suppliers route tests require NODE_ENV=test (got ${process.env.NODE_ENV ?? 'undefined'})`,
    )
  }
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return {
    ...actual,
    validateApiKey: vi.fn(),
    createServiceClientNoCookies: vi.fn(),
  }
})

vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})

const expandParty = vi.fn()
vi.mock('@/lib/parties/party-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/parties/party-api')>('@/lib/parties/party-api')
  return { ...actual, expandParty: (...args: unknown[]) => expandParty(...args) }
})

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { GET as listSuppliers, POST as createSupplier } from '../route'
import {
  GET as getSupplier,
  PATCH as updateSupplier,
  DELETE as deleteSupplier,
} from '../[id]/route'
import { POST as bulkCreateSuppliers } from '../bulk-create/route'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

interface TableResp {
  data?: unknown
  error?: unknown
  count?: number | null
}

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SUPPLIER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const USER_ID = 'user-1'

function makeRequest(url: string, init?: RequestInit): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': 'b1aaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ...(init?.headers ?? {}),
    },
  })
}

function companyParams(companyId: string) {
  return { params: Promise.resolve({ companyId }) }
}

function detailParams(companyId: string, id: string) {
  return { params: Promise.resolve({ companyId, id }) }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: USER_ID,
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['suppliers:read', 'suppliers:write'],
    mode: 'live',
  })
})

const SAMPLE_SUPPLIER = {
  id: SUPPLIER_ID,
  name: 'Office Depot AB',
  supplier_type: 'swedish_business',
  email: 'invoices@officedepot.test',
  phone: null,
  address_line1: null,
  address_line2: null,
  postal_code: null,
  city: null,
  country: 'SE',
  org_number: 'TEST-0000-0001',
  vat_number: 'SETEST00000001',
  bankgiro: '123-4567',
  plusgiro: null,
  bank_account: null,
  iban: null,
  bic: null,
  bank_name: null,
  default_expense_account: '5410',
  default_payment_terms: 30,
  default_currency: 'SEK',
  notes: null,
  archived_at: null,
  created_at: '2026-04-12T08:30:00Z',
  updated_at: '2026-04-30T11:22:09Z',
}

/** A client whose supplier register holds these cards, for a create that reads it first. */
function registerOf(suppliers: Record<string, unknown>[], options?: Parameters<typeof createRowsMockSupabase>[2]) {
  return createRowsMockSupabase(
    { company_members: [{ company_id: COMPANY_ID, user_id: USER_ID, role: 'owner' }], suppliers },
    [],
    options,
  )
}

describe('GET /api/v1/companies/:companyId/suppliers', () => {
  it('returns paginated suppliers, excluding archived by default', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: [SAMPLE_SUPPLIER], error: null },
      }).supabase,
    )

    const res = await listSuppliers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers`),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toHaveLength(1)
    expect(body.data[0].name).toBe('Office Depot AB')
    expect(body.data[0].default_currency).toBe('SEK')
  })

  it('rejects unknown filter values with 400 VALIDATION_ERROR', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: [], error: null },
      }).supabase,
    )
    const res = await listSuppliers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers?supplier_type=individual`),
      companyParams(COMPANY_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
  })
})

describe('GET /api/v1/companies/:companyId/suppliers/:id', () => {
  it('returns the supplier when found', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: SAMPLE_SUPPLIER, error: null },
      }).supabase,
    )

    const res = await getSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}`),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.id).toBe(SUPPLIER_ID)
  })

  it('returns 404 NOT_FOUND when missing', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: null, error: null },
      }).supabase,
    )

    const res = await getSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}`),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
  })

  it('rejects a non-UUID id with 400 VALIDATION_ERROR', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )
    const res = await getSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/not-a-uuid`),
      detailParams(COMPANY_ID, 'not-a-uuid'),
    )
    expect(res.status).toBe(400)
  })
})

describe('GET /api/v1/companies/:companyId/suppliers/:id?expand=party', () => {
  it('embeds the party behind the supplier on request, and leaves it out otherwise', async () => {
    const party = { id: 'p-1', display_name: 'Office Depot AB', org_number: '5566778899', registry: { status: { label: 'Verksamt', active: true } } }
    expandParty.mockResolvedValue(party)
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: { ...SAMPLE_SUPPLIER, party_id: 'p-1' }, error: null },
      }).supabase,
    )
    const withParty = await getSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}?expand=party`),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )
    expect(withParty.status).toBe(200)
    const body = await withParty.json()
    expect(body.data.party_id).toBe('p-1')
    expect(body.data.party).toEqual(party)
    expect(expandParty).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, 'p-1')

    expandParty.mockClear()
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: { ...SAMPLE_SUPPLIER, party_id: 'p-1' }, error: null },
      }).supabase,
    )
    const plain = await getSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}`),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )
    const plainBody = await plain.json()
    expect(plainBody.data.party).toBeUndefined()
    expect(expandParty).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/companies/:companyId/suppliers', () => {
  it('creates a supplier (happy path)', async () => {
    mockServiceClient.mockReturnValue(registerOf([]).supabase)

    const res = await createSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'Office Depot AB',
          supplier_type: 'swedish_business',
          org_number: 'TEST-0000-0001',
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data.name).toBe('Office Depot AB')
    expect(body.meta).not.toHaveProperty('warnings')
  })

  it('stores and returns the bank name of a supplier paid abroad', async () => {
    const stored = { ...SAMPLE_SUPPLIER, supplier_type: 'eu_business', country: 'DE', iban: 'DE89370400440532013000', bic: 'COBADEFFXXX', bank_name: 'Commerzbank AG' }
    const client = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      suppliers: { data: stored, error: null },
      idempotency_keys: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(client.supabase)

    const res = await createSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'Muster GmbH',
          supplier_type: 'eu_business',
          country: 'DE',
          iban: 'DE89370400440532013000',
          bic: 'COBADEFFXXX',
          bank_name: '  Commerzbank AG ',
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    expect(client.findCall('suppliers', 'insert')?.[0]).toMatchObject({ bank_name: 'Commerzbank AG' })
    expect((await res.json()).data.bank_name).toBe('Commerzbank AG')
  })

  it('returns 400 VALIDATION_ERROR for a bank name over 140 characters', async () => {
    const client = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      idempotency_keys: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(client.supabase)

    const res = await createSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Muster GmbH', bank_name: 'B'.repeat(141) }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
    expect(client.findCall('suppliers', 'insert')).toBeUndefined()
  })

  it('creates one beside an active supplier with the same org number, and warns by its id and name', async () => {
    const client = registerOf([{ ...SAMPLE_SUPPLIER, company_id: COMPANY_ID }])
    mockServiceClient.mockReturnValue(client.supabase)

    const res = await createSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'Office Depot Norr',
          supplier_type: 'swedish_business',
          org_number: 'TEST-0000-0001',
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(201)
    expect(client.findCalls('suppliers', 'insert')).toHaveLength(1)
    const body = await res.json()
    expect(body.meta.warnings).toEqual([
      expect.objectContaining({
        code: 'SUPPLIER_DUPLICATE_ORG_NUMBER',
        details: { existing_supplier: { id: SUPPLIER_ID, name: 'Office Depot AB' } },
      }),
    ])
    // GDPR Art.5(1)(c) defense-in-depth: the warning never echoes the value back.
    expect(JSON.stringify(body.meta)).not.toContain('TEST-0000-0001')
  })

  it('returns a dry-run preview without committing when ?dry_run=true', async () => {
    const client = registerOf([])
    mockServiceClient.mockReturnValue(client.supabase)

    const res = await createSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers?dry_run=true`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'Office Depot AB',
          supplier_type: 'swedish_business',
          org_number: 'TEST-0000-0001',
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('X-Dry-Run')).toBe('true')
    // The register is read for the org number; nothing is inserted.
    expect(client.findCall('suppliers', 'insert')).toBeUndefined()
  })

  it('returns 400 when Idempotency-Key is missing', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )

    const req = new Request(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: JSON.stringify({ name: 'X', supplier_type: 'swedish_business' }),
    })

    const res = await createSupplier(req, companyParams(COMPANY_ID))
    expect(res.status).toBe(400)
  })
})

describe('PATCH /api/v1/companies/:companyId/suppliers/:id', () => {
  it('updates an existing supplier', async () => {
    const updated = { ...SAMPLE_SUPPLIER, default_payment_terms: 14 }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: updated, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await updateSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ default_payment_terms: 14 }),
      }),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.default_payment_terms).toBe(14)
  })

  it('returns 400 VALIDATION_ERROR for an empty body', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )

    const res = await updateSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({}),
      }),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )

    expect(res.status).toBe(400)
  })

  it('refuses to edit identifying fields on an archived supplier (BFL 7 kap)', async () => {
    const archived = { ...SAMPLE_SUPPLIER, archived_at: '2026-01-01T00:00:00Z' }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: { data: archived, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )
    const res = await updateSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Renamed AB' }),
      }),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('VALIDATION_ERROR')
    expect(body.error.details.field).toBe('archived_at')
    expect(body.error.details.archived_at).toBe('2026-01-01T00:00:00Z')
  })

  it('allows un-archive (archived_at: null) on an archived supplier', async () => {
    const archived = { ...SAMPLE_SUPPLIER, archived_at: '2026-01-01T00:00:00Z' }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        // Queue: pre-flight fetch (archived) → final update select (un-archived)
        suppliers: [
          { data: archived, error: null },
          { data: { ...archived, archived_at: null }, error: null },
        ],
        idempotency_keys: { data: null, error: null },
      } as Record<string, TableResp | TableResp[]>).supabase,
    )
    const res = await updateSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ archived_at: null }),
      }),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.archived_at).toBeNull()
  })

  it('allows non-identifying field edits (notes) on an archived supplier', async () => {
    // BFL 7 kap protects räkenskapsinformation: internal notes are not
    // referenced by any verifikation, so they remain editable.
    const archived = { ...SAMPLE_SUPPLIER, archived_at: '2026-01-01T00:00:00Z' }
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        suppliers: [
          { data: archived, error: null },
          { data: { ...archived, notes: 'Updated internal note' }, error: null },
        ],
        idempotency_keys: { data: null, error: null },
      } as Record<string, TableResp | TableResp[]>).supabase,
    )
    const res = await updateSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}`, {
        method: 'PATCH',
        body: JSON.stringify({ notes: 'Updated internal note' }),
      }),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.notes).toBe('Updated internal note')
  })
})

describe('DELETE /api/v1/companies/:companyId/suppliers/:id', () => {
  it('archives a supplier with no open invoices (204)', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: null, error: null, count: 0 },
        suppliers: { data: { id: SUPPLIER_ID }, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await deleteSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}`, {
        method: 'DELETE',
      }),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )

    expect(res.status).toBe(204)
  })

  it('refuses to archive when open invoices exist (409 SUPPLIER_HAS_INVOICES)', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: null, error: null, count: 3 },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await deleteSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}`, {
        method: 'DELETE',
      }),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )

    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('SUPPLIER_HAS_INVOICES')
    expect(body.error.details.open_invoice_count).toBe(3)
  })

  // The rule moved to lib/suppliers/archive-supplier.ts (crm#1796); the
  // door keeps its envelope: NOT_FOUND, and a dry run that names the record id.
  it('answers 404 NOT_FOUND for a supplier the company does not have', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
        supplier_invoices: { data: null, error: null, count: 0 },
        suppliers: { data: null, error: null },
        idempotency_keys: { data: null, error: null },
      }).supabase,
    )

    const res = await deleteSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}`, {
        method: 'DELETE',
      }),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )

    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_FOUND')
    expect(body.error.details.resource).toBe('supplier')
  })

  it('dry run previews the record as archived and writes nothing', async () => {
    const mock = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      supplier_invoices: { data: null, error: null, count: 0 },
      suppliers: { data: SAMPLE_SUPPLIER, error: null },
      idempotency_keys: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(mock.supabase)

    const res = await deleteSupplier(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/${SUPPLIER_ID}?dry_run=true`, {
        method: 'DELETE',
      }),
      detailParams(COMPANY_ID, SUPPLIER_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview.id).toBe(SUPPLIER_ID)
    expect(body.data.preview.supplier_id).toBeUndefined()
    expect(typeof body.data.preview.archived_at).toBe('string')
    expect(mock.findCall('suppliers', 'update')).toBeUndefined()
  })
})

describe('POST /api/v1/companies/:companyId/suppliers/bulk-create', () => {
  it('partial-success: returns per-item ok/error rows', async () => {
    mockServiceClient.mockReturnValue(
      registerOf([], {
        answerWrite: ({ row }) =>
          (row as { name?: string }).name === 'B' ? { error: { code: '23514', message: 'violates check constraint' } } : undefined,
      }).supabase,
    )

    const res = await bulkCreateSuppliers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/bulk-create`, {
        method: 'POST',
        body: JSON.stringify({
          suppliers: [
            { name: 'A', supplier_type: 'swedish_business' },
            { name: 'B', supplier_type: 'swedish_business' },
          ],
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.summary).toEqual({ total: 2, succeeded: 1, failed: 1 })
    expect(body.data.results[1].error).toMatchObject({ code: 'SUPPLIER_CREATE_FAILED', details: { pg_code: '23514' } })
  })

  it('creates an item whose org number a supplier has already, in the register or earlier in the batch, and warns on it', async () => {
    const batch = JSON.stringify({
      suppliers: [
        { name: 'Office Depot Norr', supplier_type: 'swedish_business', org_number: 'TEST-0000-0001' },
        { name: 'Elnät AB', supplier_type: 'swedish_business', org_number: '556677-8899' },
        { name: 'Elnät Syd AB', supplier_type: 'swedish_business', org_number: '5566778899' },
      ],
    })
    const send = async (query = '') => {
      const client = registerOf([{ ...SAMPLE_SUPPLIER, company_id: COMPANY_ID }])
      mockServiceClient.mockReturnValue(client.supabase)
      const res = await bulkCreateSuppliers(
        makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/bulk-create${query}`, { method: 'POST', body: batch }),
        companyParams(COMPANY_ID),
      )
      expect(res.status).toBe(200)
      const { data } = await res.json()
      return { results: (data.preview ?? data).results as { ok: boolean; warnings?: unknown }[], client }
    }
    const warning = (name: string) => [
      expect.objectContaining({ code: 'SUPPLIER_DUPLICATE_ORG_NUMBER', details: { existing_supplier: expect.objectContaining({ name }) } }),
    ]

    const { results, client } = await send()
    expect(results.map((item) => item.ok)).toEqual([true, true, true])
    expect(results.map((item) => item.warnings)).toEqual([warning('Office Depot AB'), undefined, warning('Elnät AB')])
    expect(client.findCalls('suppliers', 'insert')).toHaveLength(3)

    // A dry run compares each item with the register only.
    const dry = await send('?dry_run=true')
    expect(dry.results.map((item) => item.warnings)).toEqual([warning('Office Depot AB'), undefined, undefined])
    expect(dry.client.findCall('suppliers', 'insert')).toBeUndefined()

    // A key that may not read suppliers is not told which one it is.
    mockValidate.mockResolvedValue({ userId: USER_ID, companyId: COMPANY_ID, apiKeyId: 'ak_1', apiKeyName: 'CI key', scopes: ['suppliers:write'], mode: 'live' })
    const [unnamed] = (await send()).results
    expect(unnamed.warnings).toEqual([expect.objectContaining({ code: 'SUPPLIER_DUPLICATE_ORG_NUMBER' })])
    expect(JSON.stringify(unnamed.warnings)).not.toMatch(/Office Depot|existing_supplier/)
  })

  it('inserts each item through createSupplier: the payee fields kept, an empty field stored as null', async () => {
    // The loop used to insert its own copy, which dropped clearing_number and
    // account_number (a supplier paid by Swedish bank account lost its payee)
    // and stored '' for an empty field.
    const client = createTableMockSupabase({
      company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      suppliers: { data: SAMPLE_SUPPLIER, error: null },
    })
    mockServiceClient.mockReturnValue(client.supabase)

    const res = await bulkCreateSuppliers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/bulk-create`, {
        method: 'POST',
        body: JSON.stringify({
          suppliers: [{ name: 'Elnät AB', supplier_type: 'swedish_business', clearing_number: '8327', account_number: '9123456', email: '' }],
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(200)
    expect(client.findCall('suppliers', 'insert')?.[0]).toMatchObject({
      name: 'Elnät AB',
      clearing_number: '8327',
      account_number: '9123456',
      email: null,
      default_payment_terms: 30,
      company_id: COMPANY_ID,
    })
  })

  it('rejects all_or_nothing: true with 501 NOT_IMPLEMENTED', async () => {
    mockServiceClient.mockReturnValue(
      createTableMockSupabase({
        company_members: { data: { company_id: COMPANY_ID, role: 'owner' }, error: null },
      }).supabase,
    )

    const res = await bulkCreateSuppliers(
      makeRequest(`https://x.test/api/v1/companies/${COMPANY_ID}/suppliers/bulk-create`, {
        method: 'POST',
        body: JSON.stringify({
          suppliers: [{ name: 'A', supplier_type: 'swedish_business' }],
          all_or_nothing: true,
        }),
      }),
      companyParams(COMPANY_ID),
    )

    expect(res.status).toBe(501)
    const body = await res.json()
    expect(body.error.code).toBe('NOT_IMPLEMENTED')
  })
})
