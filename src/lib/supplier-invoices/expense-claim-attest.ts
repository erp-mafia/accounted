/**
 * Attest of utlägg (expense claims) before their payout: the supplier
 * invoices' attest policy (./attest-policy.ts) applied to a claim, where the
 * company has switched it on (company_attest_policies.expense_claims,
 * migration 20261216080700).
 *
 * The step (expenseClaimAttestStep): a company attests its utlägg where it
 * attests its supplier invoices (companyAttestsSupplierInvoices:
 * faktureringsmetoden with the policy on) and the switch is on. Then a claim
 * at or above the policy's threshold needs attest by its attesters, any or
 * all, two of them from the two-step amount, at least one whose limit (the
 * invoices' limits, scope supplier_invoice) covers the amount, a substitute
 * in an attester's place while the substitution runs. Until the policy is
 * met the claim is not paid through the bank (lib/expenses/bank-payment.ts)
 * or put on a payslip (lib/salary/expense-claim-lines.ts): both ask
 * PAYMENT_ATTEST_GATE (lib/composition/payment-attest-gate.ts), which reads
 * loadAttestBlockedExpenseClaimIds here. Recording a payout that has already
 * happened (Betala ut, a bank row matched to the claims) is not held, as a
 * supplier invoice's Markera som betald is not.
 *
 * What differs from an invoice:
 *   - Who registered the claim never attests it, whatever
 *     preparer_may_attest says, and neither does the employee it is owed to
 *     where their own login (employee_logins, a revoked one too) is also a
 *     member who attests: nobody attests their own utlägg. The same holds
 *     for a person who is not employed and reported the expense through
 *     their own login (lib/expenses/expense-submitters.ts). A claim typed
 *     for an owner or a member names no login, so there only who registered
 *     it is held out.
 *   - No förattest and no rules per supplier: a claim has no supplier, and
 *     its projects route nothing. Left out on purpose.
 *   - No marker: whether a claim is attested is read from its decisions each
 *     time, under the policy as it stands, so an attester who leaves the
 *     company or a limit that is lowered holds a claim again until someone
 *     else attests. Once attested, a claim takes no more decisions. A claim
 *     is always in SEK.
 *
 * Writes: a decision goes to expense_claim_attestations as the service role
 * after the rules here said yes; the trail is append only and no session
 * writes it.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { isExpenseClaimAttestRole } from '@/lib/auth/invoicer-role'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { createServiceClient } from '@/lib/supabase/server'
import { chunk } from '@/lib/utils'
import {
  attestProgress,
  currentRound,
  latestRejection,
  ruleOnApproval,
  ruleOnRejection,
  type AttestationRecord,
  type AttestDecision,
  type AttestInvoiceFacts,
  type AttestLimits,
  type AttestPolicy,
  type AttestProgress,
  type AttestRuling,
  type AttestSource,
} from './attest-policy'
import { loadAttestLimits, loadAttestPolicy } from './attest-policy-read'
import { companyAttestsSupplierInvoices } from './lifecycle'

/** The claim columns the rules read. */
const CLAIM_COLUMNS = 'id, user_id, amount_sek, status, employee_id'

/** The facts of a claim the rules read. */
export interface ExpenseClaimAttestFacts {
  id: string
  /** Who registered the claim. */
  user_id: string
  amount_sek: number | string
  status: string
  /** The employee it is owed to; null for an owner's claim. */
  employee_id: string | null
}

/** Where the attest of a claim stands, as a list shows it to the signed-in user. */
export interface ExpenseClaimAttestView {
  /** attested: the policy is met. rejected: the latest decision was a Neka and nobody has approved since. waiting: neither. */
  status: 'waiting' | 'attested' | 'rejected'
  /** The signed-in user may attest it now. */
  can_approve: boolean
  /** The signed-in user may Neka it now. */
  can_reject: boolean
  /** Nobody can attest it under the policy as it stands (no attester left, none whose limit covers it, fewer than two). */
  blocked: boolean
  /** How many more approvals it needs. */
  approvals_needed: number
  /** The comment of the Neka, while rejected. */
  rejection_comment: string | null
}

/**
 * True when the company attests its utlägg: where it attests its supplier
 * invoices (faktureringsmetoden with the policy on), with the switch on.
 */
export function expenseClaimAttestStep(
  policy: Pick<AttestPolicy, 'enabled' | 'expense_claims'>,
  accountingMethod: string | null | undefined,
): boolean {
  return companyAttestsSupplierInvoices(accountingMethod, policy.enabled) && policy.expense_claims === true
}

/**
 * The policy as it governs one claim: on when the company attests utlägg
 * (`step`), without the förattest and the rules per supplier, the registrant
 * never an attester, and the claimant's own logins neither an attester nor a
 * substitute.
 */
export function expenseClaimPolicy(policy: AttestPolicy, step: boolean, claimantUserIds: ReadonlySet<string>): AttestPolicy {
  const out: AttestPolicy = {
    enabled: step,
    threshold_amount: policy.threshold_amount,
    mode: policy.mode,
    attesters: policy.attesters.filter((id) => !claimantUserIds.has(id)),
    preparer_may_attest: false,
    two_step_from_sek: policy.two_step_from_sek,
    updated_by: policy.updated_by,
    updated_at: policy.updated_at,
  }
  const substitutes = (policy.substitutes ?? []).filter((s) => !claimantUserIds.has(s.substitute_user_id))
  if (substitutes.length > 0) out.substitutes = substitutes
  return out
}

/** A claim as the rules read an invoice: in SEK, never a credit, no supplier. */
export function expenseClaimFacts(claim: Pick<ExpenseClaimAttestFacts, 'user_id' | 'amount_sek'>): AttestInvoiceFacts {
  const amount = Number(claim.amount_sek)
  return { user_id: claim.user_id, supplier_id: null, is_credit_note: false, currency: 'SEK', total: amount, total_sek: amount }
}

/**
 * The decisions that count on a claim: an approval by a user who has held
 * the claimant's own login never counts, also one given in an attester's
 * place before that login was theirs. A Neka stays: it only holds.
 */
export function expenseClaimCountedTrail<T extends Pick<AttestationRecord, 'user_id' | 'decision'>>(
  attestations: readonly T[],
  claimantUserIds: ReadonlySet<string>,
): T[] {
  return attestations.filter((row) => row.decision !== 'approved' || !claimantUserIds.has(row.user_id))
}

/**
 * Where the attest of a claim stands. The accounting method is in `step`
 * already, so the rules are asked with none.
 */
export function expenseClaimAttestProgress(
  policy: AttestPolicy,
  step: boolean,
  claim: Pick<ExpenseClaimAttestFacts, 'user_id' | 'amount_sek'>,
  claimantUserIds: ReadonlySet<string>,
  attestations: readonly AttestationRecord[],
  activeMembers?: ReadonlySet<string>,
  limits?: AttestLimits,
): AttestProgress {
  return attestProgress(
    expenseClaimPolicy(policy, step, claimantUserIds),
    null,
    expenseClaimFacts(claim),
    expenseClaimCountedTrail(attestations, claimantUserIds),
    activeMembers,
    limits,
  )
}

/** What the rules read beside the claims, for a company that attests utlägg. */
interface ClaimAttestContext {
  policy: AttestPolicy
  limits: AttestLimits
  /** Members whose attest can count (isExpenseClaimAttestRole). */
  members: ReadonlySet<string>
}

/** The policy, when the company attests its utlägg; null when it does not. Throws on a failed read. */
async function loadClaimAttestPolicy(supabase: SupabaseClient, companyId: string): Promise<AttestPolicy | null> {
  const policy = await loadAttestPolicy(supabase, companyId)
  if (!policy.enabled || policy.expense_claims !== true) return null
  const { data, error } = await supabase.from('company_settings').select('accounting_method').eq('company_id', companyId).maybeSingle()
  if (error) throw error
  const method = (data as { accounting_method?: string | null } | null)?.accounting_method ?? null
  return expenseClaimAttestStep(policy, method) ? policy : null
}

async function loadClaimAttestContext(supabase: SupabaseClient, companyId: string): Promise<ClaimAttestContext | null> {
  const policy = await loadClaimAttestPolicy(supabase, companyId)
  if (!policy) return null
  const [limits, members] = await Promise.all([loadAttestLimits(supabase, companyId), loadAttestingMembers(companyId)])
  return { policy, limits, members }
}

/** The members whose attest can count (isExpenseClaimAttestRole), read as the service role like the invoices' attest does, paged. */
async function loadAttestingMembers(companyId: string): Promise<Set<string>> {
  const service = createServiceClient()
  const rows = await fetchAllRows<{ user_id: string; role: string }>(({ from, to }) =>
    service.from('company_members').select('user_id, role').eq('company_id', companyId).order('user_id', { ascending: true }).range(from, to),
  )
  return new Set(rows.filter((m) => isExpenseClaimAttestRole(m.role)).map((m) => m.user_id))
}

/**
 * Every user who has held an employee's own login, by employee id: each
 * accepted login, a revoked one too, so a login taken away never lets its
 * user attest the employee's own utlägg. Read as the service role, paged.
 */
async function loadClaimantUsers(companyId: string, employeeIds: ReadonlyArray<string | null>): Promise<Map<string, Set<string>>> {
  const users = new Map<string, Set<string>>()
  const ids = [...new Set(employeeIds.filter((id): id is string => !!id))]
  if (ids.length === 0) return users
  const service = createServiceClient()
  for (const part of chunk(ids, ID_READ_CHUNK)) {
    const rows = await fetchAllRows<{ employee_id: string; user_id: string }>(({ from, to }) =>
      service
        .from('employee_logins')
        .select('employee_id, user_id')
        .eq('company_id', companyId)
        .in('employee_id', part)
        .not('user_id', 'is', null)
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const row of rows) users.set(row.employee_id, (users.get(row.employee_id) ?? new Set<string>()).add(row.user_id))
  }
  return users
}

/**
 * Who reported the expense of each claim that names no employee, by claim id:
 * the person it is owed to, when they are not employed and sent it in through
 * their own login. Read as the service role.
 */
async function loadReporters(companyId: string, claims: readonly ExpenseClaimAttestFacts[]): Promise<Map<string, Set<string>>> {
  const users = new Map<string, Set<string>>()
  const ids = claims.filter((claim) => !claim.employee_id).map((claim) => claim.id)
  if (ids.length === 0) return users
  const service = createServiceClient()
  for (const part of chunk(ids, ID_READ_CHUNK)) {
    // At most one report names a claim, so a slice is never past the row cap.
    const { data, error } = await service
      .from('employee_expense_reports')
      .select('expense_claim_id, requested_by')
      .eq('company_id', companyId)
      .in('expense_claim_id', part)
    if (error) throw error
    for (const row of (data ?? []) as Array<{ expense_claim_id: string; requested_by: string }>) {
      users.set(row.expense_claim_id, new Set([row.requested_by]))
    }
  }
  return users
}

/** No login: a claim owed to nobody with a login of their own. */
const NO_CLAIMANTS: ReadonlySet<string> = new Set()

/** The claims, by id, of the company. Throws on a failed read. */
async function loadClaims(supabase: SupabaseClient, companyId: string, claimIds: readonly string[]): Promise<ExpenseClaimAttestFacts[]> {
  const claims: ExpenseClaimAttestFacts[] = []
  for (const part of chunk([...new Set(claimIds)], ID_READ_CHUNK)) {
    const { data, error } = await supabase.from('expense_claims').select(CLAIM_COLUMNS).eq('company_id', companyId).in('id', part)
    if (error) throw error
    claims.push(...((data ?? []) as ExpenseClaimAttestFacts[]))
  }
  return claims
}

/**
 * Every decision on the claims, by claim id, oldest first. Paged past the
 * PostgREST row cap, so a long trail never loses its latest rejection.
 * Throws on a failed read.
 */
export async function loadExpenseClaimAttestTrails(
  supabase: SupabaseClient,
  companyId: string,
  claimIds: readonly string[],
): Promise<Map<string, AttestationRecord[]>> {
  const trails = new Map<string, AttestationRecord[]>()
  for (const part of chunk([...new Set(claimIds)], ID_READ_CHUNK)) {
    type TrailRow = AttestationRecord & { expense_claim_id: string }
    const rows = await fetchAllRows<TrailRow>(({ from, to }) =>
      supabase
        .from('expense_claim_attestations')
        .select('id, expense_claim_id, user_id, decision, comment, source, decided_at, step, on_behalf_of')
        .eq('company_id', companyId)
        .in('expense_claim_id', part)
        .order('decided_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const row of rows) {
      const trail = trails.get(row.expense_claim_id) ?? []
      trail.push(row)
      trails.set(row.expense_claim_id, trail)
    }
  }
  return trails
}

/** One claim's attest under the context: its progress, and who it is owed to. */
interface ClaimAttestState {
  claim: ExpenseClaimAttestFacts
  /** The users who have held the claimant's own login, or reported the expense through it: never attesters of the claim. */
  claimants: ReadonlySet<string>
  trail: AttestationRecord[]
  progress: AttestProgress
}

async function claimAttestStates(
  supabase: SupabaseClient,
  companyId: string,
  context: ClaimAttestContext,
  claims: readonly ExpenseClaimAttestFacts[],
): Promise<ClaimAttestState[]> {
  const [claimants, reporters, trails] = await Promise.all([
    loadClaimantUsers(companyId, claims.map((c) => c.employee_id)),
    loadReporters(companyId, claims),
    loadExpenseClaimAttestTrails(supabase, companyId, claims.map((c) => c.id)),
  ])
  return claims.map((claim) => {
    const claimantUsers = (claim.employee_id ? claimants.get(claim.employee_id) : reporters.get(claim.id)) ?? NO_CLAIMANTS
    const trail = expenseClaimCountedTrail(trails.get(claim.id) ?? [], claimantUsers)
    const progress = expenseClaimAttestProgress(context.policy, true, claim, claimantUsers, trail, context.members, context.limits)
    return { claim, claimants: claimantUsers, trail, progress }
  })
}

/**
 * True when the company attests its utlägg (expenseClaimAttestStep). Throws
 * on a failed read: a payment must not read "no attest" from an error.
 */
export async function loadCompanyAttestsExpenseClaims(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  return (await loadClaimAttestPolicy(supabase, companyId)) !== null
}

/**
 * True where the company's attest policy is on with its switch for utlägg,
 * whatever the accounting method: a claim then reaches a payslip line only
 * through the server's own write, as the service role
 * (guard_salary_line_expense_claim_link, migration 20261216080700, reads the
 * same two columns). Throws on a failed read.
 */
export async function loadExpenseClaimSwitchOn(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  const policy = await loadAttestPolicy(supabase, companyId)
  return policy.enabled && policy.expense_claims === true
}

/**
 * The registered claims among `claimIds` that a payout must leave out: the
 * policy requires attest for them and it has not been given. Empty when the
 * company does not attest utlägg; a claim not found is not in it. Throws when
 * it cannot tell.
 */
export async function loadAttestBlockedExpenseClaimIds(
  supabase: SupabaseClient,
  companyId: string,
  claimIds: readonly string[],
): Promise<Set<string>> {
  if (claimIds.length === 0) return new Set()
  const context = await loadClaimAttestContext(supabase, companyId)
  if (!context) return new Set()
  const claims = (await loadClaims(supabase, companyId, claimIds)).filter((c) => c.status === 'registered')
  const states = await claimAttestStates(supabase, companyId, context, claims)
  return new Set(states.filter((s) => s.progress.required && !s.progress.satisfied).map((s) => s.claim.id))
}

function viewOf(context: ClaimAttestContext, state: ClaimAttestState, userId: string): ExpenseClaimAttestView | null {
  const { claim, claimants, trail, progress } = state
  if (!progress.required) return null
  const policy = expenseClaimPolicy(context.policy, true, claimants)
  const facts = expenseClaimFacts(claim)
  const rejection = latestRejection(trail)
  const rejected = !progress.satisfied && rejection !== null && currentRound(trail).length === 0
  const open = !progress.satisfied && !claimants.has(userId)
  return {
    status: progress.satisfied ? 'attested' : rejected ? 'rejected' : 'waiting',
    can_approve: open && ruleOnApproval(policy, null, facts, trail, userId, context.members, { limits: context.limits }).kind === 'record',
    can_reject: open && ruleOnRejection(policy, null, facts, userId, context.members).kind === 'record',
    blocked: !progress.satisfied && progress.blocked,
    approvals_needed: progress.approvals_needed,
    rejection_comment: rejected ? (rejection?.comment ?? null) : null,
  }
}

/**
 * The claims with where their attest stands for the signed-in user:
 * `attest` is null for a claim that needs none (the company does not attest
 * utlägg, it is under the threshold, or it is paid).
 */
export async function withExpenseClaimAttest<T extends ExpenseClaimAttestFacts>(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  claims: T[],
): Promise<Array<T & { attest: ExpenseClaimAttestView | null }>> {
  const registered = claims.filter((c) => c.status === 'registered')
  const context = registered.length > 0 ? await loadClaimAttestContext(supabase, companyId) : null
  if (!context) return claims.map((claim) => ({ ...claim, attest: null }))
  const views = new Map(
    (await claimAttestStates(supabase, companyId, context, registered)).map((state) => [state.claim.id, viewOf(context, state, userId)] as const),
  )
  return claims.map((claim) => ({ ...claim, attest: views.get(claim.id) ?? null }))
}

export interface DecideExpenseClaimAttestInput {
  claimId: string
  decision: AttestDecision
  comment?: string | null
  source?: AttestSource
}

export interface DecidedExpenseClaimAttest {
  claim_id: string
  decision: AttestDecision
  /** Where the attest stands after the decision. */
  attest: ExpenseClaimAttestView | null
}

function refusalOf(ruling: Extract<AttestRuling, { kind: 'refused' }>): OperationOutcome<DecidedExpenseClaimAttest> {
  if (ruling.code === 'ATTEST_ALREADY_GIVEN') return { ok: false, code: 'EXPENSE_CLAIM_ATTEST_ALREADY_GIVEN' }
  if (ruling.code === 'ATTEST_LIMIT_EXCEEDED') {
    return { ok: false, code: 'EXPENSE_CLAIM_ATTEST_LIMIT_EXCEEDED', details: { limit_sek: ruling.limit_sek, amount_sek: ruling.amount_sek } }
  }
  return { ok: false, code: 'EXPENSE_CLAIM_ATTEST_NOT_ALLOWED', details: { reason: ruling.reason } }
}

/**
 * Attest or Neka a registered claim as the signed-in user. The claim is read
 * on the caller's session (RLS: a member of the company), the rules decide,
 * and the decision is recorded as the service role. A Neka starts the round
 * over: approvals before it stop counting.
 */
export async function decideExpenseClaimAttest(
  ctx: OperationContext,
  input: DecideExpenseClaimAttestInput,
): Promise<OperationOutcome<DecidedExpenseClaimAttest>> {
  const { supabase, companyId, userId } = ctx
  const { data, error } = await supabase.from('expense_claims').select(CLAIM_COLUMNS).eq('company_id', companyId).eq('id', input.claimId).maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR', error }
  if (!data) return { ok: false, code: 'EXPENSE_CLAIM_NOT_FOUND' }
  const claim = data as ExpenseClaimAttestFacts
  if (claim.status !== 'registered') return { ok: false, code: 'EXPENSE_CLAIM_ATTEST_ALREADY_PAID' }
  const context = await loadClaimAttestContext(supabase, companyId)
  if (!context) return { ok: false, code: 'EXPENSE_CLAIM_ATTEST_NOT_REQUIRED' }
  const [state] = await claimAttestStates(supabase, companyId, context, [claim])
  if (!state.progress.required) return { ok: false, code: 'EXPENSE_CLAIM_ATTEST_NOT_REQUIRED' }
  if (state.progress.satisfied) return { ok: false, code: 'EXPENSE_CLAIM_ALREADY_ATTESTED' }
  if (state.claimants.has(userId)) return { ok: false, code: 'EXPENSE_CLAIM_ATTEST_NOT_ALLOWED', details: { reason: 'claimant' } }

  const policy = expenseClaimPolicy(context.policy, true, state.claimants)
  const facts = expenseClaimFacts(claim)
  let decided: { step: number | null; limit_sek: number | null; on_behalf_of: string | null }
  if (input.decision === 'approved') {
    const ruling = ruleOnApproval(policy, null, facts, state.trail, userId, context.members, { limits: context.limits })
    if (ruling.kind === 'unrestricted') return { ok: false, code: 'EXPENSE_CLAIM_ATTEST_NOT_REQUIRED' }
    if (ruling.kind === 'refused') return refusalOf(ruling)
    decided = { step: ruling.step, limit_sek: ruling.limitSek, on_behalf_of: ruling.onBehalfOf ?? null }
  } else {
    const ruling = ruleOnRejection(policy, null, facts, userId, context.members)
    if (ruling.kind === 'unrestricted') return { ok: false, code: 'EXPENSE_CLAIM_ATTEST_NOT_REQUIRED' }
    if (ruling.kind === 'refused') return refusalOf(ruling)
    decided = { step: null, limit_sek: null, on_behalf_of: ruling.onBehalfOf ?? null }
  }

  const { error: insertError } = await createServiceClient()
    .from('expense_claim_attestations')
    .insert({
      company_id: companyId,
      expense_claim_id: claim.id,
      user_id: userId,
      decision: input.decision,
      comment: input.comment?.trim() || null,
      source: input.source ?? 'app',
      step: decided.step,
      limit_sek: decided.limit_sek,
      on_behalf_of: decided.on_behalf_of,
    })
  if (insertError) return { ok: false, code: 'INTERNAL_ERROR', error: insertError }

  // The decision is saved: a failed read of where it leaves the claim answers
  // without the view (the page reloads the list), never as a failed save.
  let attest: ExpenseClaimAttestView | null = null
  try {
    const [after] = await claimAttestStates(supabase, companyId, context, [claim])
    attest = viewOf(context, after, userId)
  } catch (err) {
    ctx.log.warn('expense claim attest saved; its state after the decision was not read', {
      claim_id: claim.id,
      message: err instanceof Error ? err.message : String(err),
    })
  }
  return { ok: true, data: { claim_id: claim.id, decision: input.decision, attest } }
}
