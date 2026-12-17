/**
 * The attest of utlägg: the supplier invoices' policy applied to a claim,
 * where the company switched it on. The reads are table mocks: the session
 * reads the policy's company settings, the claims and their trail; the service
 * role reads the members and the employees' logins and writes a decision.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import type { AttestPolicy } from '../attest-policy'

const policyRead = vi.hoisted(() => ({ loadAttestPolicy: vi.fn(), loadAttestLimits: vi.fn() }))
vi.mock('../attest-policy-read', () => policyRead)

const service = createTableMockSupabase()
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => service.supabase }))

import {
  decideExpenseClaimAttest,
  expenseClaimAttestStep,
  expenseClaimPolicy,
  loadAttestBlockedExpenseClaimIds,
  loadCompanyAttestsExpenseClaims,
  loadExpenseClaimSwitchOn,
  withExpenseClaimAttest,
} from '../expense-claim-attest'

const BOSS = 'user-boss'
const CFO = 'user-cfo'
const BOOKKEEPER = 'user-bookkeeper'
const EMPLOYEE_LOGIN = 'user-employee'

const POLICY: AttestPolicy = {
  enabled: true,
  threshold_amount: 1000,
  mode: 'any',
  attesters: [BOSS, CFO, EMPLOYEE_LOGIN],
  preparer_may_attest: true,
  two_step_from_sek: null,
  expense_claims: true,
  updated_by: null,
  updated_at: null,
}

function claim(id: string, overrides: Record<string, unknown> = {}) {
  return { id, user_id: BOOKKEEPER, amount_sek: 2500, status: 'registered', employee_id: 'emp-1', ...overrides }
}

function approval(user_id: string, decided_at = '2026-12-01T10:00:00Z') {
  return { id: `a-${user_id}-${decided_at}`, expense_claim_id: 'claim-1', user_id, decision: 'approved', comment: null, decided_at }
}

let session: ReturnType<typeof createTableMockSupabase>

function sessionWith(tables: { claims?: unknown; trail?: unknown; method?: string }) {
  session = createTableMockSupabase({
    company_settings: { data: { accounting_method: tables.method ?? 'accrual' } },
    expense_claims: { data: 'claims' in tables ? tables.claims : [] },
    expense_claim_attestations: Array.isArray(tables.trail) && Array.isArray(tables.trail[0]) ? (tables.trail as unknown[][]).map((data) => ({ data })) : { data: tables.trail ?? [] },
  })
  return session.supabase as unknown as SupabaseClient
}

function ctx(supabase: SupabaseClient, userId: string) {
  return { supabase, companyId: 'company-1', userId, log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } as never
}

beforeEach(() => {
  vi.clearAllMocks()
  service.reset()
  service.setTable('company_members', {
    data: [
      { user_id: BOSS, role: 'owner' },
      { user_id: CFO, role: 'viewer' },
      { user_id: BOOKKEEPER, role: 'member' },
      { user_id: EMPLOYEE_LOGIN, role: 'member' },
    ],
  })
  service.setTable('employee_logins', { data: [{ employee_id: 'emp-1', user_id: EMPLOYEE_LOGIN }] })
  service.setTable('expense_claim_attestations', { data: null })
  policyRead.loadAttestPolicy.mockResolvedValue(POLICY)
  policyRead.loadAttestLimits.mockResolvedValue(new Map())
})

describe('expenseClaimAttestStep', () => {
  it('attests utlägg only where the invoices are attested and the switch is on', () => {
    expect(expenseClaimAttestStep(POLICY, 'accrual')).toBe(true)
    expect(expenseClaimAttestStep(POLICY, 'cash')).toBe(false)
    expect(expenseClaimAttestStep({ ...POLICY, expense_claims: false }, 'accrual')).toBe(false)
    expect(expenseClaimAttestStep({ ...POLICY, expense_claims: undefined }, 'accrual')).toBe(false)
    expect(expenseClaimAttestStep({ ...POLICY, enabled: false }, 'accrual')).toBe(false)
  })
})

describe('expenseClaimPolicy', () => {
  it('holds out the claimant as attester and substitute, never lets the registrant attest, and routes no förattest or supplier', () => {
    const policy = expenseClaimPolicy(
      {
        ...POLICY,
        pre_attesters: [CFO],
        supplier_rules: { 'supplier-1': { mode: 'always' } as never },
        substitutes: [
          { attester_user_id: BOSS, substitute_user_id: EMPLOYEE_LOGIN } as never,
          { attester_user_id: BOSS, substitute_user_id: CFO } as never,
        ],
      },
      true,
      new Set([EMPLOYEE_LOGIN]),
    )
    expect(policy.attesters).toEqual([BOSS, CFO])
    expect(policy.preparer_may_attest).toBe(false)
    expect(policy.pre_attesters).toBeUndefined()
    expect(policy.supplier_rules).toBeUndefined()
    expect(policy.substitutes).toEqual([{ attester_user_id: BOSS, substitute_user_id: CFO }])
  })
})

describe('loadCompanyAttestsExpenseClaims', () => {
  it('reads the switch and the accounting method', async () => {
    expect(await loadCompanyAttestsExpenseClaims(sessionWith({}), 'company-1')).toBe(true)
    expect(await loadCompanyAttestsExpenseClaims(sessionWith({ method: 'cash' }), 'company-1')).toBe(false)
    policyRead.loadAttestPolicy.mockResolvedValue({ ...POLICY, expense_claims: false })
    expect(await loadCompanyAttestsExpenseClaims(sessionWith({}), 'company-1')).toBe(false)
  })

  it('throws when it cannot read the policy, so no payment reads "no attest" from an error', async () => {
    policyRead.loadAttestPolicy.mockRejectedValue(new Error('read failed'))
    await expect(loadCompanyAttestsExpenseClaims(sessionWith({}), 'company-1')).rejects.toThrow('read failed')
  })
})

describe('loadExpenseClaimSwitchOn', () => {
  it('is the policy and its switch, whatever the accounting method', async () => {
    expect(await loadExpenseClaimSwitchOn(sessionWith({ method: 'cash' }), 'company-1')).toBe(true)
    policyRead.loadAttestPolicy.mockResolvedValue({ ...POLICY, expense_claims: false })
    expect(await loadExpenseClaimSwitchOn(sessionWith({}), 'company-1')).toBe(false)
    policyRead.loadAttestPolicy.mockResolvedValue({ ...POLICY, enabled: false })
    expect(await loadExpenseClaimSwitchOn(sessionWith({}), 'company-1')).toBe(false)
  })
})

describe('loadAttestBlockedExpenseClaimIds', () => {
  it('holds back the registered claims at or above the threshold that nobody has attested', async () => {
    const supabase = sessionWith({
      claims: [
        claim('claim-1'),
        claim('claim-small', { amount_sek: 400 }),
        claim('claim-attested'),
        claim('claim-paid', { status: 'paid' }),
      ],
      trail: [{ ...approval(BOSS), expense_claim_id: 'claim-attested' }],
    })
    const blocked = await loadAttestBlockedExpenseClaimIds(supabase, 'company-1', ['claim-1', 'claim-small', 'claim-attested', 'claim-paid'])
    expect([...blocked]).toEqual(['claim-1'])
  })

  it('holds back nothing, and reads no claim, where the company does not attest utlägg', async () => {
    policyRead.loadAttestPolicy.mockResolvedValue({ ...POLICY, expense_claims: false })
    const supabase = sessionWith({ claims: [claim('claim-1')] })
    expect((await loadAttestBlockedExpenseClaimIds(supabase, 'company-1', ['claim-1'])).size).toBe(0)
    expect(session.tables()).not.toContain('expense_claims')
  })

  it('does not count an approval given in an attester\'s place by a user who has since held the claimant\'s login', async () => {
    // CFO approved as BOSS's substitute; CFO's user later held the employee's own login.
    const byClaimant = { ...approval(CFO), on_behalf_of: BOSS }
    service.setTable('employee_logins', {
      data: [
        { employee_id: 'emp-1', user_id: EMPLOYEE_LOGIN },
        { employee_id: 'emp-1', user_id: CFO },
      ],
    })
    const held = sessionWith({ claims: [claim('claim-1')], trail: [byClaimant] })
    expect([...(await loadAttestBlockedExpenseClaimIds(held, 'company-1', ['claim-1']))]).toEqual(['claim-1'])

    // The same approval by a user who never held it counts as BOSS's.
    service.setTable('employee_logins', { data: [{ employee_id: 'emp-1', user_id: EMPLOYEE_LOGIN }] })
    const counted = sessionWith({ claims: [claim('claim-1')], trail: [byClaimant] })
    expect((await loadAttestBlockedExpenseClaimIds(counted, 'company-1', ['claim-1'])).size).toBe(0)
  })

  it('does not count the approval of an attester who has left the company', async () => {
    const supabase = sessionWith({ claims: [claim('claim-1')], trail: [approval('user-gone')] })
    policyRead.loadAttestPolicy.mockResolvedValue({ ...POLICY, attesters: [...POLICY.attesters, 'user-gone'] })
    expect([...(await loadAttestBlockedExpenseClaimIds(supabase, 'company-1', ['claim-1']))]).toEqual(['claim-1'])
  })
})

describe('withExpenseClaimAttest', () => {
  it('shows an attester the claim waiting with Attestera open, and the claimant and the registrant without it', async () => {
    const claims = [claim('claim-1'), claim('claim-small', { amount_sek: 400 })]
    const forBoss = await withExpenseClaimAttest(sessionWith({ claims }), 'company-1', BOSS, claims)
    expect(forBoss[0].attest).toMatchObject({ status: 'waiting', can_approve: true, can_reject: true, approvals_needed: 1, blocked: false })
    expect(forBoss[1].attest).toBeNull()

    const forEmployee = await withExpenseClaimAttest(sessionWith({ claims }), 'company-1', EMPLOYEE_LOGIN, claims)
    expect(forEmployee[0].attest).toMatchObject({ status: 'waiting', can_approve: false, can_reject: false })

    const forRegistrant = await withExpenseClaimAttest(sessionWith({ claims }), 'company-1', BOOKKEEPER, claims)
    expect(forRegistrant[0].attest).toMatchObject({ status: 'waiting', can_approve: false })
  })

  it('shows a Neka with its comment until someone approves', async () => {
    const claims = [claim('claim-1')]
    const rejected = await withExpenseClaimAttest(
      sessionWith({ claims, trail: [{ ...approval(BOSS), decision: 'rejected', comment: 'Kvittot saknas' }] }),
      'company-1',
      CFO,
      claims,
    )
    expect(rejected[0].attest).toMatchObject({ status: 'rejected', rejection_comment: 'Kvittot saknas', can_approve: true })
  })

  it('says nobody can attest a claim whose only attester is the employee it is owed to', async () => {
    policyRead.loadAttestPolicy.mockResolvedValue({ ...POLICY, attesters: [EMPLOYEE_LOGIN] })
    const claims = [claim('claim-1')]
    const [row] = await withExpenseClaimAttest(sessionWith({ claims }), 'company-1', BOSS, claims)
    expect(row.attest).toMatchObject({ status: 'waiting', blocked: true, can_approve: false })
  })

  it('leaves every claim without attest where the company does not attest utlägg', async () => {
    policyRead.loadAttestPolicy.mockResolvedValue({ ...POLICY, enabled: false })
    const claims = [claim('claim-1')]
    expect((await withExpenseClaimAttest(sessionWith({ claims }), 'company-1', BOSS, claims))[0].attest).toBeNull()
  })
})

describe('decideExpenseClaimAttest', () => {
  it('records an attester\'s approval as the service role, and the claim is attested', async () => {
    const supabase = sessionWith({ claims: claim('claim-1'), trail: [[], [approval(BOSS)]] })
    const outcome = await decideExpenseClaimAttest(ctx(supabase, BOSS), { claimId: 'claim-1', decision: 'approved', comment: '  ' })
    expect(outcome).toEqual({
      ok: true,
      data: {
        claim_id: 'claim-1',
        decision: 'approved',
        attest: { status: 'attested', can_approve: false, can_reject: false, blocked: false, approvals_needed: 0, rejection_comment: null },
      },
    })
    expect(service.payloads('expense_claim_attestations', 'insert')).toEqual([
      {
        company_id: 'company-1',
        expense_claim_id: 'claim-1',
        user_id: BOSS,
        decision: 'approved',
        comment: null,
        source: 'app',
        step: 1,
        limit_sek: null,
        on_behalf_of: null,
      },
    ])
    expect(session.payloads('expense_claim_attestations', 'insert')).toEqual([])
  })

  it('answers a saved decision as saved when its state after cannot be read', async () => {
    session = createTableMockSupabase({
      company_settings: { data: { accounting_method: 'accrual' } },
      expense_claims: { data: claim('claim-1') },
      expense_claim_attestations: [{ data: [] }, { data: null, error: { message: 'read failed' } }],
    })
    const outcome = await decideExpenseClaimAttest(ctx(session.supabase as unknown as SupabaseClient, BOSS), {
      claimId: 'claim-1',
      decision: 'approved',
    })
    expect(outcome).toEqual({ ok: true, data: { claim_id: 'claim-1', decision: 'approved', attest: null } })
    expect(service.payloads('expense_claim_attestations', 'insert')).toHaveLength(1)
  })

  it('refuses the registrant, even where the policy lets a preparer attest invoices', async () => {
    const supabase = sessionWith({ claims: claim('claim-1', { user_id: BOSS }) })
    expect(await decideExpenseClaimAttest(ctx(supabase, BOSS), { claimId: 'claim-1', decision: 'approved' })).toEqual({
      ok: false,
      code: 'EXPENSE_CLAIM_ATTEST_NOT_ALLOWED',
      details: { reason: 'registrant' },
    })
    expect(service.payloads('expense_claim_attestations', 'insert')).toEqual([])
  })

  it('refuses the employee the claim is owed to, on Attestera and on Neka', async () => {
    for (const decision of ['approved', 'rejected'] as const) {
      const supabase = sessionWith({ claims: claim('claim-1') })
      expect(await decideExpenseClaimAttest(ctx(supabase, EMPLOYEE_LOGIN), { claimId: 'claim-1', decision })).toEqual({
        ok: false,
        code: 'EXPENSE_CLAIM_ATTEST_NOT_ALLOWED',
        details: { reason: 'claimant' },
      })
    }
    expect(service.payloads('expense_claim_attestations', 'insert')).toEqual([])
  })

  it('refuses a login the employee held before, revoked since: nobody attests their own utlägg', async () => {
    // The employee's earlier login, revoked, belongs to a member who attests.
    service.setTable('employee_logins', {
      data: [
        { employee_id: 'emp-1', user_id: CFO },
        { employee_id: 'emp-1', user_id: EMPLOYEE_LOGIN },
      ],
    })
    const supabase = sessionWith({ claims: claim('claim-1') })
    expect(await decideExpenseClaimAttest(ctx(supabase, CFO), { claimId: 'claim-1', decision: 'approved' })).toEqual({
      ok: false,
      code: 'EXPENSE_CLAIM_ATTEST_NOT_ALLOWED',
      details: { reason: 'claimant' },
    })
    const claims = [claim('claim-1')]
    const [row] = await withExpenseClaimAttest(sessionWith({ claims }), 'company-1', CFO, claims)
    expect(row.attest).toMatchObject({ status: 'waiting', can_approve: false, can_reject: false })
    expect(service.payloads('expense_claim_attestations', 'insert')).toEqual([])
  })

  it('refuses the person who reported it through a login of their own without being employed, and nobody else', async () => {
    service.setTable('employee_expense_reports', { data: [{ expense_claim_id: 'claim-1', requested_by: CFO }] })
    const owedByName = claim('claim-1', { employee_id: null })
    const refused = await decideExpenseClaimAttest(ctx(sessionWith({ claims: owedByName }), CFO), { claimId: 'claim-1', decision: 'approved' })
    expect(refused).toEqual({ ok: false, code: 'EXPENSE_CLAIM_ATTEST_NOT_ALLOWED', details: { reason: 'claimant' } })
    expect(service.payloads('expense_claim_attestations', 'insert')).toEqual([])

    const supabase = sessionWith({ claims: owedByName, trail: [[], [approval(BOSS)]] })
    expect(await decideExpenseClaimAttest(ctx(supabase, BOSS), { claimId: 'claim-1', decision: 'approved' })).toMatchObject({ ok: true })
  })

  it('refuses an attester whose limit does not cover the amount', async () => {
    policyRead.loadAttestLimits.mockResolvedValue(new Map([[CFO, 2000]]))
    const supabase = sessionWith({ claims: claim('claim-1') })
    expect(await decideExpenseClaimAttest(ctx(supabase, CFO), { claimId: 'claim-1', decision: 'approved' })).toEqual({
      ok: false,
      code: 'EXPENSE_CLAIM_ATTEST_LIMIT_EXCEEDED',
      details: { limit_sek: 2000, amount_sek: 2500 },
    })
  })

  it('needs two attesters from the two-step amount: the first approval leaves the claim waiting', async () => {
    policyRead.loadAttestPolicy.mockResolvedValue({ ...POLICY, two_step_from_sek: 2000 })
    const supabase = sessionWith({ claims: claim('claim-1'), trail: [[], [approval(BOSS)]] })
    const outcome = await decideExpenseClaimAttest(ctx(supabase, BOSS), { claimId: 'claim-1', decision: 'approved' })
    expect(outcome).toMatchObject({ ok: true, data: { attest: { status: 'waiting', approvals_needed: 1, can_approve: false } } })
  })

  it('records a Neka with its comment', async () => {
    const supabase = sessionWith({ claims: claim('claim-1') })
    const outcome = await decideExpenseClaimAttest(ctx(supabase, CFO), { claimId: 'claim-1', decision: 'rejected', comment: ' Kvittot saknas ' })
    expect(outcome.ok).toBe(true)
    expect(service.payloads('expense_claim_attestations', 'insert')).toEqual([
      expect.objectContaining({ user_id: CFO, decision: 'rejected', comment: 'Kvittot saknas', step: null, limit_sek: null }),
    ])
  })

  it('takes no more decisions once the claim is attested', async () => {
    const supabase = sessionWith({ claims: claim('claim-1'), trail: [approval(BOSS)] })
    expect(await decideExpenseClaimAttest(ctx(supabase, CFO), { claimId: 'claim-1', decision: 'rejected' })).toEqual({
      ok: false,
      code: 'EXPENSE_CLAIM_ALREADY_ATTESTED',
    })
  })

  it('answers a claim that needs no attest, a paid one and one the company does not have', async () => {
    expect(await decideExpenseClaimAttest(ctx(sessionWith({ claims: claim('claim-1', { amount_sek: 400 }) }), BOSS), { claimId: 'claim-1', decision: 'approved' })).toEqual({
      ok: false,
      code: 'EXPENSE_CLAIM_ATTEST_NOT_REQUIRED',
    })
    expect(await decideExpenseClaimAttest(ctx(sessionWith({ claims: claim('claim-1', { status: 'paid' }) }), BOSS), { claimId: 'claim-1', decision: 'approved' })).toEqual({
      ok: false,
      code: 'EXPENSE_CLAIM_ATTEST_ALREADY_PAID',
    })
    expect(await decideExpenseClaimAttest(ctx(sessionWith({ claims: null }), BOSS), { claimId: 'claim-1', decision: 'approved' })).toEqual({
      ok: false,
      code: 'EXPENSE_CLAIM_NOT_FOUND',
    })
    policyRead.loadAttestPolicy.mockResolvedValue({ ...POLICY, expense_claims: false })
    expect(await decideExpenseClaimAttest(ctx(sessionWith({ claims: claim('claim-1') }), BOSS), { claimId: 'claim-1', decision: 'approved' })).toEqual({
      ok: false,
      code: 'EXPENSE_CLAIM_ATTEST_NOT_REQUIRED',
    })
    expect(service.payloads('expense_claim_attestations', 'insert')).toEqual([])
  })
})
