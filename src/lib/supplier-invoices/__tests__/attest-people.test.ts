import { describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeSupplierInvoice } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))

import { companyPeople, loadAttestAudience } from '../attest-audience'
import { getSupplierInvoiceAttestState, loadAttestPeople } from '../attest-service'

/**
 * Whom the attest names: the company's own people. Anna is a member. Bo and
 * Dan have left: Bo decided on an invoice while he was one, for Dan whose
 * substitute he was. Cilla is in neither.
 */
const PROFILES = [
  { id: 'anna', email: 'anna@example.se', full_name: 'Anna Ek' },
  { id: 'bo', email: 'bo@example.se', full_name: null },
  { id: 'cilla', email: 'cilla@example.se', full_name: 'Cilla Lind' },
  { id: 'dan', email: 'dan@example.se', full_name: 'Dan Ström' },
]

function setup() {
  const mock = createTableMockSupabase({
    company_members: { data: [{ user_id: 'anna', role: 'owner' }] },
    supplier_invoice_attestations: { data: [{ user_id: 'bo', on_behalf_of: 'dan' }] },
    companies: { data: { name: 'Testbolaget AB', team_id: null } },
    profiles: (calls) => {
      const ids = calls.find((call) => call.method === 'in')?.args[1] as string[]
      return { data: PROFILES.filter((profile) => ids.includes(profile.id)) }
    },
  })
  return { mock, service: mock.supabase as unknown as SupabaseClient }
}

describe('companyPeople', () => {
  it('is the members, and whoever has left but is in the trail of its decisions', async () => {
    const { mock, service } = setup()
    expect(await companyPeople(service, 'c1', ['cilla', 'bo', 'anna', 'dan', 'anna'])).toEqual(['bo', 'anna', 'dan'])
    // Each read is the company's own, and only for the people asked about.
    expect(mock.findCalls('company_members', 'eq')).toEqual([['company_id', 'c1']])
    expect(mock.findCalls('company_members', 'in')).toEqual([['user_id', ['cilla', 'bo', 'anna', 'dan']]])
    expect(mock.findCalls('supplier_invoice_attestations', 'eq')).toEqual([
      ['company_id', 'c1'],
      ['company_id', 'c1'],
    ])
    expect(mock.findCalls('supplier_invoice_attestations', 'in')).toEqual([
      ['user_id', ['cilla', 'bo', 'dan']],
      ['on_behalf_of', ['cilla', 'bo', 'dan']],
    ])
  })

  it('reads the trail only for someone who is no member, and nothing for nobody', async () => {
    const { mock, service } = setup()
    expect(await companyPeople(service, 'c1', ['anna'])).toEqual(['anna'])
    expect(mock.tables()).toEqual(['company_members'])

    const nobody = setup()
    expect(await companyPeople(nobody.service, 'c1', [])).toEqual([])
    expect(nobody.mock.tables()).toEqual([])
  })

  it('throws when the members cannot be read, so nobody is named on a guess', async () => {
    const { mock, service } = setup()
    mock.setTable('company_members', { data: null, error: { message: 'statement timeout' } } as never)
    await expect(companyPeople(service, 'c1', ['anna'])).rejects.toMatchObject({ message: 'statement timeout' })
  })
})

describe('loadAttestPeople', () => {
  it("names the company's own people, and leaves anyone else as their id", async () => {
    const { mock, service } = setup()
    const people = await loadAttestPeople(service, 'c1', ['anna', 'bo', 'cilla'])
    expect([...people.values()]).toEqual([
      { user_id: 'anna', name: 'Anna Ek', email: 'anna@example.se' },
      { user_id: 'bo', name: null, email: 'bo@example.se' },
      { user_id: 'cilla', name: null, email: null },
    ])
    expect(mock.findCall('profiles', 'in')).toEqual(['id', ['anna', 'bo']])
  })

  it('reads no profiles when nobody is the company\'s', async () => {
    const { mock, service } = setup()
    expect([...(await loadAttestPeople(service, 'c1', ['cilla'])).values()]).toEqual([{ user_id: 'cilla', name: null, email: null }])
    expect(mock.tables()).not.toContain('profiles')
  })
})

describe('getSupplierInvoiceAttestState', () => {
  it('names who has decided, also after they left, and leaves anyone else as their id', async () => {
    const { service } = setup()
    const session = createTableMockSupabase({
      supplier_invoices: { data: { ...makeSupplierInvoice({ id: 'inv-1', user_id: 'anna' }), approved_at: '2026-11-03T09:00:00Z', approved_by: 'cilla' } },
      supplier_invoice_attestations: {
        data: [{ id: 'att-1', user_id: 'bo', on_behalf_of: 'dan', decision: 'approved', decided_at: '2026-11-03T09:00:00Z' }],
      },
    })
    const outcome = await getSupplierInvoiceAttestState(
      { supabase: session.supabase as unknown as SupabaseClient, companyId: 'c1', userId: 'anna', log: createLogger('test') },
      'inv-1',
      { writer: service },
    )
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        approved_by: { user_id: 'cilla', name: null, email: null },
        attestations: [
          {
            user: { user_id: 'bo', email: 'bo@example.se' },
            on_behalf_of: { user_id: 'dan', name: 'Dan Ström', email: 'dan@example.se' },
          },
        ],
      },
    })
  })
})

describe('loadAttestAudience', () => {
  it("reaches the company's own people: its bookkeepers, and whom of its own a mail names", async () => {
    const { mock, service } = setup()
    const audience = await loadAttestAudience(service, 'c1', ['bo', 'cilla'])
    expect([...audience.writers.keys()]).toEqual(['anna'])
    expect([...audience.people.keys()].sort()).toEqual(['anna', 'bo'])
    expect(mock.findCall('profiles', 'in')).toEqual(['id', ['bo', 'anna']])
  })
})
