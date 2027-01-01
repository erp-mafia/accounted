/**
 * The supplier register's one rule set (CreateSupplierSchema) and its one
 * insert (createSupplier), shared by the dashboard, v1 and the approval of an
 * agent's staged gnubok_create_supplier.
 *
 * Moved here from the agent path's own CreateSupplierParamsSchema, deleted
 * with this change: its org-number key, its optional VAT number and its
 * payment-routing checks are the register's rules now, for every door.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, createRowsMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { eventBus } from '@/lib/events'
import { CreateSupplierSchema, UpdateSupplierSchema } from '@/lib/api/schemas'
import { generateReverseChargePurchaseLines, reverseChargeKindForSupplierType } from '@/lib/bookkeeping/vat-entries'
import { createSupplier } from '../create-supplier'

const parse = (input: Record<string, unknown>) => CreateSupplierSchema.parse({ name: 'Testbrand AB', ...input })

describe('CreateSupplierSchema: the register rules every door applies', () => {
  // #2391: every door stores the same 10-digit key.
  it('stores the 10-digit key for every accepted spelling of a Swedish org number', () => {
    for (const typed of ['556677-8899', '5566778899', '165566778899', ' 556677-8899 ']) {
      expect(parse({ org_number: typed }).org_number, typed).toBe('5566778899')
    }
  })

  it("keeps a foreign supplier's home-registry number as sent", () => {
    expect(parse({ supplier_type: 'eu_business', org_number: 'DK12345678' }).org_number).toBe('DK12345678')
  })

  it('accepts an EU supplier with no VAT number (below its national threshold)', () => {
    const parsed = parse({ name: 'Kleinanbieter GmbH', supplier_type: 'eu_business', country: 'DE' })
    expect(parsed.vat_number).toBeUndefined()
  })

  it('refuses a bankgiro whose Luhn check digit is wrong, and accepts a valid one', () => {
    expect(() => parse({ bankgiro: '123-4568' })).toThrow(/Bankgiro/)
    expect(parse({ bankgiro: '5050-1055' }).bankgiro).toBe('5050-1055')
  })

  it.each([
    ['plusgiro', 'abc', /Plusgiro/],
    ['iban', 'SE12', /IBAN/],
    ['bic', 'NOTABIC!', /BIC/],
  ] as const)('refuses a %s that cannot route a payment', (field, value, message) => {
    expect(() => parse({ [field]: value })).toThrow(message)
  })

  it('lets an empty payment field through, as "not set" on create and "clear it" on update', () => {
    expect(parse({ bankgiro: '', iban: '  ' }).bankgiro).toBe('')
  })

  it('needs no supplier type: the service defaults it', () => {
    expect(parse({}).supplier_type).toBeUndefined()
  })

  it('trims a bank name, reads a blank or null one as not set, and refuses one over 140 characters', () => {
    expect(parse({ bank_name: '  Deutsche Bank AG  ' }).bank_name).toBe('Deutsche Bank AG')
    expect(parse({ bank_name: '   ' }).bank_name).toBeUndefined()
    expect(parse({ bank_name: null }).bank_name).toBeNull()
    expect(parse({ bank_name: 'B'.repeat(140) }).bank_name).toHaveLength(140)
    expect(() => parse({ bank_name: 'B'.repeat(141) })).toThrow()
  })

  it('clears a bank name on update with an empty string, and holds the same limit', () => {
    expect(UpdateSupplierSchema.parse({ bank_name: '' }).bank_name).toBeNull()
    expect(UpdateSupplierSchema.parse({ bank_name: ' Nordea Bank Abp ' }).bank_name).toBe('Nordea Bank Abp')
    expect(UpdateSupplierSchema.parse({}).bank_name).toBeUndefined()
    expect(() => UpdateSupplierSchema.parse({ bank_name: 'B'.repeat(141) })).toThrow()
  })
})

describe('reverse charge does not consume supplier.vat_number', () => {
  // Omvänd betalningsskyldighet on an EU purchase follows supplier_type and
  // the invoice's reverse_charge flag, never the supplier's VAT number.
  it('books EU service purchase basis lines from supplier_type alone', () => {
    const parsed = parse({ name: 'Kleinanbieter GmbH', supplier_type: 'eu_business' })
    const lines = generateReverseChargePurchaseLines({ base: 1000, kind: reverseChargeKindForSupplierType(parsed.supplier_type!) })
    expect(lines.map((l) => l.account_number)).toEqual(['2645', '2614', '4535', '4598'])
  })
})

describe('createSupplier', () => {
  const { supabase, enqueue, reset, findCall } = createQueuedMockSupabase()
  const ctx = { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: createLogger('test') }

  beforeEach(() => {
    reset()
    eventBus.clear()
  })

  it('inserts the register defaults, the clearing and account number included', async () => {
    enqueue({ data: { id: 'sup-1', name: 'Testbrand AB' } })
    const created = vi.fn()
    eventBus.on('supplier.created', created)

    const outcome = await createSupplier(ctx, parse({ clearing_number: '8327', account_number: '9123456', bankgiro: '', email: '' }))

    expect(outcome).toMatchObject({ ok: true, created: true, data: { id: 'sup-1' } })
    expect(findCall('suppliers', 'insert')?.[0]).toMatchObject({
      user_id: 'user-1',
      company_id: 'company-1',
      supplier_type: 'swedish_business',
      country: 'SE',
      default_payment_terms: 30,
      default_currency: 'SEK',
      clearing_number: '8327',
      account_number: '9123456',
      // An empty field is "not set": null, never ''.
      bankgiro: null,
      email: null,
    })
    expect(created).toHaveBeenCalledWith(
      expect.objectContaining({ supplier: expect.objectContaining({ id: 'sup-1', company_id: 'company-1' }) }),
    )
  })

  it('stores the bank name trimmed beside the IBAN and BIC, and null when none is given', async () => {
    enqueue({ data: { id: 'sup-1' } })
    await createSupplier(
      ctx,
      parse({ supplier_type: 'eu_business', country: 'DE', iban: 'DE89370400440532013000', bic: 'COBADEFFXXX', bank_name: ' Commerzbank AG ' }),
    )
    expect(findCall('suppliers', 'insert')?.[0]).toMatchObject({ iban: 'DE89370400440532013000', bic: 'COBADEFFXXX', bank_name: 'Commerzbank AG' })

    reset()
    enqueue({ data: { id: 'sup-2' } })
    await createSupplier(ctx, parse({ bank_name: '' }))
    expect(findCall('suppliers', 'insert')?.[0]).toMatchObject({ bank_name: null })
  })

  it('stores a default dimension bag only when it has codes (accounted#144)', async () => {
    enqueue({ data: { dimensions_enabled: false } })
    enqueue({ data: { id: 'sup-1' } })
    await createSupplier(ctx, parse({ default_dimensions: { '1': ' FAST01 ' } }))
    expect(findCall('suppliers', 'insert')?.[0]).toMatchObject({ default_dimensions: { '1': 'FAST01' } })

    // No codes: the row names no default_dimensions, so it inserts the same
    // row before and after the migration that adds the column.
    reset()
    enqueue({ data: { id: 'sup-2' } })
    await createSupplier(ctx, parse({ default_dimensions: {} }))
    expect(findCall('suppliers', 'insert')?.[0]).not.toHaveProperty('default_dimensions')
  })

  it('refuses a default the registry does not have, on the dry run too, before anything is written', async () => {
    enqueue({ data: { dimensions_enabled: true } })
    enqueue({ data: [] })
    const outcome = await createSupplier(ctx, parse({ default_dimensions: { '9': 'X1' } }), { dryRun: true })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'DIMENSION_VALIDATION_FAILED',
      details: { issues: [{ sie_dim_no: '9', reason: 'unknown_dimension' }] },
    })
    expect(findCall('suppliers', 'insert')).toBeUndefined()
  })

  it('creates a supplier without a default while the column is not there yet', async () => {
    enqueue({ data: null, error: { code: '42703', message: 'column suppliers.default_dimensions does not exist' } })
    enqueue({ data: { id: 'sup-1', name: 'Testbrand AB' } })
    const outcome = await createSupplier(ctx, parse({}))
    expect(outcome).toMatchObject({ ok: true, data: { id: 'sup-1', default_dimensions: {} } })
  })

  it('previews the row on a dry run and writes nothing', async () => {
    const outcome = await createSupplier(ctx, parse({ default_payment_terms: 0 }), { dryRun: true })

    expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { name: 'Testbrand AB', default_payment_terms: 0 } })
    expect(findCall('suppliers', 'insert')).toBeUndefined()
  })
})

describe('createSupplier: one active card per org number', () => {
  const card = (over: Record<string, unknown> = {}) => ({
    id: 'card-1',
    company_id: 'company-1',
    name: 'Testbrand AB',
    org_number: '5566778899',
    archived_at: null,
    ...over,
  })

  function register(...cards: Record<string, unknown>[]) {
    const writes: { table: string; method: string; row: unknown }[] = []
    const { supabase, tables } = createRowsMockSupabase({ suppliers: cards }, writes)
    return { ctx: { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: createLogger('test') }, writes, tables }
  }

  beforeEach(() => {
    eventBus.clear()
  })

  const refusal = {
    ok: false,
    code: 'SUPPLIER_DUPLICATE_ORG_NUMBER',
    details: { field: 'org_number', existing_supplier: { id: 'card-1', name: 'Testbrand AB' } },
  }

  it.each([
    ['5566778899', '556677-8899'],
    ['556677-8899', '5566778899'],
    ['556677-8899', '165566778899'],
  ])('refuses a number an active card holds (%s on the card, %s typed), names the card and never the number', async (stored, typed) => {
    const { ctx, writes } = register(card({ org_number: stored }))

    const outcome = await createSupplier(ctx, parse({ org_number: typed }))

    expect(outcome).toEqual(refusal)
    // A sole trader's org number is a personnummer.
    expect(JSON.stringify(outcome).replace(/\D/g, '')).not.toContain('5566778899')
    expect(writes).toEqual([])
  })

  it('names the card to a signed-in member and to a key that may read suppliers, not to one that may only write them', async () => {
    const { ctx } = register(card())
    const asked = parse({ org_number: '5566778899' })
    expect(await createSupplier({ ...ctx, keyScopes: ['suppliers:read', 'suppliers:write'] }, asked)).toEqual(refusal)
    const writeOnly = { ...ctx, keyScopes: ['suppliers:write'] as const }
    expect(await createSupplier(writeOnly, asked)).toEqual({ ...refusal, details: { field: 'org_number' } })
    const second = await createSupplier(writeOnly, asked, { allowDuplicate: true, dryRun: true })
    const { warnings } = (second as { preview: Record<string, unknown> }).preview
    expect(warnings).toHaveLength(1)
    expect(JSON.stringify(warnings)).not.toMatch(/Testbrand|card-1/)
  })

  it('refuses on the dry run too', async () => {
    const { ctx } = register(card())
    expect(await createSupplier(ctx, parse({ org_number: '5566778899' }), { dryRun: true })).toEqual(refusal)
  })

  it('compares a foreign number by its letters and digits, so two countries stay two suppliers', async () => {
    const { ctx, writes } = register(card({ org_number: 'BE 0123.456.789' }))
    expect(await createSupplier(ctx, parse({ supplier_type: 'eu_business', org_number: 'BE0123456789' }))).toEqual(refusal)
    expect(await createSupplier(ctx, parse({ supplier_type: 'eu_business', org_number: 'FR0123456789' }))).toMatchObject({ ok: true, created: true })
    expect(writes).toHaveLength(1)
  })

  it.each([
    ['an archived card', card({ archived_at: '2026-12-01T10:00:00Z' })],
    ["another company's card", card({ company_id: 'company-2' })],
    ['a card without an org number', card({ org_number: null })],
    ['a card with another number', card({ org_number: '5560125790' })],
  ])('creates beside %s', async (_what, other) => {
    const { ctx, writes } = register(other)

    const outcome = await createSupplier(ctx, parse({ org_number: '5566778899' }))

    expect(outcome).toMatchObject({ ok: true, created: true })
    expect(outcome).not.toHaveProperty('warnings')
    expect(writes).toHaveLength(1)
  })

  it('reads no register for a supplier without an org number, and creates as many as asked', async () => {
    const { ctx, writes, tables } = register(card({ org_number: null }))
    for (const org_number of [undefined, '', '  ']) {
      expect(await createSupplier(ctx, parse({ org_number }))).toMatchObject({ ok: true, created: true })
    }
    expect(writes).toHaveLength(3)
    expect(tables()).toHaveLength(3)
  })

  describe('the explicit way past', () => {
    const warning = {
      code: 'SUPPLIER_DUPLICATE_ORG_NUMBER',
      message_sv: expect.stringContaining('Testbrand AB'),
      message_en: expect.stringContaining('Testbrand AB'),
      details: { existing_supplier: { id: 'card-1', name: 'Testbrand AB' } },
    }

    it('creates a second card and says which one holds the number already', async () => {
      const { ctx, writes } = register(card())

      const outcome = await createSupplier(ctx, parse({ name: 'Testbrand AB Norr', org_number: '556677-8899' }), { allowDuplicate: true })

      expect(outcome).toMatchObject({ ok: true, created: true, warnings: [warning] })
      expect(JSON.stringify((outcome as { warnings: unknown }).warnings)).not.toMatch(/\d{6}/)
      expect(writes).toHaveLength(1)
    })

    it('says the same on the dry run, beside the row', async () => {
      const { ctx, writes } = register(card())

      const outcome = await createSupplier(ctx, parse({ org_number: '5566778899' }), { allowDuplicate: true, dryRun: true })

      expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { org_number: '5566778899', warnings: [warning] } })
      expect(writes).toEqual([])
    })

    it('says nothing when no active card holds the number', async () => {
      const { ctx } = register(card({ archived_at: '2026-12-01T10:00:00Z' }))
      const dry = await createSupplier(ctx, parse({ org_number: '5566778899' }), { allowDuplicate: true, dryRun: true })
      expect((dry as { preview: Record<string, unknown> }).preview).not.toHaveProperty('warnings')
      expect(await createSupplier(ctx, parse({ org_number: '5566778899' }), { allowDuplicate: true })).not.toHaveProperty('warnings')
    })
  })

  describe('a register that cannot be read', () => {
    const { supabase, enqueue, reset, findCall } = createQueuedMockSupabase()
    const log = createLogger('test')
    const ctx = { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log }

    beforeEach(() => {
      reset()
      vi.spyOn(log, 'error').mockImplementation(() => {})
      vi.spyOn(log, 'warn').mockImplementation(() => {})
      enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
      enqueue({ data: { id: 'sup-2' } })
    })

    it('is not an empty one: the create is refused and nothing is written', async () => {
      expect(await createSupplier(ctx, parse({ org_number: '5566778899' }))).toMatchObject({ ok: false, code: 'SUPPLIER_CREATE_FAILED' })
      expect(findCall('suppliers', 'insert')).toBeUndefined()
    })

    it('does not stop a create that may make a second card anyway', async () => {
      expect(await createSupplier(ctx, parse({ org_number: '5566778899' }), { allowDuplicate: true })).toMatchObject({ ok: true, created: true })
    })
  })
})
