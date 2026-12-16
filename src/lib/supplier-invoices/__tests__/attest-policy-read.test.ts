import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { loadAttestPolicy, toPolicy, type PolicyRow } from '../attest-policy-read'

const ANNA = '0b8f3e9a-2b1c-4c47-9a39-3a0f6f4f1d11'
const SUPPLIER = 'a1a1a1a1-1111-4111-8111-111111111111'
const ROW: PolicyRow = {
  company_id: 'c1',
  enabled: true,
  threshold_amount: '5000.00',
  mode: 'any',
  attesters: [ANNA],
  preparer_may_attest: false,
  two_step_from_sek: null,
  updated_by: ANNA,
  updated_at: '2026-12-13T09:00:00Z',
}

describe('the attest per supplier as the rules read it', () => {
  it('keeps always and never, and nothing else', () => {
    expect(toPolicy({ ...ROW, supplier_rules: { [SUPPLIER]: 'always', other: 'sometimes' } }).supplier_rules).toEqual({ [SUPPLIER]: 'always' })
  })

  it('leaves the field out when no supplier has a rule: the policy reads as before', () => {
    expect(toPolicy({ ...ROW, supplier_rules: {} })).not.toHaveProperty('supplier_rules')
    expect(toPolicy(ROW)).not.toHaveProperty('supplier_rules')
  })
})

describe('loadAttestPolicy before the migration that adds the rules per supplier', () => {
  it('reads the policy with its förattest when supplier_rules is not there yet', async () => {
    const mock = createTableMockSupabase({
      company_attest_policies: [
        { data: null, error: { code: '42703', message: 'column company_attest_policies.expense_claims does not exist' } },
        { data: null, error: { code: '42703', message: 'column company_attest_policies.supplier_rules does not exist' } },
        { data: { ...ROW, pre_attesters: [ANNA] } },
      ],
    } as never)
    const client = mock.supabase as never
    const policy = await loadAttestPolicy(client, 'c1', '2026-12-13')
    expect(policy).toMatchObject({ enabled: true, threshold_amount: 5000, pre_attesters: [ANNA] })
    expect(policy).not.toHaveProperty('supplier_rules')
    const columns = mock.findCalls('company_attest_policies', 'select').map((call) => String(call[0]))
    expect(columns[0]).toContain('expense_claims')
    expect(columns[1]).toContain('supplier_rules')
    expect(columns[1]).not.toContain('expense_claims')
    expect(columns[2]).toContain('pre_attesters')
    expect(columns[2]).not.toContain('supplier_rules')
  })

  it('reads the rules per supplier before the migration that adds the switch for utlägg, and the switch reads as off', async () => {
    const mock = createTableMockSupabase({
      company_attest_policies: [
        { data: null, error: { code: '42703', message: 'column company_attest_policies.expense_claims does not exist' } },
        { data: { ...ROW, supplier_rules: { [SUPPLIER]: 'never' } } },
      ],
    } as never)
    const client = mock.supabase as never
    const policy = await loadAttestPolicy(client, 'c1', '2026-12-13')
    expect(policy).toMatchObject({ supplier_rules: { [SUPPLIER]: 'never' } })
    expect(policy).not.toHaveProperty('expense_claims')
  })

  it('reads the switch for utlägg once it is there', async () => {
    const mock = createTableMockSupabase({ company_attest_policies: { data: { ...ROW, expense_claims: true } } } as never)
    const client = mock.supabase as never
    expect(await loadAttestPolicy(client, 'c1', '2026-12-13')).toMatchObject({ expense_claims: true })
    expect(mock.findCalls('company_attest_policies', 'select')).toHaveLength(1)
  })

  it('reads the rules per supplier once they are there', async () => {
    const mock = createTableMockSupabase({ company_attest_policies: { data: { ...ROW, supplier_rules: { [SUPPLIER]: 'never' } } } } as never)
    const client = mock.supabase as never
    expect(await loadAttestPolicy(client, 'c1', '2026-12-13')).toMatchObject({ supplier_rules: { [SUPPLIER]: 'never' } })
    expect(mock.findCalls('company_attest_policies', 'select')).toHaveLength(1)
  })

  it('throws on any other failed read: payment must not read "no policy" from an error', async () => {
    const mock = createTableMockSupabase({
      company_attest_policies: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    } as never)
    const client = mock.supabase as never
    await expect(loadAttestPolicy(client, 'c1', '2026-12-13')).rejects.toMatchObject({ code: '57014' })
  })
})
