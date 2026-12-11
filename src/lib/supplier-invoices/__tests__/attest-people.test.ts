import { describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))

import { companyPeople, loadAttestAudience } from '../attest-audience'
import { loadAttestPeople } from '../attest-service'

/**
 * Whom the attest names: the company's own people. Anna is a member, Bo has
 * left but decided on invoices while he was one, and Cilla is neither.
 */
function setup() {
  const mock = createTableMockSupabase({
    company_members: { data: [{ user_id: 'anna', role: 'owner' }] },
    supplier_invoice_attestations: { data: [{ user_id: 'bo' }] },
    companies: { data: { name: 'Testbolaget AB', team_id: null } },
    profiles: {
      data: [
        { id: 'anna', email: 'anna@example.se', full_name: 'Anna Ek' },
        { id: 'bo', email: 'bo@example.se', full_name: null },
      ],
    },
  } as never)
  return { mock, service: mock.supabase as unknown as SupabaseClient }
}

describe('companyPeople', () => {
  it('is the members, and whoever has left but decided on an invoice of the company', async () => {
    const { mock, service } = setup()
    expect(await companyPeople(service, 'c1', ['cilla', 'bo', 'anna', 'anna'])).toEqual(['bo', 'anna'])
    // Both reads are the company's own, and only for the people asked about.
    expect(mock.findCalls('company_members', 'eq')).toEqual([['company_id', 'c1']])
    expect(mock.findCall('company_members', 'in')).toEqual(['user_id', ['cilla', 'bo', 'anna']])
    expect(mock.findCalls('supplier_invoice_attestations', 'eq')).toEqual([['company_id', 'c1']])
    expect(mock.findCall('supplier_invoice_attestations', 'in')).toEqual(['user_id', ['cilla', 'bo']])
  })

  it('reads the trail only for someone who is no member, and nothing for whom the caller read there', async () => {
    const { mock, service } = setup()
    expect(await companyPeople(service, 'c1', ['anna'])).toEqual(['anna'])
    expect(mock.tables()).toEqual(['company_members'])

    const none = setup()
    expect(await companyPeople(none.service, 'c1', ['bo'], ['bo'])).toEqual(['bo'])
    expect(await companyPeople(none.service, 'c1', [])).toEqual([])
    expect(none.mock.tables()).toEqual([])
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

describe('loadAttestAudience', () => {
  it("reaches the company's own people: its bookkeepers, and whom of its own a mail names", async () => {
    const { mock, service } = setup()
    const audience = await loadAttestAudience(service, 'c1', ['bo', 'cilla'])
    expect([...audience.writers.keys()]).toEqual(['anna'])
    expect([...audience.people.keys()].sort()).toEqual(['anna', 'bo'])
    expect(mock.findCall('profiles', 'in')).toEqual(['id', ['bo', 'anna']])
  })
})
