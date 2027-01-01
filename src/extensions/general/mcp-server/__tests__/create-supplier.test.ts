/**
 * Unit tests for gnubok_create_supplier: registration, risk tier, and
 * input validation (ASVS V2.3, V4.5; ISO A.8.28; CC6.3).
 *
 * The financial identifier checks here guard against the supplier-fraud /
 * BEC risk surface flagged in the PR compliance review: malformed IBAN,
 * BIC, bankgiro, org_number, or VAT number must be rejected before the
 * operation is staged, and an explicit default_payment_terms of 0 must
 * NOT be silently rewritten to 30 days.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { tools } from '../server'
import { TOOL_SCOPE_MAP } from '@/lib/auth/api-keys'
import { OPERATION_RISK_TIERS } from '@/lib/pending-operations/risk-tiers'

vi.mock('@/lib/currency/riksbanken', () => ({
  fetchExchangeRate: vi.fn().mockResolvedValue(11.5),
  convertToSEK: vi.fn(),
}))

const tool = () => tools.find((t) => t.name === 'gnubok_create_supplier')!

describe('gnubok_create_supplier: registration', () => {
  it('is registered with idempotent + non-read-only annotations', () => {
    expect(tool()).toBeDefined()
    expect(tool().annotations.readOnlyHint).toBe(false)
    expect(tool().annotations.idempotentHint).toBe(true)
    expect(tool().annotations.destructiveHint).toBe(false)
  })

  it('declares additionalProperties: false on its inputSchema', () => {
    const schema = tool().inputSchema as { additionalProperties?: boolean }
    expect(schema.additionalProperties).toBe(false)
  })

  it('only requires `name`', () => {
    const schema = tool().inputSchema as { required?: string[] }
    expect(schema.required).toEqual(['name'])
  })

  it('is mapped to suppliers:write scope', () => {
    expect(TOOL_SCOPE_MAP.gnubok_create_supplier).toBe('suppliers:write')
  })

  it('is classified as medium risk (carries payment-routing fields)', () => {
    expect(OPERATION_RISK_TIERS.create_supplier).toBe('medium')
  })

  it('inputSchema constrains name maxLength and supplier_type enum', () => {
    const props = (tool().inputSchema as { properties: Record<string, { maxLength?: number; enum?: string[] }> }).properties
    expect(props.name.maxLength).toBe(255)
    expect(props.supplier_type.enum).toEqual(['swedish_business', 'eu_business', 'non_eu_business'])
  })
})

/**
 * Validation tests below exercise the Zod schema via tool.execute(). All
 * inputs are rejected before any supabase call, so we pass an inert stub.
 */
const noopSupabase = {
  from: vi.fn(() => ({
    insert: vi.fn(() => ({ select: vi.fn(() => ({ single: vi.fn() })) })),
  })),
} as never

describe('gnubok_create_supplier: input validation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects empty name', async () => {
    await expect(
      tool().execute({ name: '   ' }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toThrow(/name/i)
  })

  it('rejects name longer than 255 chars', async () => {
    await expect(
      tool().execute({ name: 'A'.repeat(256) }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toThrow(/name/i)
  })

  it('rejects malformed IBAN', async () => {
    await expect(
      tool().execute({ name: 'Acme', iban: 'NOT-AN-IBAN' }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toThrow(/iban/i)
  })

  it('rejects malformed BIC', async () => {
    await expect(
      tool().execute({ name: 'Acme', bic: 'abc' }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toThrow(/bic/i)
  })

  it('rejects a bank name over 140 characters', async () => {
    await expect(
      tool().execute({ name: 'Acme', bank_name: 'B'.repeat(141) }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toThrow(/bank_name/i)
  })

  it('rejects bankgiro with invalid Luhn check digit', async () => {
    await expect(
      tool().execute({ name: 'Acme', bankgiro: '1234567' }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toThrow(/bankgiro/i)
  })

  // The register's one rule set (CreateSupplierSchema) is the dashboard's
  // and v1's too: a foreign registration number, a VAT number without a VIES
  // prefix (a non-EU supplier's) and any chart account as the default stay
  // accepted, as they always were outside this tool.
  it.each([
    ['org_number', 'DK12345678'],
    ['vat_number', 'GB123456789'],
    ['default_expense_account', '1220'],
  ] as const)('accepts %s %s as the dashboard does', async (field, value) => {
    const result = (await tool().execute(
      { name: 'Acme', [field]: value, dry_run: true },
      'company-1',
      'user-1',
      createRowsMockSupabase({ suppliers: [] }).supabase as never,
    )) as { dry_run?: boolean }
    expect(result.dry_run).toBe(true)
  })

  it('rejects default_payment_terms over 365', async () => {
    await expect(
      tool().execute({ name: 'Acme', default_payment_terms: 999 }, 'company-1', 'user-1', noopSupabase),
    ).rejects.toThrow(/default_payment_terms/i)
  })

  // vat_number is optional for every supplier type, including eu_business: an
  // EU supplier below its national registration threshold has none, and nothing
  // downstream needs one (reverse charge keys off supplier_type).
  it('accepts supplier_type eu_business without a vat_number', async () => {
    const result = await tool().execute(
      { name: 'Kleinanbieter GmbH', supplier_type: 'eu_business', dry_run: true },
      'company-1',
      'user-1',
      noopSupabase,
    ) as { preview?: { supplier_type?: string; vat_number?: string }; dry_run?: boolean }
    expect(result.dry_run).toBe(true)
    expect(result.preview?.supplier_type).toBe('eu_business')
    expect(result.preview?.vat_number ?? null).toBeNull()
  })
})

/**
 * The remaining cases verify the *happy path* doesn't accidentally drop or
 * mutate caller intent. We use dry_run so no DB write is attempted; the
 * staging helper still receives the validated params.
 */
describe('gnubok_create_supplier: staging behaviour', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('preserves default_payment_terms=0 (due-on-receipt)', async () => {
    const result = await tool().execute(
      { name: 'SameDay AB', default_payment_terms: 0, dry_run: true },
      'company-1',
      'user-1',
      noopSupabase,
    ) as { preview?: { default_payment_terms?: number }; dry_run?: boolean }
    expect(result.dry_run).toBe(true)
    expect(result.preview?.default_payment_terms).toBe(0)
  })

  it('defaults missing default_payment_terms to 30', async () => {
    const result = await tool().execute(
      { name: 'Acme AB', dry_run: true },
      'company-1',
      'user-1',
      noopSupabase,
    ) as { preview?: { default_payment_terms?: number } }
    expect(result.preview?.default_payment_terms).toBe(30)
  })

  it('defaults supplier_type to swedish_business', async () => {
    const result = await tool().execute(
      { name: 'Acme AB', dry_run: true },
      'company-1',
      'user-1',
      noopSupabase,
    ) as { preview?: { supplier_type?: string } }
    expect(result.preview?.supplier_type).toBe('swedish_business')
  })

  it('accepts a valid IBAN + BIC + bankgiro', async () => {
    const result = await tool().execute(
      {
        name: 'Acme AB',
        iban: 'SE3550000000054910000003',
        bic: 'NDEASESS',
        bankgiro: '5050-1055',
        dry_run: true,
      },
      'company-1',
      'user-1',
      noopSupabase,
    ) as { preview?: { iban?: string; bic?: string; bankgiro?: string }; dry_run?: boolean }
    expect(result.dry_run).toBe(true)
    expect(result.preview?.iban).toBe('SE3550000000054910000003')
    expect(result.preview?.bic).toBe('NDEASESS')
    expect(result.preview?.bankgiro).toBe('5050-1055')
  })

  it('stages the bank name of a foreign supplier, trimmed, beside its IBAN and BIC', async () => {
    const schema = tool().inputSchema as { properties: Record<string, { type?: string; maxLength?: number }> }
    expect(schema.properties.bank_name).toMatchObject({ type: 'string', maxLength: 140 })

    const result = await tool().execute(
      {
        name: 'Muster GmbH',
        supplier_type: 'eu_business',
        country: 'DE',
        iban: 'DE89370400440532013000',
        bic: 'COBADEFFXXX',
        bank_name: ' Commerzbank AG ',
        dry_run: true,
      },
      'company-1',
      'user-1',
      noopSupabase,
    ) as { preview?: { bank_name?: string | null }; dry_run?: boolean }
    expect(result.dry_run).toBe(true)
    expect(result.preview?.bank_name).toBe('Commerzbank AG')
  })
})

describe('gnubok_create_supplier: one card per org number', () => {
  const card = (over: Record<string, unknown> = {}) => ({
    id: 'card-1',
    company_id: 'company-1',
    name: 'Testbrand AB',
    org_number: '5566778899',
    archived_at: null,
    ...over,
  })
  const args = { name: 'Testbrand Norr', org_number: '556677-8899' }
  const refusal = { code: 'SUPPLIER_DUPLICATE_ORG_NUMBER', details: { existing_supplier: { id: 'card-1', name: 'Testbrand AB' } } }

  function register(...suppliers: Record<string, unknown>[]) {
    const proposals: Record<string, unknown>[] = []
    const { supabase } = createRowsMockSupabase({ suppliers, pending_operations: proposals, idempotency_keys: [] })
    const run = (more: Record<string, unknown> = {}) =>
      tool().execute({ ...args, ...more }, 'company-1', 'user-1', supabase as never, { type: 'api_key' } as never)
    return { suppliers, proposals, run }
  }

  it('refuses a number an active card holds, names the card and stages nothing', async () => {
    const { proposals, run } = register(card())
    await expect(run()).rejects.toMatchObject(refusal)
    await expect(run({ dry_run: true })).rejects.toMatchObject(refusal)
    expect(proposals).toEqual([])
  })

  it("stages a second card on the user's word, with the first one named for the approver", async () => {
    const { proposals, run } = register(card())
    await expect(run({ allow_duplicate: true })).resolves.toMatchObject({ staged: true })
    expect(proposals).toHaveLength(1)
    expect(proposals[0]).toMatchObject({
      operation_type: 'create_supplier',
      params: { name: 'Testbrand Norr', org_number: '5566778899', allow_duplicate: true },
      preview_data: { compliance_warning: expect.stringContaining('Testbrand AB finns redan') },
    })
  })

  it('does not name the card to a key that may not read suppliers', async () => {
    const { proposals, run } = register(card())
    const writeOnly = { __keyScopes: ['suppliers:write'] }
    const refused = await run(writeOnly).catch((error: unknown) => error as { code?: string; details?: unknown })
    expect(refused).toMatchObject({ code: 'SUPPLIER_DUPLICATE_ORG_NUMBER', details: { field: 'org_number' } })
    expect((refused as { details?: unknown }).details).not.toHaveProperty('existing_supplier')

    const staged = await run({ ...writeOnly, allow_duplicate: true })
    expect(JSON.stringify(staged)).not.toMatch(/Testbrand AB|card-1/)
    expect(proposals[0]).toMatchObject({ preview_data: { compliance_warning: expect.stringContaining('En annan leverantör finns redan') } })
    expect(proposals[0].params).not.toHaveProperty('__keyScopes')

    await expect(run({ __keyScopes: ['suppliers:read', 'suppliers:write'] })).rejects.toMatchObject(refusal)
  })

  it('says nothing and stores no flag when no active card holds the number', async () => {
    const { proposals, run } = register(card({ archived_at: '2026-12-01T10:00:00Z' }))
    await run()
    expect(proposals[0].params).not.toHaveProperty('allow_duplicate')
    expect(proposals[0].preview_data).not.toHaveProperty('compliance_warning')
  })

  it('answers a keyed retry with the first answer, though the card its approval made now holds the number', async () => {
    const { suppliers, proposals, run } = register()
    const first = (await run({ idempotency_key: 'key-1' })) as { operation_id?: string }
    suppliers.push(card())

    await expect(run({ idempotency_key: 'key-1' })).resolves.toMatchObject({
      idempotency_replay: true,
      operation_id: first.operation_id,
      preview: { name: 'Testbrand Norr' },
    })
    // Without that first answer the refusal stands.
    await expect(run({ idempotency_key: 'key-2' })).rejects.toMatchObject(refusal)
    expect(proposals).toHaveLength(1)
  })
})
