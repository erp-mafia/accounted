import { describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(() => {
    throw new Error('the machine doors write with their own service client')
  }),
}))

import {
  supplierInvoicesAttestPolicyGet,
  supplierInvoicesAttestPolicyUpdate,
  supplierInvoicesAttestationsList,
  supplierInvoicesReject,
} from '../supplier-invoice-attest'

const ANNA = '0b8f3e9a-2b1c-4c47-9a39-3a0f6f4f1d11'
const BO = '6d2a1c3e-8f4b-4a5d-9e7f-1a2b3c4d5e6f'
const SUPPLIER_A = 'a1a1a1a1-1111-4111-8111-111111111111'
const SUPPLIER_B = 'b2b2b2b2-2222-4222-8222-222222222222'
const log = createLogger('test')
const POLICY = {
  company_id: 'c1',
  enabled: true,
  threshold_amount: '5000.00',
  mode: 'any',
  attesters: [ANNA],
  preparer_may_attest: false,
  two_step_from_sek: null,
  updated_by: ANNA,
  updated_at: '2026-10-14T09:00:00Z',
}

function ctx(tables: Record<string, unknown>) {
  const mock = createTableMockSupabase(tables as never)
  return { mock, ctx: { supabase: mock.supabase as never, companyId: 'c1', userId: ANNA, log } }
}

describe('supplier-invoices.attest-policy.get', () => {
  it('answers the policy with its attesters named and their limits', async () => {
    const { mock, ctx: c } = ctx({
      company_attest_policies: { data: { ...POLICY, attesters: [ANNA, BO], two_step_from_sek: '100000.00' } },
      company_attest_limits: { data: [{ user_id: ANNA, max_amount_sek: '50000.00' }] },
      company_members: { data: [{ user_id: ANNA }] },
      profiles: { data: [{ id: ANNA, email: 'anna@example.se', full_name: 'Anna Ek' }] },
    })
    const outcome = await supplierInvoicesAttestPolicyGet.run(c, {}, { dryRun: false })
    expect(outcome).toEqual({
      ok: true,
      data: {
        enabled: true,
        threshold_amount: 5000,
        mode: 'any',
        attesters: [
          { user_id: ANNA, name: 'Anna Ek', email: 'anna@example.se', limit_sek: 50000 },
          { user_id: BO, name: null, email: null, limit_sek: null },
        ],
        preparer_may_attest: false,
        two_step_from_sek: 100000,
        // No förattest and no substitutes (#192): read as empty.
        pre_attesters: [],
        project_attesters: [],
        substitutes: [],
        // No rules per supplier: read as empty.
        supplier_rules: [],
        // Utlägg are not attested unless the switch is on.
        expense_claims: false,
        updated_at: '2026-10-14T09:00:00Z',
      },
    })
    expect(supplierInvoicesAttestPolicyGet.output.safeParse((outcome as { data: unknown }).data).success).toBe(true)
    // Bo is not one of the company's people (companyPeople): his name is never read.
    expect(mock.findCalls('company_members', 'eq')).toContainEqual(['company_id', 'c1'])
    expect(mock.findCall('profiles', 'in')).toEqual(['id', [ANNA]])
  })

  it('answers the rules per supplier with the suppliers named', async () => {
    const { ctx: c } = ctx({
      company_attest_policies: { data: { ...POLICY, supplier_rules: { [SUPPLIER_B]: 'never', [SUPPLIER_A]: 'always' } } },
      company_attest_limits: { data: [] },
      company_members: { data: [{ user_id: ANNA }] },
      profiles: { data: [] },
      suppliers: { data: [{ id: SUPPLIER_A, name: 'Alfa Bygg AB', archived_at: null }, { id: SUPPLIER_B, name: 'Beta El AB', archived_at: null }] },
    })
    const outcome = await supplierInvoicesAttestPolicyGet.run(c, {}, { dryRun: false })
    expect(outcome).toMatchObject({
      ok: true,
      data: {
        supplier_rules: [
          { supplier_id: SUPPLIER_A, supplier_name: 'Alfa Bygg AB', rule: 'always' },
          { supplier_id: SUPPLIER_B, supplier_name: 'Beta El AB', rule: 'never' },
        ],
      },
    })
    expect(supplierInvoicesAttestPolicyGet.output.safeParse((outcome as { data: unknown }).data).success).toBe(true)
  })

  it('reads a company without a policy as off', async () => {
    const { ctx: c } = ctx({ company_attest_policies: { data: null } })
    expect(await supplierInvoicesAttestPolicyGet.run(c, {}, { dryRun: false })).toMatchObject({ ok: true, data: { enabled: false, attesters: [] } })
  })
})

describe('supplier-invoices.attest-policy.update', () => {
  const input = { enabled: true, threshold_amount: 5000, mode: 'any' as const, attesters: [ANNA], preparer_may_attest: false }

  it('is for owners and admins: a member is refused before anything is written', async () => {
    const { mock, ctx: c } = ctx({ company_members: { data: { role: 'member' } } })
    expect(await supplierInvoicesAttestPolicyUpdate.run(c, input, { dryRun: false })).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(mock.payloads('company_attest_policies', 'upsert')).toEqual([])
  })

  it('saves for an owner, and a dry run writes nothing', async () => {
    const { mock, ctx: c } = ctx({
      company_members: [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }] }],
      company_attest_policies: { data: POLICY },
      profiles: { data: [] },
    })
    expect(await supplierInvoicesAttestPolicyUpdate.run(c, input, { dryRun: true })).toMatchObject({ ok: true, dryRun: true })
    expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc')).toEqual([])
    mock.setTable('company_members', [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }] }])
    expect(
      await supplierInvoicesAttestPolicyUpdate.run(c, { ...input, limits: [{ user_id: ANNA, max_amount_sek: 50000 }] }, { dryRun: false }),
    ).toMatchObject({ ok: true, data: { enabled: true, threshold_amount: 5000 } })
    // The door's own (service-role) client saves the policy and the limits in one call.
    expect(mock.findCall('rpc:save_company_attest_policy', 'rpc')?.[0]).toMatchObject({
      p_attesters: [ANNA],
      p_updated_by: ANNA,
      p_limits: [{ user_id: ANNA, max_amount_sek: 50000 }],
    })
  })

  it('sends the förattest only when it changes, so a save works before its migration (#192)', async () => {
    const { mock, ctx: c } = ctx({
      company_members: [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }, { user_id: BO, role: 'member' }] }],
      company_attest_policies: { data: POLICY },
      profiles: { data: [] },
    })
    // Nothing named, nothing saved: the call is the one from before the förattest.
    expect(await supplierInvoicesAttestPolicyUpdate.run(c, { ...input, pre_attesters: [], project_attesters: [] }, { dryRun: false })).toMatchObject({ ok: true })
    const unchanged = mock.findCall('rpc:save_company_attest_policy', 'rpc')?.[0] as Record<string, unknown>
    expect(unchanged).not.toHaveProperty('p_pre_attesters')
    expect(unchanged).not.toHaveProperty('p_project_attesters')

    // Naming someone sends it; a project must be one of the company's.
    mock.setTable('company_members', [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }, { user_id: BO, role: 'member' }] }])
    mock.setTable('dimensions', { data: { id: 'dim-6' } })
    mock.setTable('dimension_values', { data: [{ code: 'P100', name: 'Kv. Eken', is_active: true }] })
    expect(
      await supplierInvoicesAttestPolicyUpdate.run(c, { ...input, pre_attesters: [BO], project_attesters: [{ project: 'P100', attesters: [BO, BO] }] }, { dryRun: false }),
    ).toMatchObject({ ok: true })
    expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc').at(-1)?.[0]).toMatchObject({ p_pre_attesters: [BO], p_project_attesters: { P100: [BO] } })

    mock.setTable('company_members', [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }, { user_id: BO, role: 'member' }] }])
    expect(
      await supplierInvoicesAttestPolicyUpdate.run(c, { ...input, project_attesters: [{ project: 'P999', attesters: [BO] }] }, { dryRun: false }),
    ).toMatchObject({ ok: false, code: 'ATTEST_PROJECT_NOT_FOUND', details: { projects: ['P999'] } })
  })

  it('saves before the migration: rules left as they are are sent again without them, a change is not dropped quietly', async () => {
    const { mock, ctx: c } = ctx({
      company_members: [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }] }],
      company_attest_policies: { data: POLICY },
      profiles: { data: [] },
      // The function as it was before 20261213174500: no p_supplier_rules.
      'rpc:save_company_attest_policy': ([{ args }]: Array<{ args: Array<Record<string, unknown>> }>) =>
        'p_supplier_rules' in args[0]!
          ? { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.save_company_attest_policy' } }
          : { data: null, error: null },
    })
    // None saved, none given: refused for the parameter, then saved without it.
    expect(await supplierInvoicesAttestPolicyUpdate.run(c, { ...input, supplier_rules: [] }, { dryRun: false })).toMatchObject({ ok: true })
    const calls = mock.findCalls('rpc:save_company_attest_policy', 'rpc').map((call) => call[0] as Record<string, unknown>)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ p_supplier_rules: {} })
    expect(calls[1]).not.toHaveProperty('p_supplier_rules')

    // A rule the database cannot keep yet fails the save instead of vanishing.
    mock.setTable('company_members', [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }] }])
    mock.setTable('suppliers', { data: [{ id: SUPPLIER_A, name: 'Alfa Bygg AB', archived_at: null }] })
    expect(
      await supplierInvoicesAttestPolicyUpdate.run(c, { ...input, supplier_rules: [{ supplier_id: SUPPLIER_A, rule: 'never' }] }, { dryRun: false }),
    ).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' })
    expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc')).toHaveLength(3)
  })

  it('sends the rules per supplier with every save that gives them, and only for the company\'s own suppliers', async () => {
    const { mock, ctx: c } = ctx({
      company_members: [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }] }],
      company_attest_policies: { data: { ...POLICY, supplier_rules: { [SUPPLIER_A]: 'always' } } },
      profiles: { data: [] },
      suppliers: { data: [{ id: SUPPLIER_A, name: 'Alfa Bygg AB', archived_at: null }] },
    })
    // The rules as saved go with the save too: two saves at once cannot leave a policy neither of them sent.
    expect(
      await supplierInvoicesAttestPolicyUpdate.run(c, { ...input, supplier_rules: [{ supplier_id: SUPPLIER_A, rule: 'always' }] }, { dryRun: false }),
    ).toMatchObject({ ok: true })
    expect(mock.findCall('rpc:save_company_attest_policy', 'rpc')?.[0]).toMatchObject({ p_supplier_rules: { [SUPPLIER_A]: 'always' } })
    // Left out: kept as saved, and not sent.
    mock.setTable('company_members', [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }] }])
    expect(await supplierInvoicesAttestPolicyUpdate.run(c, input, { dryRun: false })).toMatchObject({ ok: true })
    expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc').at(-1)?.[0]).not.toHaveProperty('p_supplier_rules')

    // A change is sent, the last rule given for a supplier wins.
    mock.setTable('company_members', [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }] }])
    expect(
      await supplierInvoicesAttestPolicyUpdate.run(
        c,
        { ...input, supplier_rules: [{ supplier_id: SUPPLIER_A, rule: 'always' }, { supplier_id: SUPPLIER_A, rule: 'never' }] },
        { dryRun: false },
      ),
    ).toMatchObject({ ok: true })
    expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc').at(-1)?.[0]).toMatchObject({ p_supplier_rules: { [SUPPLIER_A]: 'never' } })
    expect(mock.findCalls('suppliers', 'eq')).toContainEqual(['company_id', 'c1'])

    // Emptied: sent as {}, every supplier follows the threshold again.
    mock.setTable('company_members', [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }] }])
    expect(await supplierInvoicesAttestPolicyUpdate.run(c, { ...input, supplier_rules: [] }, { dryRun: false })).toMatchObject({ ok: true })
    expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc').at(-1)?.[0]).toMatchObject({ p_supplier_rules: {} })

    // Another company's supplier (or none at all) is refused before anything is written.
    const calls = mock.findCalls('rpc:save_company_attest_policy', 'rpc').length
    mock.setTable('company_members', [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }] }])
    expect(
      await supplierInvoicesAttestPolicyUpdate.run(
        c,
        { ...input, supplier_rules: [{ supplier_id: SUPPLIER_A, rule: 'never' }, { supplier_id: SUPPLIER_B, rule: 'always' }] },
        { dryRun: false },
      ),
    ).toMatchObject({ ok: false, code: 'ATTEST_SUPPLIER_NOT_FOUND', details: { supplier_ids: [SUPPLIER_B] } })
    expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc')).toHaveLength(calls)
  })

  it('drops the rule of a supplier deleted since it was saved, so the policy read back can still be saved', async () => {
    // Saved for A and B; B has since been deleted, only A is left among the suppliers.
    const { mock, ctx: c } = ctx({
      company_members: [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }] }],
      company_attest_policies: { data: { ...POLICY, supplier_rules: { [SUPPLIER_A]: 'always', [SUPPLIER_B]: 'never' } } },
      profiles: { data: [] },
      suppliers: { data: [{ id: SUPPLIER_A, name: 'Alfa Bygg AB', archived_at: null }] },
    })
    expect(
      await supplierInvoicesAttestPolicyUpdate.run(
        c,
        { ...input, enabled: false, supplier_rules: [{ supplier_id: SUPPLIER_A, rule: 'always' }, { supplier_id: SUPPLIER_B, rule: 'never' }] },
        { dryRun: false },
      ),
    ).toMatchObject({ ok: true })
    expect(mock.findCall('rpc:save_company_attest_policy', 'rpc')?.[0]).toMatchObject({ p_enabled: false, p_supplier_rules: { [SUPPLIER_A]: 'always' } })
  })

  describe('someone the saved policy names has left the company', () => {
    const DAN = 'd3d3d3d3-3333-4333-8333-333333333333'
    const EVE = 'e4e4e4e4-4444-4444-8444-444444444444'
    // Dan was an attester, a förattestant and a project's förattestant; he is no longer a member.
    const saved = { ...POLICY, attesters: [ANNA, BO, DAN], pre_attesters: [DAN], project_attesters: { P100: [BO, DAN] } }
    const members = () => [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }, { user_id: BO, role: 'member' }] }]
    const limitRows = (rows: Array<[string, string | null]>) => ({ data: rows.map(([user_id, max_amount_sek]) => ({ user_id, max_amount_sek })) })
    const setup = (policy: Record<string, unknown> = saved, limits = limitRows([[ANNA, '50000.00'], [DAN, '200000.00']])) => {
      const made = ctx({ company_members: members(), company_attest_policies: { data: policy }, company_attest_limits: limits, profiles: { data: [] } })
      made.mock.setTable('dimensions', { data: { id: 'dim-6' } })
      made.mock.setTable('dimension_values', { data: [{ code: 'P100', name: 'Kv. Eken', is_active: true }] })
      return made
    }
    // What the settings page sends back: the policy as read, his limit with it.
    const asRead = {
      ...input,
      attesters: [ANNA, BO, DAN],
      limits: [
        { user_id: ANNA, max_amount_sek: 50000 },
        { user_id: DAN, max_amount_sek: 200000 },
      ],
      pre_attesters: [DAN],
      project_attesters: [{ project: 'P100', attesters: [BO, DAN] }],
    }

    it('drops him wherever the save names him, with his limit, so the policy read back can still be saved', async () => {
      const { mock, ctx: c } = setup()
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, asRead, { dryRun: false })).toMatchObject({ ok: true })
      expect(mock.findCall('rpc:save_company_attest_policy', 'rpc')?.[0]).toMatchObject({
        p_attesters: [ANNA, BO],
        p_limits: [{ user_id: ANNA, max_amount_sek: 50000 }],
        p_pre_attesters: [],
        p_project_attesters: { P100: [BO] },
      })
    })

    it('a dry run drops him in the preview and writes nothing', async () => {
      const { mock, ctx: c } = setup()
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, asRead, { dryRun: true })).toMatchObject({
        ok: true,
        dryRun: true,
        preview: { attesters: [ANNA, BO], limits: [{ user_id: ANNA, max_amount_sek: 50000 }], pre_attesters: [], project_attesters: [{ project: 'P100', attesters: [BO] }] },
      })
      expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc')).toEqual([])
    })

    it('drops him when the save gives two_step_from_sek and no förattest, reading the saved policy only then', async () => {
      const { mock, ctx: c } = setup({ ...POLICY, attesters: [ANNA, BO, DAN] }, limitRows([]))
      const plain = { ...input, attesters: [ANNA, BO, DAN], two_step_from_sek: null, limits: [{ user_id: DAN, max_amount_sek: null }] }
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, plain, { dryRun: false })).toMatchObject({ ok: true })
      expect(mock.findCall('rpc:save_company_attest_policy', 'rpc')?.[0]).toMatchObject({ p_attesters: [ANNA, BO], p_two_step_from_sek: null, p_limits: [] })

      // On the same path someone the saved policy never named is still refused.
      mock.setTable('company_members', members())
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, { ...plain, attesters: [ANNA, EVE] }, { dryRun: false })).toMatchObject({
        ok: false,
        code: 'ATTEST_POLICY_ATTESTER_NOT_MEMBER',
        details: { user_ids: [EVE] },
      })
      expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc')).toHaveLength(1)
    })

    it('keeps two attesters from an amount when two are left after the drop, and refuses it when one is', async () => {
      const { mock, ctx: c } = setup({ ...saved, two_step_from_sek: '100000.00' })
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, { ...asRead, two_step_from_sek: 100000 }, { dryRun: false })).toMatchObject({ ok: true })
      expect(mock.findCall('rpc:save_company_attest_policy', 'rpc')?.[0]).toMatchObject({ p_attesters: [ANNA, BO], p_two_step_from_sek: 100000 })

      mock.setTable('company_members', members())
      expect(
        await supplierInvoicesAttestPolicyUpdate.run(c, { ...asRead, attesters: [ANNA, DAN], two_step_from_sek: 100000 }, { dryRun: false }),
      ).toMatchObject({ ok: false, code: 'ATTEST_POLICY_TWO_STEP_NEEDS_TWO' })
      expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc')).toHaveLength(1)
    })

    it('refuses to drop the only attest limit with him, so the levels are not switched off unasked', async () => {
      const { mock, ctx: c } = setup(saved, limitRows([[ANNA, null], [DAN, '200000.00']]))
      const onlyHis = { ...asRead, limits: [{ user_id: ANNA, max_amount_sek: null }, { user_id: DAN, max_amount_sek: 200000 }] }
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, onlyHis, { dryRun: false })).toMatchObject({ ok: false, code: 'ATTEST_POLICY_LIMIT_ONLY_FOR_LEAVER' })
      // Limits left out stay as saved: the same.
      mock.setTable('company_members', members())
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, { ...onlyHis, limits: undefined }, { dryRun: false })).toMatchObject({
        ok: false,
        code: 'ATTEST_POLICY_LIMIT_ONLY_FOR_LEAVER',
      })
      // A dry run is refused the same way.
      mock.setTable('company_members', members())
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, onlyHis, { dryRun: true })).toMatchObject({ ok: false, code: 'ATTEST_POLICY_LIMIT_ONLY_FOR_LEAVER' })
      expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc')).toEqual([])

      // A limit for someone who stays, or two attesters from an amount, keeps the levels on: saved.
      mock.setTable('company_members', members())
      expect(
        await supplierInvoicesAttestPolicyUpdate.run(
          c,
          { ...onlyHis, limits: [{ user_id: ANNA, max_amount_sek: 80000 }, { user_id: DAN, max_amount_sek: 200000 }] },
          { dryRun: false },
        ),
      ).toMatchObject({ ok: true })
      mock.setTable('company_members', members())
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, { ...onlyHis, two_step_from_sek: 100000 }, { dryRun: false })).toMatchObject({ ok: true })
      expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc').map((call) => (call[0] as Record<string, unknown>).p_limits)).toEqual([
        [{ user_id: ANNA, max_amount_sek: 80000 }],
        [{ user_id: ANNA, max_amount_sek: null }],
      ])
    })

    it('lets the owner switch the levels off himself when the drop is not what does it', async () => {
      // Saved with two attesters from an amount and no limits; the owner empties the amount.
      const { mock, ctx: c } = setup({ ...saved, two_step_from_sek: '100000.00' }, limitRows([]))
      const off = { ...asRead, two_step_from_sek: null, limits: [{ user_id: ANNA, max_amount_sek: null }, { user_id: DAN, max_amount_sek: null }] }
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, off, { dryRun: false })).toMatchObject({ ok: true })
      expect(mock.findCall('rpc:save_company_attest_policy', 'rpc')?.[0]).toMatchObject({ p_attesters: [ANNA, BO], p_two_step_from_sek: null })
    })

    it('lets a save that switches the policy off through: nothing is in force while it is off', async () => {
      // His was the only limit and the project's only förattestant: both refused while the policy stays on (above, below).
      const { mock, ctx: c } = setup(saved, limitRows([[ANNA, null], [DAN, '200000.00']]))
      const off = {
        ...asRead,
        enabled: false,
        limits: [{ user_id: ANNA, max_amount_sek: null }, { user_id: DAN, max_amount_sek: 200000 }],
        project_attesters: [{ project: 'P100', attesters: [DAN] }],
      }
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, off, { dryRun: false })).toMatchObject({ ok: true })
      expect(mock.findCall('rpc:save_company_attest_policy', 'rpc')?.[0]).toMatchObject({
        p_enabled: false,
        p_attesters: [ANNA, BO],
        p_limits: [{ user_id: ANNA, max_amount_sek: null }],
        p_pre_attesters: [],
        // The project is dropped, not kept with nobody to förattest it.
        p_project_attesters: {},
      })
    })

    it('still refuses someone who is no member and whom the saved policy never named', async () => {
      const { mock, ctx: c } = setup()
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, { ...asRead, attesters: [ANNA, BO, DAN, EVE] }, { dryRun: false })).toMatchObject({
        ok: false,
        code: 'ATTEST_POLICY_ATTESTER_NOT_MEMBER',
        details: { user_ids: [EVE] },
      })
      expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc')).toEqual([])
    })

    it('refuses a policy that is on with nobody left to attest, and names a project with nobody left to förattest', async () => {
      const { mock, ctx: c } = setup({ ...saved, attesters: [DAN] })
      expect(await supplierInvoicesAttestPolicyUpdate.run(c, { ...input, attesters: [DAN] }, { dryRun: false })).toMatchObject({
        ok: false,
        code: 'ATTEST_POLICY_NO_ATTESTERS',
      })
      mock.setTable('company_members', members())
      const refused = await supplierInvoicesAttestPolicyUpdate.run(c, { ...input, project_attesters: [{ project: 'P100', attesters: [DAN] }] }, { dryRun: false })
      expect(refused).toMatchObject({ ok: false, code: 'ATTEST_PROJECT_NO_PRE_ATTESTER', details: { projects: ['P100'] } })
      expect((refused as { messageSv?: string }).messageSv).toContain('Projekt P100 Kv. Eken har ingen förattestant kvar')
      expect((refused as { messageEn?: string }).messageEn).toContain('Project P100 Kv. Eken has no pre-approver left')
      expect(mock.findCalls('rpc:save_company_attest_policy', 'rpc')).toEqual([])
    })
  })

  it('reads a supplier id in upper case as the same supplier', async () => {
    const { mock, ctx: c } = ctx({
      company_members: [{ data: { role: 'owner' } }, { data: [{ user_id: ANNA, role: 'owner' }] }],
      company_attest_policies: { data: POLICY },
      profiles: { data: [] },
      suppliers: { data: [{ id: SUPPLIER_A, name: 'Alfa Bygg AB', archived_at: null }] },
    })
    expect(
      await supplierInvoicesAttestPolicyUpdate.run(c, { ...input, supplier_rules: [{ supplier_id: SUPPLIER_A.toUpperCase(), rule: 'never' }] }, { dryRun: false }),
    ).toMatchObject({ ok: true })
    expect(mock.findCall('rpc:save_company_attest_policy', 'rpc')?.[0]).toMatchObject({ p_supplier_rules: { [SUPPLIER_A]: 'never' } })
  })

  it('takes only always or never, and a supplier id, per supplier', () => {
    expect(supplierInvoicesAttestPolicyUpdate.input.safeParse({ ...input, supplier_rules: [{ supplier_id: SUPPLIER_A, rule: 'sometimes' }] }).success).toBe(false)
    expect(supplierInvoicesAttestPolicyUpdate.input.safeParse({ ...input, supplier_rules: [{ supplier_id: 'alfa', rule: 'always' }] }).success).toBe(false)
    expect(supplierInvoicesAttestPolicyUpdate.input.safeParse({ ...input, supplier_rules: [{ supplier_id: SUPPLIER_A, rule: 'never' }] }).success).toBe(true)
  })

  it('validates its input: a negative threshold, an unknown mode, a limit of zero and a bad two-step amount are refused by the schema', () => {
    expect(supplierInvoicesAttestPolicyUpdate.input.safeParse({ ...input, threshold_amount: -1 }).success).toBe(false)
    expect(supplierInvoicesAttestPolicyUpdate.input.safeParse({ ...input, mode: 'some' }).success).toBe(false)
    expect(supplierInvoicesAttestPolicyUpdate.input.safeParse({ ...input, limits: [{ user_id: ANNA, max_amount_sek: 0 }] }).success).toBe(false)
    expect(supplierInvoicesAttestPolicyUpdate.input.safeParse({ ...input, limits: [{ user_id: 'anna', max_amount_sek: 10 }] }).success).toBe(false)
    expect(supplierInvoicesAttestPolicyUpdate.input.safeParse({ ...input, two_step_from_sek: -1 }).success).toBe(false)
    expect(supplierInvoicesAttestPolicyUpdate.input.safeParse({ ...input, two_step_from_sek: null, limits: [{ user_id: ANNA, max_amount_sek: null }] }).success).toBe(true)
  })
})

describe('supplier-invoices.attestations.list and supplier-invoices.reject', () => {
  it('answers SI_NOT_FOUND for an invoice of another company', async () => {
    const { ctx: c } = ctx({ supplier_invoices: { data: null } })
    expect(await supplierInvoicesAttestationsList.run(c, { supplier_invoice_id: ANNA }, { dryRun: false })).toMatchObject({ ok: false, code: 'SI_NOT_FOUND' })
    expect(await supplierInvoicesReject.run(c, { supplier_invoice_id: ANNA, comment: null }, { dryRun: false })).toMatchObject({ ok: false, code: 'SI_NOT_FOUND' })
  })

  it('rejects from the API with the comment, writing with the door\'s own client', async () => {
    const { mock, ctx: c } = ctx({
      supplier_invoices: { data: { id: 'inv-1', company_id: 'c1', user_id: 'cilla', status: 'registered', approved_at: null, due_date: '2999-01-01', remaining_amount: 100, currency: 'SEK', total: 100, total_sek: null, exchange_rate: null, is_credit_note: false } },
      company_attest_policies: { data: null },
      // Without a policy only someone who keeps the books decides (deciderRefusal).
      company_members: { data: [{ user_id: ANNA, role: 'member' }] },
      supplier_invoice_attestations: { data: { id: 'att-1' } },
    })
    const outcome = await supplierInvoicesReject.run(c, { supplier_invoice_id: ANNA, comment: 'Fel belopp' }, { dryRun: false })
    expect(outcome).toMatchObject({ ok: true, data: { attestation_id: 'att-1', status: 'registered' } })
    expect(mock.payloads('supplier_invoice_attestations', 'insert')[0]).toMatchObject({ decision: 'rejected', source: 'api', comment: 'Fel belopp' })
  })
})
