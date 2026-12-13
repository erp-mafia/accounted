/**
 * A proposal's BankID link decides nothing on its own: the signature must
 * bind the proposal as it is now, the BankID must belong to an account with a
 * proven address, and that account must be one that may approve the
 * company's proposals today. Only then is the proposal committed as that
 * person's approval (or rejected), once, with the evidence on the link.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const provider = {
  startBankIdSignature: vi.fn(),
  pollBankIdSignature: vi.fn(),
  cancelBankIdSignature: vi.fn(),
}
vi.mock('@/lib/signing/bankid-provider', () => ({ resolveBankIdSigning: vi.fn(async () => provider) }))
vi.mock('@/lib/pending-operations/commit', () => ({ commitPendingOperation: vi.fn() }))
vi.mock('@/lib/pending-operations/record-app-approval', () => ({ recordAppApproval: vi.fn() }))
vi.mock('@/lib/pending-operations/reject', () => ({ rejectPendingOperations: vi.fn() }))
vi.mock('@/lib/company/company-access', () => ({ readLiveMembership: vi.fn() }))
vi.mock('@/lib/entitlements/multi-user', () => ({ isMembershipActive: vi.fn() }))
vi.mock('@/lib/pending-operations/bankid-link/subject', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../subject')>()),
  loadDecisionSubject: vi.fn(),
}))

import { hashPersonalNumber } from '@/lib/auth/bankid'
import { readLiveMembership } from '@/lib/company/company-access'
import { isMembershipActive } from '@/lib/entitlements/multi-user'
import type { Logger } from '@/lib/logger'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { recordAppApproval } from '@/lib/pending-operations/record-app-approval'
import { rejectPendingOperations } from '@/lib/pending-operations/reject'
import { cancelBankIdLinkDecision, pollBankIdLinkDecision, startBankIdLinkDecision } from '../decide'
import type { BankIdLinkDecision, BankIdLinkRow } from '../links'
import {
  decisionPayload,
  decisionVisibleText,
  loadDecisionSubject,
  type DecisionSubject,
  type PayeeDecisionSubject,
  type PaymentOrdersDecisionSubject,
} from '../subject'

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const OP_ID = '33333333-3333-4333-8333-333333333333'
const LINK_ID = '44444444-4444-4444-8444-444444444444'
const PERSONNUMMER = '197001011234'
const NOW = Date.parse('2026-12-08T10:00:00Z')

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as unknown as Logger

function link(overrides: Partial<BankIdLinkRow> = {}): BankIdLinkRow {
  return {
    id: LINK_ID,
    company_id: COMPANY_ID,
    pending_operation_id: OP_ID,
    expires_at: '2026-12-10T10:00:00.000Z',
    created_at: '2026-12-07T10:00:00.000Z',
    bankid_session_id: 'session-1',
    bankid_session_started_at: '2026-12-08T09:59:00.000Z',
    bankid_decision: 'approve',
    last_error_code: null,
    decided_at: null,
    decision: null,
    decided_by: null,
    outcome: null,
    outcome_code: null,
    ...overrides,
  }
}

function subject(overrides: Partial<PayeeDecisionSubject> = {}): PayeeDecisionSubject {
  return {
    kind: 'supplier_payee',
    operation: {
      id: OP_ID,
      company_id: COMPANY_ID,
      operation_type: 'confirm_supplier_payee',
      status: 'pending',
      params: { supplier_invoice_id: '55555555-5555-4555-8555-555555555555' },
      created_at: '2026-12-07T09:00:00.000Z',
      actor_type: 'mcp_oauth',
      actor_label: 'Claude',
      user_id: USER_ID,
    },
    companyName: 'Exempelbolaget AB',
    supplierInvoiceId: '55555555-5555-4555-8555-555555555555',
    supplierId: '66666666-6666-4666-8666-666666666666',
    supplierName: 'Leverantören AB',
    invoiceNumber: 'F-1',
    arrivalNumber: 12,
    total: 1000,
    currency: 'SEK',
    dueDate: '2026-12-31',
    cardAccount: 'BG 5050-1055',
    invoiceAccount: 'BG 9020-0007',
    invoiceAccountKey: 'bankgiro:90200007',
    updatesSupplierCard: true,
    closed: null,
    ...overrides,
  }
}

/** A person's approval of draft payments to an account nobody confirmed, as its orders hold them now. */
function paymentsSubject(overrides: Partial<PaymentOrdersDecisionSubject> = {}): PaymentOrdersDecisionSubject {
  return {
    kind: 'payment_orders',
    operation: {
      id: OP_ID,
      company_id: COMPANY_ID,
      operation_type: 'approve_payment_orders_new_payee',
      status: 'pending',
      params: { payment_order_ids: ['77777777-7777-4777-8777-77777777777a'] },
      created_at: '2026-12-07T09:00:00.000Z',
      actor_type: 'mcp_oauth',
      actor_label: 'Claude',
      user_id: USER_ID,
    },
    companyName: 'Exempelbolaget AB',
    orders: [
      {
        paymentOrderId: '77777777-7777-4777-8777-77777777777a',
        supplierInvoiceId: null,
        invoiceNumber: null,
        payeeName: 'Anställd Ett',
        payeeAccountInText: '8327, konto som slutar på 7890',
        payeeAccountOnPage: '8327-****7890',
        accountInFull: false,
        payeeKey: 'bank_account:8327:1234567890',
        payeeCheck: 'unchecked',
        reason: 'first_salary',
        amount: 24500,
        currency: 'SEK',
        cashAccountId: '88888888-8888-4888-8888-888888888888',
        payingAccount: { name: 'Företagskonto', bank_name: 'SEB', iban: 'SE45 **** 7466' },
        payingIban: 'SE4550000000058398257466',
        executionDate: '2026-12-10',
      },
    ],
    totalAmount: 24500,
    currency: 'SEK',
    closed: null,
    ...overrides,
  }
}

/** A signature XML carrying the visible text and the payload, as BankID returns it (base64 of XML with base64 fields). */
function signatureXml(visible: string, payload: string): string {
  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')
  return b64(`<Signature><bankIdSignedData><usrVisibleData charset="UTF-8">${b64(visible)}</usrVisibleData><usrNonVisibleData>${b64(payload)}</usrNonVisibleData></bankIdSignedData></Signature>`)
}

function completedSignature(decision: BankIdLinkDecision, payloadSubject: DecisionSubject = subject()) {
  return {
    ok: true,
    data: {
      status: 'complete',
      signature: {
        personalNumber: PERSONNUMMER,
        givenName: 'Anna',
        surname: 'Andersson',
        name: 'Anna Andersson',
        completedAt: '2026-12-08T10:00:00.000Z',
        signatureXml: signatureXml(decisionVisibleText(payloadSubject, decision), decisionPayload(link(), payloadSubject, decision)),
        ocspResponse: 'b2NzcA==',
      },
    },
  }
}

interface World {
  identity?: { user_id: string; email_verified_at: string | null } | null
  consumed?: 'ok' | 'spent'
  operationStatus?: string
  /** The proposal's type, as the commit reads its row: a supplier's new bank details unless named. */
  operationType?: string
}

function service(world: World = {}) {
  const db = createTableMockSupabase({
    pending_operation_bankid_links: (calls) => {
      // Every update (lease, claim, outcome, session end) touches the one row.
      if (calls.some((c) => c.method === 'update')) return { data: [{ id: LINK_ID }] }
      return { data: [] }
    },
    bankid_identities: { data: world.identity === undefined ? { user_id: USER_ID, email_verified_at: '2026-01-01T00:00:00Z' } : world.identity },
    bankid_consumed_sessions: () => (world.consumed === 'spent' ? { error: { code: '23505', message: 'duplicate key' } } : { data: null }),
    pending_operations: {
      data: { id: OP_ID, company_id: COMPANY_ID, operation_type: world.operationType ?? 'confirm_supplier_payee', risk_level: 'high', status: world.operationStatus ?? 'pending' },
    },
  })
  const linkUpdates = () => db.calls.filter((c) => c.table === 'pending_operation_bankid_links' && c.method === 'update').map((c) => c.args[0] as Record<string, unknown>)
  return { client: db.supabase as never, linkUpdates, calls: db.calls }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(loadDecisionSubject).mockResolvedValue({ ok: true, subject: subject() })
  vi.mocked(readLiveMembership).mockResolvedValue({ role: 'member' } as never)
  vi.mocked(isMembershipActive).mockResolvedValue(true)
  vi.mocked(commitPendingOperation).mockResolvedValue({ status: 'committed', data: {} })
  vi.mocked(rejectPendingOperations).mockResolvedValue({ ok: true, outcomes: [{ id: OP_ID, outcome: 'rejected' }] })
  provider.cancelBankIdSignature.mockResolvedValue({ ok: true, data: null })
})

describe('pollBankIdLinkDecision', () => {
  it('approves the proposal as the person whose BankID it is, once, with BankID recorded as the way', async () => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve'))
    const db = service()
    const answer = await pollBankIdLinkDecision({ service: db.client, link: link(), log }, NOW)

    expect(answer).toEqual({ ok: true, data: { state: 'decided', decision: 'approve', outcome: 'committed', outcome_code: null } })
    expect(commitPendingOperation).toHaveBeenCalledTimes(1)
    const [, userId, companyId, , options] = vi.mocked(commitPendingOperation).mock.calls[0]!
    expect([userId, companyId]).toEqual([USER_ID, COMPANY_ID])
    expect(options).toMatchObject({ commitMethod: 'user_accept', actor: { type: 'user', userId: USER_ID }, keepFixableRefusals: true })
    expect(recordAppApproval).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID, commitMethod: 'user_accept', outcome: 'committed', bankIdLinkId: LINK_ID }))
    const claim = db.linkUpdates().find((u) => 'decided_at' in u)!
    expect(claim).toMatchObject({ decision: 'approve', decided_by: USER_ID })
    const evidence = claim.evidence as Record<string, unknown>
    expect(evidence).toMatchObject({ given_name: 'Anna', surname: 'Andersson', personnummer_hash: hashPersonalNumber(PERSONNUMMER), personnummer_masked: '19700101-XXXX' })
    // No field of the evidence holds the personnummer itself (only BankID's own signature does).
    expect(JSON.stringify(evidence)).not.toContain(PERSONNUMMER)
    expect(db.linkUpdates().find((u) => 'outcome' in u)).toEqual({ outcome: 'committed', outcome_code: null })
  })

  it('rejects the proposal through the one reject path, as the person', async () => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('reject'))
    const db = service()
    const answer = await pollBankIdLinkDecision({ service: db.client, link: link({ bankid_decision: 'reject' }), log }, NOW)
    expect(answer).toMatchObject({ ok: true, data: { decision: 'reject', outcome: 'rejected' } })
    expect(commitPendingOperation).not.toHaveBeenCalled()
    expect(rejectPendingOperations).toHaveBeenCalledWith(db.client, expect.objectContaining({ ids: [OP_ID], channel: 'bankid_link', actor: { userId: USER_ID, type: 'user' } }))
  })

  it.each([
    ['no account has this BankID', { identity: null }, 'BANKID_LINK_NO_ACCOUNT'],
    ['the account never proved its address', { identity: { user_id: USER_ID, email_verified_at: null } }, 'BANKID_LINK_NO_ACCOUNT'],
  ] as const)('refuses and decides nothing when %s', async (_case, world, code) => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve'))
    const db = service(world)
    const answer = await pollBankIdLinkDecision({ service: db.client, link: link(), log }, NOW)
    expect(answer).toEqual({ ok: false, code })
    expect(commitPendingOperation).not.toHaveBeenCalled()
    expect(db.linkUpdates().some((u) => 'decided_at' in u)).toBe(false)
    expect(db.linkUpdates().at(-1)).toMatchObject({ bankid_session_id: null, last_error_code: code })
  })

  it.each([
    ['not a member', null, true],
    ['a viewer', { role: 'viewer' }, true],
    ['an invoicer', { role: 'invoicer' }, true],
    ['on a dormant seat', { role: 'member' }, false],
  ] as const)('refuses someone who may not approve the proposal: %s', async (_case, membership, active) => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve'))
    vi.mocked(readLiveMembership).mockResolvedValue(membership as never)
    vi.mocked(isMembershipActive).mockResolvedValue(active)
    const db = service()
    const answer = await pollBankIdLinkDecision({ service: db.client, link: link(), log }, NOW)
    expect(answer).toEqual({ ok: false, code: 'BANKID_LINK_NOT_ALLOWED' })
    expect(commitPendingOperation).not.toHaveBeenCalled()
    expect(rejectPendingOperations).not.toHaveBeenCalled()
    expect(db.calls.some((c) => c.table === 'bankid_consumed_sessions')).toBe(false)
  })

  it('fails closed when the membership cannot be read', async () => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve'))
    vi.mocked(readLiveMembership).mockRejectedValue(new Error('connection reset'))
    const db = service()
    await expect(pollBankIdLinkDecision({ service: db.client, link: link(), log }, NOW)).rejects.toThrow('connection reset')
    expect(commitPendingOperation).not.toHaveBeenCalled()
    expect(db.linkUpdates().some((u) => 'decided_at' in u)).toBe(false)
  })

  it('decides nothing when the signature binds other accounts than the proposal holds now', async () => {
    // Signed while the card held another account: the account changed under the signer.
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve', subject({ cardAccount: 'BG 1111-2222' })))
    const db = service()
    const answer = await pollBankIdLinkDecision({ service: db.client, link: link(), log }, NOW)
    expect(answer).toEqual({ ok: false, code: 'BANKID_LINK_CHANGED' })
    expect(readLiveMembership).not.toHaveBeenCalled()
    expect(commitPendingOperation).not.toHaveBeenCalled()
  })

  it('decides nothing with a signature made while the invoice was another supplier\'s', async () => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve', subject({ supplierId: '77777777-7777-4777-8777-777777777777' })))
    const db = service()
    const answer = await pollBankIdLinkDecision({ service: db.client, link: link(), log }, NOW)
    expect(answer).toEqual({ ok: false, code: 'BANKID_LINK_CHANGED' })
    expect(commitPendingOperation).not.toHaveBeenCalled()
  })

  it('approves nothing when the invoice moves to another supplier between the signature check and the commit', async () => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve'))
    vi.mocked(loadDecisionSubject)
      .mockResolvedValueOnce({ ok: true, subject: subject() })
      .mockResolvedValueOnce({ ok: true, subject: subject({ supplierId: '77777777-7777-4777-8777-777777777777' }) })
    const db = service()
    const answer = await pollBankIdLinkDecision({ service: db.client, link: link(), log }, NOW)
    expect(commitPendingOperation).not.toHaveBeenCalled()
    expect(answer).toEqual({ ok: true, data: { state: 'decided', decision: 'approve', outcome: 'refused', outcome_code: 'BANKID_LINK_CHANGED' } })
    expect(db.linkUpdates()).toContainEqual({ outcome: 'refused', outcome_code: 'BANKID_LINK_CHANGED' })
  })

  it('decides nothing with a signature of the other decision', async () => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('reject'))
    const answer = await pollBankIdLinkDecision({ service: service().client, link: link({ bankid_decision: 'approve' }), log }, NOW)
    expect(answer).toEqual({ ok: false, code: 'BANKID_LINK_CHANGED' })
    expect(commitPendingOperation).not.toHaveBeenCalled()
  })

  it('leaves a signing another poll already spent to that poll, deciding nothing itself', async () => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve'))
    const db = service({ consumed: 'spent' })
    const answer = await pollBankIdLinkDecision({ service: db.client, link: link(), log }, NOW)
    expect(answer).toEqual({ ok: true, data: { state: 'pending', hint_code: null, qr_start_token: null, qr_start_secret: null } })
    expect(commitPendingOperation).not.toHaveBeenCalled()
    // Its session stays for the poll that spent it: nothing clears it.
    expect(db.linkUpdates().filter((u) => 'bankid_session_id' in u)).toEqual([])
  })

  it('records a commit that failed for good on the link', async () => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve'))
    vi.mocked(commitPendingOperation).mockResolvedValue({ status: 'failed', code: 'SUPPLIER_PAYEE_DECISION_FAILED', operation_status: 'rejected' })
    const db = service()
    const answer = await pollBankIdLinkDecision({ service: db.client, link: link(), log }, NOW)
    expect(answer).toMatchObject({ ok: true, data: { outcome: 'refused', outcome_code: 'SUPPLIER_PAYEE_DECISION_FAILED' } })
    expect(db.linkUpdates().find((u) => 'outcome' in u)).toEqual({ outcome: 'refused', outcome_code: 'SUPPLIER_PAYEE_DECISION_FAILED' })
  })

  it('answers a decided link as decided without asking BankID', async () => {
    const answer = await pollBankIdLinkDecision(
      { service: service().client, link: link({ decided_at: '2026-12-08T09:00:00Z', decision: 'approve', outcome: 'committed', bankid_session_id: null }), log },
      NOW,
    )
    expect(answer).toEqual({ ok: true, data: { state: 'decided', decision: 'approve', outcome: 'committed', outcome_code: null } })
    expect(provider.pollBankIdSignature).not.toHaveBeenCalled()
  })

  it('answers a decision another request is still writing as pending, then as the proposal ended', async () => {
    const decidedNow = link({ decided_at: '2026-12-08T09:59:58Z', decision: 'approve', bankid_session_id: null })
    expect(await pollBankIdLinkDecision({ service: service().client, link: decidedNow, log }, NOW)).toEqual({
      ok: true,
      data: { state: 'pending', hint_code: null, qr_start_token: null, qr_start_secret: null },
    })
    expect(await pollBankIdLinkDecision({ service: service({ operationStatus: 'committed' }).client, link: decidedNow, log }, NOW)).toEqual({
      ok: true,
      data: { state: 'decided', decision: 'approve', outcome: 'committed', outcome_code: null },
    })
    // An outcome never written, long after: the proposal still pending means it did not go through.
    const decidedLongAgo = link({ decided_at: '2026-12-08T09:00:00Z', decision: 'approve', bankid_session_id: null })
    expect(await pollBankIdLinkDecision({ service: service().client, link: decidedLongAgo, log }, NOW)).toEqual({
      ok: true,
      data: { state: 'decided', decision: 'approve', outcome: 'refused', outcome_code: 'INTERNAL_ERROR' },
    })
    expect(provider.pollBankIdSignature).not.toHaveBeenCalled()
  })

  it('refuses an expired link', async () => {
    const answer = await pollBankIdLinkDecision({ service: service().client, link: link({ expires_at: '2026-12-08T09:00:00Z' }), log }, NOW)
    expect(answer).toEqual({ ok: false, code: 'BANKID_LINK_CLOSED' })
    expect(provider.pollBankIdSignature).not.toHaveBeenCalled()
  })
})

describe('pollBankIdLinkDecision: payments to an account nobody confirmed', () => {
  const changedOrder = (changes: Partial<PaymentOrdersDecisionSubject['orders'][number]>) => paymentsSubject({ orders: [{ ...paymentsSubject().orders[0]!, ...changes }] })

  beforeEach(() => {
    vi.mocked(loadDecisionSubject).mockResolvedValue({ ok: true, subject: paymentsSubject() })
  })

  it('approves the payments as the person whose BankID it is, through the app\'s one approval of the payment proposal', async () => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve', paymentsSubject()))
    const db = service({ operationType: 'approve_payment_orders_new_payee' })
    const answer = await pollBankIdLinkDecision({ service: db.client, link: link(), log }, NOW)
    expect(answer).toEqual({ ok: true, data: { state: 'decided', decision: 'approve', outcome: 'committed', outcome_code: null } })
    expect(commitPendingOperation).toHaveBeenCalledTimes(1)
    const [, userId, companyId, operation, options] = vi.mocked(commitPendingOperation).mock.calls[0]!
    expect([userId, companyId]).toEqual([USER_ID, COMPANY_ID])
    // The proposal the commit runs is the payment proposal the link was made for.
    expect(operation).toMatchObject({ id: OP_ID, operation_type: 'approve_payment_orders_new_payee' })
    expect(options).toMatchObject({ commitMethod: 'user_accept', actor: { type: 'user', userId: USER_ID } })
  })

  it.each([
    ['another amount', { amount: 245000 }],
    ['another account', { payeeKey: 'bank_account:8327:9999999999', payeeAccountInText: '8327, konto som slutar på 9999' }],
    ['another payee', { payeeName: 'Anställd Två' }],
    ['another paying account', { cashAccountId: '99999999-9999-4999-8999-999999999999' }],
    ['another day', { executionDate: '2026-12-11' }],
  ])('decides nothing with a signature made while a payment had %s', async (_case, changes) => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve', changedOrder(changes)))
    const answer = await pollBankIdLinkDecision({ service: service().client, link: link(), log }, NOW)
    expect(answer).toEqual({ ok: false, code: 'BANKID_LINK_CHANGED' })
    expect(commitPendingOperation).not.toHaveBeenCalled()
  })

  it('approves nothing when a payment changes between the signature check and the commit', async () => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve', paymentsSubject()))
    vi.mocked(loadDecisionSubject)
      .mockResolvedValueOnce({ ok: true, subject: paymentsSubject() })
      .mockResolvedValueOnce({ ok: true, subject: changedOrder({ payeeKey: 'bank_account:8327:9999999999' }) })
    const db = service()
    const answer = await pollBankIdLinkDecision({ service: db.client, link: link(), log }, NOW)
    expect(commitPendingOperation).not.toHaveBeenCalled()
    expect(answer).toEqual({ ok: true, data: { state: 'decided', decision: 'approve', outcome: 'refused', outcome_code: 'BANKID_LINK_CHANGED' } })
  })

  it('refuses someone who may not approve proposals, on payments as on any proposal', async () => {
    provider.pollBankIdSignature.mockResolvedValue(completedSignature('approve', paymentsSubject()))
    vi.mocked(readLiveMembership).mockResolvedValue({ role: 'viewer' } as never)
    const answer = await pollBankIdLinkDecision({ service: service().client, link: link(), log }, NOW)
    expect(answer).toEqual({ ok: false, code: 'BANKID_LINK_NOT_ALLOWED' })
    expect(commitPendingOperation).not.toHaveBeenCalled()
  })
})

describe('cancelBankIdLinkDecision', () => {
  it('stops the signing it names, however the time is written', async () => {
    const db = service()
    const answer = await cancelBankIdLinkDecision({ service: db.client, link: link({ bankid_session_started_at: '2026-12-08T09:59:00+00:00' }), log }, { startedAt: '2026-12-08T09:59:00.000Z' })
    expect(answer).toEqual({ ok: true, data: { cancelled: true } })
    expect(provider.cancelBankIdSignature).toHaveBeenCalledWith('session-1')
    expect(db.linkUpdates()).toContainEqual(expect.objectContaining({ bankid_session_id: null }))
  })

  it('answers a stop after a poll claimed the decision as closed, not as stopped', async () => {
    const db = service()
    const answer = await cancelBankIdLinkDecision(
      { service: db.client, link: link({ decided_at: '2026-12-08T09:59:30Z', decision: 'approve', bankid_session_id: null }), log },
      { startedAt: '2026-12-08T09:59:00.000Z' },
    )
    expect(answer).toEqual({ ok: false, code: 'BANKID_LINK_CLOSED' })
    expect(provider.cancelBankIdSignature).not.toHaveBeenCalled()
  })

  it('a stop delivered late, after a new start, leaves the new signing running', async () => {
    provider.startBankIdSignature.mockResolvedValue({ ok: true, data: { sessionId: 'session-2', autoStartToken: 'a', qrStartToken: 'q', qrStartSecret: 's', expiresAt: 'x' } })
    // The first signing started at 09:59:00 (the link fixture); the page stopped it, the stop's request failed or lagged, and the person started again.
    const restarted = await startBankIdLinkDecision({ service: service().client, link: link({ bankid_session_id: null, bankid_session_started_at: null }), log }, { decision: 'approve', endUserIp: '127.0.0.1', now: NOW })
    if (!restarted.ok || restarted.dryRun) throw new Error('start expected')
    provider.cancelBankIdSignature.mockClear()
    const db = service()
    const late = await cancelBankIdLinkDecision(
      { service: db.client, link: link({ bankid_session_id: 'session-2', bankid_session_started_at: restarted.data.started_at }), log },
      { startedAt: '2026-12-08T09:59:00.000Z' },
    )
    expect(late).toEqual({ ok: true, data: { cancelled: true } })
    expect(provider.cancelBankIdSignature).not.toHaveBeenCalled()
    expect(db.linkUpdates()).toEqual([])
  })

  it('leaves a signing started after the one it names running', async () => {
    const db = service()
    const answer = await cancelBankIdLinkDecision({ service: db.client, link: link(), log }, { startedAt: '2026-12-08T09:58:00.000Z' })
    expect(answer).toEqual({ ok: true, data: { cancelled: true } })
    expect(provider.cancelBankIdSignature).not.toHaveBeenCalled()
    expect(db.linkUpdates()).toEqual([])
  })
})

describe('startBankIdLinkDecision', () => {
  it('asks BankID to sign the decision with the accounts in full and the proposal bound', async () => {
    provider.startBankIdSignature.mockResolvedValue({
      ok: true,
      data: { sessionId: 'session-2', autoStartToken: 'auto', qrStartToken: 'qr', qrStartSecret: 'secret', expiresAt: '2026-12-08T10:05:00Z' },
    })
    const db = service()
    const answer = await startBankIdLinkDecision(
      { service: db.client, link: link({ bankid_session_id: null, bankid_session_started_at: null, bankid_decision: null }), log },
      { decision: 'approve', endUserIp: '192.0.2.1', now: NOW },
    )
    expect(answer).toMatchObject({ ok: true, data: { auto_start_token: 'auto', qr_start_token: 'qr' } })
    const input = provider.startBankIdSignature.mock.calls[0]![0]
    expect(input.userVisibleData).toContain('BG 9020-0007')
    expect(input.userVisibleData).toContain('BG 5050-1055')
    expect(JSON.parse(input.userNonVisibleData)).toMatchObject({ link: LINK_ID, operation: OP_ID, decision: 'approve', invoice_account: 'bankgiro:90200007' })
    expect(input.personalNumber).toBeUndefined()
    expect(db.linkUpdates()[0]).toMatchObject({ bankid_session_id: 'session-2', bankid_decision: 'approve' })
  })

  it('asks BankID to sign payments with an employee\'s account by its last four digits in the text and in full in the data it binds', async () => {
    vi.mocked(loadDecisionSubject).mockResolvedValue({ ok: true, subject: paymentsSubject() })
    provider.startBankIdSignature.mockResolvedValue({
      ok: true,
      data: { sessionId: 'session-2', autoStartToken: 'auto', qrStartToken: 'qr', qrStartSecret: 'secret', expiresAt: '2026-12-08T10:05:00Z' },
    })
    const answer = await startBankIdLinkDecision(
      { service: service().client, link: link({ bankid_session_id: null, bankid_session_started_at: null, bankid_decision: null }), log },
      { decision: 'approve', endUserIp: '192.0.2.1', now: NOW },
    )
    expect(answer).toMatchObject({ ok: true })
    const input = provider.startBankIdSignature.mock.calls[0]![0]
    // Anyone holding the link can start this and read the text in their BankID app before their standing is checked.
    expect(input.userVisibleData).toContain('+ Anställd Ett: 8327, konto som slutar på 7890, 24 500 kr, 2026-12-10')
    expect(input.userVisibleData).not.toContain('1234567890')
    expect(JSON.parse(input.userNonVisibleData)).toMatchObject({
      operation: OP_ID,
      decision: 'approve',
      payments: [{ account: 'bank_account:8327:1234567890', amount: 24500, day: '2026-12-10', paying_iban: 'SE4550000000058398257466' }],
    })
  })

  it('refuses payments that changed since staging', async () => {
    vi.mocked(loadDecisionSubject).mockResolvedValue({ ok: true, subject: paymentsSubject({ closed: 'changed' }) })
    const answer = await startBankIdLinkDecision(
      { service: service().client, link: link({ bankid_session_id: null, bankid_session_started_at: null }), log },
      { decision: 'approve', endUserIp: '192.0.2.1', now: NOW },
    )
    expect(answer).toEqual({ ok: false, code: 'BANKID_LINK_CLOSED' })
    expect(provider.startBankIdSignature).not.toHaveBeenCalled()
  })

  it('refuses a proposal with nothing left to decide', async () => {
    vi.mocked(loadDecisionSubject).mockResolvedValue({ ok: true, subject: subject({ closed: 'nothing_to_decide' }) })
    const answer = await startBankIdLinkDecision(
      { service: service().client, link: link({ bankid_session_id: null, bankid_session_started_at: null }), log },
      { decision: 'approve', endUserIp: '192.0.2.1', now: NOW },
    )
    expect(answer).toEqual({ ok: false, code: 'BANKID_LINK_CLOSED' })
    expect(provider.startBankIdSignature).not.toHaveBeenCalled()
  })

  it('refuses a second start within the cooldown', async () => {
    const answer = await startBankIdLinkDecision(
      { service: service().client, link: link({ bankid_session_started_at: new Date(NOW - 1000).toISOString() }), log },
      { decision: 'approve', endUserIp: '192.0.2.1', now: NOW },
    )
    expect(answer).toEqual({ ok: false, code: 'SIGNING_RATE_LIMITED' })
  })
})
