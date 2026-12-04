/**
 * Tjänster utomlands on the customer card (customers.services_supplied_abroad,
 * ML 6 kap. 58-59 §§): only an individual living outside the EU can hold it.
 * The create schema refuses it elsewhere; the update command judges the row
 * as it will end up, refuses a statement the row cannot carry and clears one
 * a type or country change takes out of that case. Every name is made up.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/invoices/sync-draft-vat-headers', () => ({
  syncDraftVatHeadersForCustomer: vi.fn().mockResolvedValue(0),
}))

import { createQueuedMockSupabase } from '@/tests/helpers'
import { CreateCustomerSchema, UpdateCustomerSchema } from '@/lib/api/schemas'
import { createCustomer, updateCustomer } from '../customer-commands'
import { customerFormInitialData } from '../customer-form-initial-data'
import type { Logger } from '@/lib/logger'
import type { Customer } from '@/types'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger
const CUSTOMER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const privateAbroad = {
  name: 'Alex Example',
  customer_type: 'individual',
  address_line1: '1 Example Road',
  postal_code: '10001',
  city: 'New York',
  country: 'US',
  default_payment_terms: 30,
}

function context() {
  const mock = createQueuedMockSupabase()
  return { ...mock, ctx: { supabase: mock.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log } }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('CreateCustomerSchema', () => {
  it('takes the statement for an individual living outside the EU', () => {
    expect(CreateCustomerSchema.parse({ ...privateAbroad, services_supplied_abroad: true }).services_supplied_abroad).toBe(true)
  })

  it('refuses it for an individual in Sweden, in the EU or on the Isle of Man', () => {
    for (const country of ['SE', 'DE', 'IM']) {
      const parsed = CreateCustomerSchema.safeParse({ ...privateAbroad, country, services_supplied_abroad: true })
      expect(parsed.success, country).toBe(false)
      expect(parsed.error?.issues.map((issue) => issue.path.join('.'))).toContain('services_supplied_abroad')
    }
  })

  it('refuses it for every business type, and takes false anywhere', () => {
    expect(
      CreateCustomerSchema.safeParse({ ...privateAbroad, customer_type: 'non_eu_business', services_supplied_abroad: true }).success,
    ).toBe(false)
    expect(
      CreateCustomerSchema.safeParse({ ...privateAbroad, customer_type: 'non_eu_business', services_supplied_abroad: false }).success,
    ).toBe(true)
  })
})

describe('createCustomer', () => {
  it('stores the statement, and false when it is not made', async () => {
    const { ctx } = context()
    const stated = await createCustomer(ctx, CreateCustomerSchema.parse({ ...privateAbroad, services_supplied_abroad: true }), { dryRun: true })
    expect(stated.ok && stated.dryRun && stated.preview.services_supplied_abroad).toBe(true)
    const plain = await createCustomer(ctx, CreateCustomerSchema.parse(privateAbroad), { dryRun: true })
    expect(plain.ok && plain.dryRun && plain.preview.services_supplied_abroad).toBe(false)
  })

  it('refuses a statement the card cannot carry even past the schema (an approval)', async () => {
    const { ctx, findCall } = context()
    const input = { ...CreateCustomerSchema.parse({ ...privateAbroad, country: 'DE' }), services_supplied_abroad: true }
    const outcome = await createCustomer(ctx, input)
    expect(outcome).toMatchObject({ ok: false, code: 'CUSTOMER_SERVICES_ABROAD_NOT_ALLOWED' })
    expect(findCall('customers', 'insert')).toBeUndefined()
  })
})

describe('updateCustomer', () => {
  const stored = { id: CUSTOMER_ID, company_id: 'company-1', ...privateAbroad, personal_number: null, org_number: null, vat_number: null }

  it('writes the statement on an individual living outside the EU', async () => {
    const { ctx, enqueue, findCall } = context()
    enqueue({ data: { ...stored, services_supplied_abroad: false } })
    enqueue({ data: { ...stored, services_supplied_abroad: true } })
    const outcome = await updateCustomer(ctx, CUSTOMER_ID, UpdateCustomerSchema.parse({ services_supplied_abroad: true }))
    expect(outcome.ok).toBe(true)
    expect(findCall('customers', 'update')?.[0]).toEqual({ services_supplied_abroad: true })
  })

  it('refuses it on a business, and on a row the same change moves into the EU', async () => {
    for (const [row, change] of [
      [{ ...stored, customer_type: 'non_eu_business' }, { services_supplied_abroad: true }],
      [stored, { services_supplied_abroad: true, country: 'FR' }],
      [stored, { services_supplied_abroad: true, customer_type: 'non_eu_business' }],
    ] as const) {
      const { ctx, enqueue, findCall } = context()
      enqueue({ data: { ...row, services_supplied_abroad: false } })
      const outcome = await updateCustomer(ctx, CUSTOMER_ID, UpdateCustomerSchema.parse(change))
      expect(outcome, JSON.stringify(change)).toMatchObject({ ok: false, code: 'CUSTOMER_SERVICES_ABROAD_NOT_ALLOWED' })
      expect(findCall('customers', 'update')).toBeUndefined()
    }
  })

  it('clears it when the country moves into the EU or the type becomes a business', async () => {
    for (const change of [{ country: 'DE' }, { country: 'SE' }, { customer_type: 'non_eu_business' }] as const) {
      const { ctx, enqueue, findCall } = context()
      enqueue({ data: { ...stored, services_supplied_abroad: true } })
      enqueue({ data: { ...stored, ...change, services_supplied_abroad: false } })
      const outcome = await updateCustomer(ctx, CUSTOMER_ID, UpdateCustomerSchema.parse(change))
      expect(outcome.ok, JSON.stringify(change)).toBe(true)
      // A type change away from individual also clears the personnummer.
      expect(findCall('customers', 'update')?.[0]).toMatchObject({ ...change, services_supplied_abroad: false })
    }
  })

  it('keeps it through a change that leaves the case alone', async () => {
    const { ctx, enqueue, findCall } = context()
    enqueue({ data: { ...stored, services_supplied_abroad: true } })
    enqueue({ data: { ...stored, services_supplied_abroad: true, country: 'CA' } })
    const outcome = await updateCustomer(ctx, CUSTOMER_ID, UpdateCustomerSchema.parse({ country: 'CA', city: 'Toronto' }))
    expect(outcome.ok).toBe(true)
    expect(findCall('customers', 'update')?.[0]).toEqual({ country: 'CA', city: 'Toronto' })
  })

  it('shows the cleared statement in the dry run', async () => {
    const { ctx, enqueue } = context()
    enqueue({ data: { ...stored, services_supplied_abroad: true } })
    const outcome = await updateCustomer(ctx, CUSTOMER_ID, UpdateCustomerSchema.parse({ country: 'DE' }), { dryRun: true })
    expect(outcome.ok && outcome.dryRun && (outcome.preview as { changes: unknown }).changes).toMatchObject({
      services_supplied_abroad: { from: true, to: false },
    })
  })
})

describe('the edit form', () => {
  it('starts from the stored statement, so a save does not clear it', () => {
    const customer = { ...formRow(), services_supplied_abroad: true } as Customer
    expect(customerFormInitialData(customer).services_supplied_abroad).toBe(true)
  })
})

function formRow(): Partial<Customer> {
  return { id: CUSTOMER_ID, ...privateAbroad, customer_type: 'individual', language: 'en', default_payment_terms: 30 }
}
