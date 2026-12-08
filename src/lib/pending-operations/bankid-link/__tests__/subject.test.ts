/**
 * What a BankID link decides, read fresh: the proposal and what deciding it
 * means today, the data the signature binds, and the person's page, which
 * names the BankID that decided and never carries its signature or number.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/payments/payee-alerts', () => ({ readInvoicePayee: vi.fn() }))
vi.mock('@/lib/signing/brand', () => ({ signingSenderBrand: vi.fn(async () => ({ logoUrl: null, platformName: 'Accounted' })) }))

import { readInvoicePayee } from '@/lib/payments/payee-alerts'
import type { BankIdLinkRow } from '../links'
import { decisionPayload, describeBankIdLink, loadDecisionSubject, settledOutcome } from '../subject'

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const OP_ID = '33333333-3333-4333-8333-333333333333'
const LINK_ID = '44444444-4444-4444-8444-444444444444'
const INVOICE_ID = '55555555-5555-4555-8555-555555555555'
const SUPPLIER_ID = '66666666-6666-4666-8666-666666666666'
const NOW = Date.parse('2026-12-08T10:00:00Z')

function operation(overrides: Record<string, unknown> = {}) {
  return {
    id: OP_ID,
    company_id: COMPANY_ID,
    operation_type: 'confirm_supplier_payee',
    status: 'pending',
    params: { supplier_invoice_id: INVOICE_ID },
    created_at: '2026-12-07T09:00:00.000Z',
    actor_type: 'mcp_oauth',
    actor_label: 'Claude',
    user_id: null,
    ...overrides,
  }
}

function link(overrides: Partial<BankIdLinkRow> = {}): BankIdLinkRow {
  return {
    id: LINK_ID,
    company_id: COMPANY_ID,
    pending_operation_id: OP_ID,
    expires_at: '2026-12-12T00:00:00.000Z',
    created_at: '2026-12-08T09:00:00.000Z',
    bankid_session_id: null,
    bankid_session_started_at: null,
    bankid_decision: null,
    last_error_code: null,
    decided_at: null,
    decision: null,
    decided_by: null,
    outcome: null,
    outcome_code: null,
    ...overrides,
  }
}

const EVIDENCE = {
  given_name: 'Anna',
  surname: 'Andersson',
  personnummer_hash: 'hash-of-the-number',
  personnummer_masked: '19700101-****',
  signature_xml: 'PFNpZ25hdHVyZT4=',
  ocsp_response: 'b2NzcA==',
}

function world(op: Record<string, unknown> | null = operation()) {
  return createTableMockSupabase({
    pending_operations: { data: op },
    companies: { data: { name: 'Exempelbolaget AB' } },
    supplier_invoices: { data: { supplier_invoice_number: 'F-1', arrival_number: 12, total: '1000.00', currency: 'SEK', due_date: '2026-12-31' } },
    profiles: { data: null },
    pending_operation_bankid_links: { data: { evidence: EVIDENCE } },
  }).supabase as never
}

function payeeView(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    view: {
      supplier_invoice_id: INVOICE_ID,
      supplier_id: SUPPLIER_ID,
      supplier_name: 'Leverantören AB',
      alert: 'changed',
      new_payee_key: 'bankgiro:90200007',
      old_payee: 'BG 5050-1055',
      new_payee: 'BG 9020-0007',
      ...overrides,
    },
  } as never
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(readInvoicePayee).mockResolvedValue(payeeView())
})

describe('loadDecisionSubject', () => {
  it('reads the invoice, its supplier and both accounts in full for a pending proposal', async () => {
    const read = await loadDecisionSubject(world(), link())
    expect(read.ok).toBe(true)
    if (!read.ok) return
    expect(read.subject).toMatchObject({
      companyName: 'Exempelbolaget AB',
      supplierInvoiceId: INVOICE_ID,
      supplierId: SUPPLIER_ID,
      supplierName: 'Leverantören AB',
      invoiceNumber: 'F-1',
      total: 1000,
      cardAccount: 'BG 5050-1055',
      invoiceAccount: 'BG 9020-0007',
      invoiceAccountKey: 'bankgiro:90200007',
      updatesSupplierCard: true,
      closed: null,
    })
  })

  it('answers a missing proposal as missing', async () => {
    expect(await loadDecisionSubject(world(null), link())).toEqual({ ok: false, reason: 'operation_missing' })
  })

  it('keeps the supplier card as it is when the proposal says so', async () => {
    const read = await loadDecisionSubject(world(operation({ params: { supplier_invoice_id: INVOICE_ID, update_supplier_card: false } })), link())
    expect(read.ok).toBe(true)
    if (read.ok) expect(read.subject.updatesSupplierCard).toBe(false)
  })

  it.each([
    ['committed', 'approved'],
    ['rejected', 'rejected'],
    ['expired', 'other'],
  ])('closes a proposal that is %s (%s)', async (status, closed) => {
    const read = await loadDecisionSubject(world(operation({ status })), link())
    expect(read.ok && read.subject.closed).toBe(closed)
  })

  it('closes a pending proposal with nothing left to decide', async () => {
    vi.mocked(readInvoicePayee).mockResolvedValue(payeeView({ alert: null }))
    const read = await loadDecisionSubject(world(), link())
    expect(read.ok && read.subject.closed).toBe('nothing_to_decide')
  })
})

describe('decisionPayload', () => {
  it('binds the invoice and its supplier, so a move to another supplier binds nothing', async () => {
    const read = await loadDecisionSubject(world(), link())
    if (!read.ok) throw new Error('subject expected')
    const payload = JSON.parse(decisionPayload(link(), read.subject, 'approve'))
    expect(payload).toMatchObject({ link: LINK_ID, operation: OP_ID, decision: 'approve', invoice: INVOICE_ID, supplier: SUPPLIER_ID, invoice_account: 'bankgiro:90200007', card_account: 'BG 5050-1055', update_card: true })
    const moved = decisionPayload(link(), { ...read.subject, supplierId: '77777777-7777-4777-8777-777777777777' }, 'approve')
    expect(moved).not.toBe(decisionPayload(link(), read.subject, 'approve'))
  })
})

describe('settledOutcome', () => {
  const decided = (overrides: Partial<BankIdLinkRow> = {}) => link({ decided_at: '2026-12-08T09:59:58Z', decision: 'approve', ...overrides })

  it('answers the recorded outcome', () => {
    expect(settledOutcome(decided({ outcome: 'refused', outcome_code: 'SUPPLIER_PAYEE_DECISION_FAILED' }), 'pending', NOW)).toEqual({ outcome: 'refused', code: 'SUPPLIER_PAYEE_DECISION_FAILED' })
  })

  it('reads an outcome not yet written from the proposal', () => {
    expect(settledOutcome(decided(), 'committed', NOW)).toEqual({ outcome: 'committed', code: null })
    expect(settledOutcome(decided({ decision: 'reject' }), 'rejected', NOW)).toEqual({ outcome: 'rejected', code: null })
  })

  it('is still being made while the proposal is pending, for a minute at most', () => {
    expect(settledOutcome(decided(), 'pending', NOW)).toBeNull()
    expect(settledOutcome(decided(), 'committing', NOW)).toBeNull()
    expect(settledOutcome(decided({ decided_at: '2026-12-08T09:58:00Z' }), 'pending', NOW)).toEqual({ outcome: 'refused', code: 'INTERNAL_ERROR' })
    // A commit still running is never read as refused, however long it takes.
    expect(settledOutcome(decided({ decided_at: '2026-12-08T09:58:00Z' }), 'committing', NOW)).toBeNull()
  })

  it('reads a proposal decided the other way as refused', () => {
    expect(settledOutcome(decided({ decision: 'reject' }), 'committed', NOW)).toEqual({ outcome: 'refused', code: 'PENDING_OPERATION_NOT_PENDING' })
  })
})

describe('describeBankIdLink', () => {
  it('shows an open proposal with both accounts in full', async () => {
    const page = await describeBankIdLink(world(), link(), NOW)
    expect(page).toMatchObject({ state: 'open', company_name: 'Exempelbolaget AB', supplier_name: 'Leverantören AB', card_account: 'BG 5050-1055', invoice_account: 'BG 9020-0007', decision: null })
  })

  it('names the BankID that decided and carries neither its signature nor its number', async () => {
    const page = await describeBankIdLink(world(operation({ status: 'committed' })), link({ decided_at: '2026-12-08T09:30:00Z', decision: 'approve', outcome: 'committed' }), NOW)
    expect(page?.state).toBe('decided')
    expect(page?.decision).toEqual({ decision: 'approve', outcome: 'committed', outcome_code: null, decided_at: '2026-12-08T09:30:00Z', name: 'Anna Andersson' })
    const json = JSON.stringify(page)
    for (const secret of ['signature_xml', 'ocsp', 'personnummer', 'hash-of-the-number', '19700101', 'PFNpZ25hdHVyZT4=']) expect(json).not.toContain(secret)
  })

  it('shows a decision still being written as such, and one never written as the proposal ended', async () => {
    const writing = await describeBankIdLink(world(), link({ decided_at: '2026-12-08T09:59:58Z', decision: 'approve' }), NOW)
    expect(writing?.decision?.outcome).toBeNull()
    const ended = await describeBankIdLink(world(operation({ status: 'committed' })), link({ decided_at: '2026-12-08T09:00:00Z', decision: 'approve' }), NOW)
    expect(ended?.decision?.outcome).toBe('committed')
  })

  it('answers nothing for a missing proposal', async () => {
    expect(await describeBankIdLink(world(null), link(), NOW)).toBeNull()
  })
})
