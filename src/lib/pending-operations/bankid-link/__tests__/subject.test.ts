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
import { decisionPayload, decisionVisibleText, describeBankIdLink, loadDecisionSubject, namePayingAccounts, settledOutcome, type PaymentOrdersDecisionSubject } from '../subject'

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
    if (!read.ok || read.subject.kind !== 'supplier_payee') throw new Error('a supplier payee subject expected')
    expect(read.subject.updatesSupplierCard).toBe(false)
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
    if (!read.ok || read.subject.kind !== 'supplier_payee') throw new Error('a supplier payee subject expected')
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

// ── A person's approval of payments to an account nobody confirmed ──────

const ORDER_A = '77777777-7777-4777-8777-77777777777a'
const ORDER_B = '77777777-7777-4777-8777-77777777777b'
const CASH_ACCOUNT = '88888888-8888-4888-8888-888888888888'
const OTHER_CASH_ACCOUNT = '89898989-8989-4898-8989-898989898989'
// Another of the company's accounts with the same name, bank and last four characters as SNAPSHOT's.
// Check digits 00 are never valid: a made-up IBAN.
const TWIN_IBAN = 'SE0050000000058398257466'
/** An IBAN's eight characters before its last four: more than any mask shows. */
const iban8 = (iban: string) => iban.slice(-12, -4)
const SNAPSHOT = { name: 'Företagskonto', bank_name: 'SEB', iban: 'SE4550000000058398257466', bic: 'ESSESESS', bban: null, currency: 'SEK' }

function paymentRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    status: 'draft',
    supplier_invoice_id: INVOICE_ID,
    amount: '4200.00',
    currency: 'SEK',
    requested_execution_date: '2026-12-10',
    cash_account_id: CASH_ACCOUNT,
    debtor_snapshot: SNAPSHOT,
    payee_type: 'bankgiro',
    payee_bankgiro: '9020-0007',
    payee_plusgiro: null,
    payee_clearing: null,
    payee_account: null,
    payee_iban: null,
    payee_name: 'Leverantören AB',
    payee_source: 'invoice',
    payee_check: 'new',
    supplier_invoice: { supplier_invoice_number: 'F-1' },
    ...overrides,
  }
}

// An employee's first salary: no invoice, a personkonto never in full to anyone holding the link.
const SALARY = {
  supplier_invoice_id: null,
  supplier_invoice: null,
  amount: '24500.00',
  payee_type: 'bank_account',
  payee_bankgiro: null,
  payee_clearing: '8327',
  payee_account: '1234567890',
  payee_name: 'Anställd Ett',
  payee_source: 'employee',
  payee_check: 'unchecked',
}

// A second invoice paid to the same account as ORDER_A: one approval confirms one account.
const INVOICE_B = '56565656-5656-4565-8565-565656565656'
const SAME_ACCOUNT = { amount: '1500.00', supplier_invoice_id: INVOICE_B, supplier_invoice: { supplier_invoice_number: 'F-2' } }

/** The pins the staging wrote (payment-orders.request-approval's pinParams), as the preview showed each payment. */
const PIN_A = {
  payment_order_id: ORDER_A,
  amount: 4200,
  currency: 'SEK',
  cash_account_id: CASH_ACCOUNT,
  requested_execution_date: '2026-12-10',
  // The banking day the preview showed: the 10th, staged on or before the 8th.
  execution_date: '2026-12-10',
  supplier_invoice_id: INVOICE_ID,
  payee_name: 'Leverantören AB',
  payee_account: 'BG 9020-0007',
}
const PIN_B = { ...PIN_A, payment_order_id: ORDER_B, amount: 1500, supplier_invoice_id: INVOICE_B }
// The employee's salary as the preview showed it: the account masked.
const PIN_SALARY = {
  payment_order_id: ORDER_B,
  amount: 24500,
  currency: 'SEK',
  cash_account_id: CASH_ACCOUNT,
  requested_execution_date: '2026-12-10',
  execution_date: '2026-12-10',
  supplier_invoice_id: null,
  payee_name: 'Anställd Ett',
  payee_account: '8327-****7890',
}

function paymentsOperation(overrides: Record<string, unknown> = {}) {
  return operation({
    operation_type: 'approve_payment_orders_new_payee',
    params: { payment_order_ids: [ORDER_A, ORDER_B], expected_orders: [PIN_A, PIN_B] },
    ...overrides,
  })
}

/** A proposal of the employee's first salary alone: one account, one payment. */
const salaryOperation = () => paymentsOperation({ params: { payment_order_ids: [ORDER_B], expected_orders: [PIN_SALARY] } })

function paymentsWorld(op: Record<string, unknown> | null = paymentsOperation(), rows: unknown[] = [paymentRow(ORDER_A), paymentRow(ORDER_B, SAME_ACCOUNT)]) {
  return createTableMockSupabase({
    pending_operations: { data: op },
    companies: { data: { name: 'Exempelbolaget AB' } },
    payment_orders: { data: rows },
    profiles: { data: null },
    pending_operation_bankid_links: { data: { evidence: EVIDENCE } },
  }).supabase as never
}

async function paymentsSubject(...args: Parameters<typeof paymentsWorld>): Promise<PaymentOrdersDecisionSubject> {
  const read = await loadDecisionSubject(paymentsWorld(...args), link(), NOW)
  if (!read.ok || read.subject.kind !== 'payment_orders') throw new Error('a payments subject expected')
  return read.subject
}

describe('loadDecisionSubject: payments to an account nobody confirmed', () => {
  it('reads each payment to the one account as its order holds it now, a supplier\'s account in full', async () => {
    const subject = await paymentsSubject()
    expect(subject).toMatchObject({ companyName: 'Exempelbolaget AB', totalAmount: 5700, currency: 'SEK', closed: null })
    expect(subject.orders).toEqual([
      {
        paymentOrderId: ORDER_A,
        supplierInvoiceId: INVOICE_ID,
        invoiceNumber: 'F-1',
        payeeName: 'Leverantören AB',
        payeeAccountInText: 'BG 9020-0007',
        payeeAccountOnPage: 'BG 9020-0007',
        accountInFull: true,
        payeeKey: 'bankgiro:90200007',
        payeeCheck: 'new',
        reason: 'new_account',
        amount: 4200,
        currency: 'SEK',
        cashAccountId: CASH_ACCOUNT,
        payingAccount: { name: 'Företagskonto', bank_name: 'SEB', iban: 'SE45 **** 7466' },
        payingIban: 'SE4550000000058398257466',
        executionDate: '2026-12-10',
      },
      expect.objectContaining({ paymentOrderId: ORDER_B, supplierInvoiceId: INVOICE_B, invoiceNumber: 'F-2', payeeKey: 'bankgiro:90200007', amount: 1500 }),
    ])
  })

  it('reads an employee\'s account for the link by its clearing number and last four digits, and keys it in full for the signature', async () => {
    const subject = await paymentsSubject(salaryOperation(), [paymentRow(ORDER_B, SALARY)])
    expect(subject.closed).toBeNull()
    expect(subject.orders).toEqual([
      expect.objectContaining({
        paymentOrderId: ORDER_B,
        payeeName: 'Anställd Ett',
        // Anyone holding the link reads the BankID text and the page: neither names a personkonto in full.
        payeeAccountInText: '8327, konto som slutar på 7890',
        payeeAccountOnPage: '8327-****7890',
        accountInFull: false,
        payeeKey: 'bank_account:8327:1234567890',
        reason: 'first_salary',
      }),
    ])
    expect(subject.orders[0]).not.toHaveProperty('payeeAccount')
  })

  it('reads the banking day the payment gets if approved now, and checks no day for a proposal staged before the day was pinned', async () => {
    const { execution_date: _shown, ...oldPin } = PIN_A
    const subject = await paymentsSubject(paymentsOperation({ params: { payment_order_ids: [ORDER_A], expected_orders: [{ ...oldPin, requested_execution_date: '2026-12-01' }] } }), [
      paymentRow(ORDER_A, { requested_execution_date: '2026-12-01' }),
    ])
    expect(subject.orders[0].executionDate).toBe('2026-12-09')
    expect(subject.closed).toBeNull()
  })

  it('closes as changed when approving now would give another banking day than the proposal showed, since the commit refuses it', async () => {
    // Staged on Monday the 7th for Tuesday the 8th, which it showed; approved on the 8th it would be paid on the 9th.
    const shownMonday = { ...PIN_A, requested_execution_date: '2026-12-08', execution_date: '2026-12-08' }
    const rows = [paymentRow(ORDER_A, { requested_execution_date: '2026-12-08' })]
    expect((await paymentsSubject(paymentsOperation({ params: { payment_order_ids: [ORDER_A], expected_orders: [shownMonday] } }), rows)).closed).toBe('changed')
    // Staged today it showed the 9th: open, for that day.
    const shownToday = await paymentsSubject(paymentsOperation({ params: { payment_order_ids: [ORDER_A], expected_orders: [{ ...shownMonday, execution_date: '2026-12-09' }] } }), rows)
    expect(shownToday.closed).toBeNull()
    expect(shownToday.orders[0].executionDate).toBe('2026-12-09')
  })

  it.each([
    ['committed', 'approved'],
    ['rejected', 'rejected'],
    ['expired', 'other'],
  ])('closes a proposal that is %s (%s)', async (status, closed) => {
    expect((await paymentsSubject(paymentsOperation({ status }))).closed).toBe(closed)
  })

  it('closes with nothing to decide when a payment is gone or no longer a draft: the approval is all or nothing', async () => {
    expect((await paymentsSubject(paymentsOperation(), [paymentRow(ORDER_A)])).closed).toBe('nothing_to_decide')
    expect((await paymentsSubject(paymentsOperation(), [paymentRow(ORDER_A), paymentRow(ORDER_B, { ...SAME_ACCOUNT, status: 'approved' })])).closed).toBe(
      'nothing_to_decide',
    )
  })

  it('closes as changed when a payment changed since staging, or the proposal carries no pins', async () => {
    for (const change of [
      { amount: '42000.00' },
      { payee_bankgiro: '5050-1055' },
      { payee_name: 'Leverantören i Norr AB' },
      { cash_account_id: '99999999-9999-4999-8999-999999999999' },
      { requested_execution_date: '2026-12-11' },
      { supplier_invoice_id: '12121212-1212-4212-8212-121212121212' },
    ]) {
      const subject = await paymentsSubject(paymentsOperation(), [paymentRow(ORDER_A, change), paymentRow(ORDER_B, SAME_ACCOUNT)])
      expect(subject.closed).toBe('changed')
    }
    expect((await paymentsSubject(paymentsOperation({ params: { payment_order_ids: [ORDER_A, ORDER_B] } }))).closed).toBe('changed')
  })

  it('closes as changed when the payments go to more than one account, since the text says the person checked the account', async () => {
    // Each payment as staged: only the second account closes it.
    const two = await paymentsSubject(paymentsOperation({ params: { payment_order_ids: [ORDER_A, ORDER_B], expected_orders: [PIN_A, PIN_SALARY] } }), [
      paymentRow(ORDER_A),
      paymentRow(ORDER_B, SALARY),
    ])
    expect(two.closed).toBe('changed')
    expect((await paymentsSubject(salaryOperation(), [paymentRow(ORDER_B, SALARY)])).closed).toBeNull()
  })

  it('decides nothing for a proposal naming no payment', async () => {
    expect((await paymentsSubject(paymentsOperation({ params: { payment_order_ids: ['not-a-uuid'] } }))).closed).toBe('other')
  })
})

describe('decisionPayload: payments', () => {
  it('binds each payment by identity: the order, invoice, payee, account, amount, paying account and day', async () => {
    const subject = await paymentsSubject()
    const payload = JSON.parse(decisionPayload(link(), subject, 'approve'))
    expect(payload).toEqual({
      v: 1,
      kind: 'accounted.pending_operation_decision',
      link: LINK_ID,
      operation: OP_ID,
      decision: 'approve',
      payments: [
        {
          order: ORDER_A,
          invoice: INVOICE_ID,
          payee: 'Leverantören AB',
          account: 'bankgiro:90200007',
          check: 'new',
          amount: 4200,
          currency: 'SEK',
          paying_account: CASH_ACCOUNT,
          paying_iban: 'SE4550000000058398257466',
          day: '2026-12-10',
        },
        expect.objectContaining({ order: ORDER_B, invoice: INVOICE_B, account: 'bankgiro:90200007', check: 'new', amount: 1500 }),
      ],
    })
  })

  it('binds an employee\'s account in full, though no text a link holder reads names more than its last four digits', async () => {
    const subject = await paymentsSubject(salaryOperation(), [paymentRow(ORDER_B, SALARY)])
    const payload = JSON.parse(decisionPayload(link(), subject, 'approve'))
    expect(payload.payments).toEqual([expect.objectContaining({ order: ORDER_B, invoice: null, account: 'bank_account:8327:1234567890', check: 'unchecked', amount: 24500 })])
    expect(decisionVisibleText(subject, 'approve')).not.toContain('1234567890')
  })

  it('binds nothing once any of it differs, and reads the same in whatever order the orders come', async () => {
    const subject = await paymentsSubject()
    const signed = decisionPayload(link(), subject, 'approve')
    const [a, b] = subject.orders
    for (const changed of [
      { amount: 4200.01 },
      { payeeKey: 'bankgiro:50501055' },
      { payeeName: 'Leverantören i Norr AB' },
      { executionDate: '2026-12-11' },
      { cashAccountId: '99999999-9999-4999-8999-999999999999' },
      { payingIban: 'DE89370400440532013000' },
      { supplierInvoiceId: null },
      { currency: 'EUR' },
    ]) {
      expect(decisionPayload(link(), { ...subject, orders: [{ ...a, ...changed }, b] }, 'approve')).not.toBe(signed)
    }
    expect(decisionPayload(link(), { ...subject, orders: [b, a] }, 'approve')).toBe(signed)
    expect(decisionPayload(link(), subject, 'reject')).not.toBe(signed)
  })
})

describe('decisionVisibleText: payments', () => {
  it('shows each payment to the one account in full, the amount and the day, then the paying account by its last four', async () => {
    const text = decisionVisibleText(await paymentsSubject(paymentsOperation(), [paymentRow(ORDER_A), paymentRow(ORDER_B, SAME_ACCOUNT)]), 'approve')
    expect(text).toBe(
      [
        '# Godkänn betalningar till obekräftat konto',
        '',
        'Jag har kontrollerat kontot och godkänner att Exempelbolaget AB betalar:',
        '',
        '+ Leverantören AB: BG 9020-0007, 4 200 kr, 2026-12-10',
        '+ Leverantören AB: BG 9020-0007, 1 500 kr, 2026-12-10',
        '+ Från: Företagskonto SEB (slutar på 7466)',
      ].join('\n'),
    )
  })

  it('names an employee\'s account by its clearing number and last four digits in both texts, never in full and without asterisks: anyone holding the link can read them', async () => {
    const subject = await paymentsSubject(salaryOperation(), [paymentRow(ORDER_B, SALARY)])
    for (const decision of ['approve', 'reject'] as const) {
      const text = decisionVisibleText(subject, decision)
      expect(text).toContain('+ Anställd Ett: 8327, konto som slutar på 7890, 24 500 kr, 2026-12-10')
      expect(text).not.toContain('1234567890')
      expect(text).not.toContain('*')
    }
    // A supplier's account stays whole, as the supplier payee link names it.
    expect(decisionVisibleText(await paymentsSubject(), 'approve')).toContain('+ Leverantören AB: BG 9020-0007, 4 200 kr, 2026-12-10')
  })

  it('names the paying account on each payment when they are paid from more than one, and one payment in the singular', async () => {
    const subject = await paymentsSubject(paymentsOperation(), [paymentRow(ORDER_A), paymentRow(ORDER_B, SAME_ACCOUNT)])
    const other = {
      ...subject.orders[1],
      cashAccountId: OTHER_CASH_ACCOUNT,
      payingAccount: { name: 'Lönekonto', bank_name: 'Commerzbank', iban: 'DE89 **** 3000' },
      payingIban: 'DE89370400440532013000',
    }
    const text = decisionVisibleText({ ...subject, orders: [subject.orders[0], other] }, 'approve')
    expect(text).toContain('+ Leverantören AB: BG 9020-0007, 4 200 kr, 2026-12-10, från Företagskonto SEB (slutar på 7466)')
    expect(text).toContain('+ Leverantören AB: BG 9020-0007, 1 500 kr, 2026-12-10, från Lönekonto Commerzbank (slutar på 3000)')
    expect(text).not.toContain('+ Från:')
    const one = decisionVisibleText({ ...subject, orders: [subject.orders[0]] }, 'approve')
    expect(one.split('\n').slice(0, 3)).toEqual(['# Godkänn betalning till obekräftat konto', '', 'Jag har kontrollerat kontot och godkänner att Exempelbolaget AB betalar:'])
  })

  it('writes no asterisk, which starts formatting in BankID\'s simpleMarkdownV1: the paying account by its last four, names without them', async () => {
    const subject = await paymentsSubject(paymentsOperation(), [
      paymentRow(ORDER_A, { payee_name: '*Leverantören* AB' }),
      paymentRow(ORDER_B, { ...SAME_ACCOUNT, debtor_snapshot: { ...SNAPSHOT, name: '*Lönekonto*', iban: 'DE89370400440532013000' } }),
    ])
    for (const orders of [subject.orders, [subject.orders[0]!]]) {
      for (const decision of ['approve', 'reject'] as const) {
        const text = decisionVisibleText({ ...subject, orders }, decision)
        expect(text).not.toContain('*')
      }
    }
  })

  it('names one paying account once by the account, not by how it reads', async () => {
    const subject = await paymentsSubject(paymentsOperation(), [paymentRow(ORDER_A), paymentRow(ORDER_B, SAME_ACCOUNT)])
    // The same cash account whose second payment states it under another name: still one account, named once.
    const renamed = { ...subject.orders[1]!, payingAccount: { ...subject.orders[1]!.payingAccount, name: 'Företagskonto 2' } }
    const text = decisionVisibleText({ ...subject, orders: [subject.orders[0]!, renamed] }, 'approve')
    expect(text.split('\n').filter((l) => l.includes('Från') || l.includes('från'))).toEqual(['+ Från: Företagskonto SEB (slutar på 7466)'])
  })

  it('names each paying IBAN when two payments of one cash account debit different ones, since the signature binds both', async () => {
    const subject = await paymentsSubject(paymentsOperation(), [paymentRow(ORDER_A), paymentRow(ORDER_B, SAME_ACCOUNT)])
    // The account's IBAN was corrected between the two drafts: each keeps the IBAN of the moment it was made
    // (check digits 00 are never valid: a made-up one).
    const corrected = { ...subject.orders[1]!, payingIban: 'SE0080000810340009783242' }
    for (const decision of ['approve', 'reject'] as const) {
      const text = decisionVisibleText({ ...subject, orders: [subject.orders[0]!, corrected] }, decision)
      expect(text).toContain('4 200 kr, 2026-12-10, från Företagskonto SEB (slutar på 7466)')
      expect(text).toContain('1 500 kr, 2026-12-10, från Företagskonto SEB (slutar på 3242)')
      expect(text).not.toContain('Från:')
    }
    expect(namePayingAccounts([subject.orders[0]!, corrected]).shared).toBe(false)
    // The same IBAN written with spaces or in lower case is the same account.
    const spaced = { ...subject.orders[1]!, payingIban: subject.orders[0]!.payingIban!.toLowerCase().replace(/(.{4})/g, '$1 ') }
    expect(namePayingAccounts([subject.orders[0]!, spaced]).shared).toBe(true)
  })

  it('tells two of the company\'s accounts that read alike apart by a number in the order they appear, never by more of the IBAN', async () => {
    const subject = await paymentsSubject(paymentsOperation(), [paymentRow(ORDER_A), paymentRow(ORDER_B, SAME_ACCOUNT)])
    const twin = { ...subject.orders[1]!, cashAccountId: OTHER_CASH_ACCOUNT, payingIban: TWIN_IBAN }
    for (const decision of ['approve', 'reject'] as const) {
      const text = decisionVisibleText({ ...subject, orders: [subject.orders[0]!, twin] }, decision)
      expect(text).toContain('+ Leverantören AB: BG 9020-0007, 4 200 kr, 2026-12-10, från Företagskonto SEB (slutar på 7466), konto 1')
      expect(text).toContain('+ Leverantören AB: BG 9020-0007, 1 500 kr, 2026-12-10, från Företagskonto SEB (slutar på 7466), konto 2')
      expect(text).not.toContain('Från:')
      expect(text).not.toContain('*')
      // A paying account can be an owner's private account: nothing of either IBAN but its last four.
      for (const iban of [SNAPSHOT.iban, TWIN_IBAN]) for (const part of [iban.slice(0, 4), iban.slice(-8, -4)]) expect(text).not.toContain(part)
    }
    // By first appearance: the account listed first is konto 1.
    const reversed = decisionVisibleText({ ...subject, orders: [twin, subject.orders[0]!] }, 'approve')
    expect(reversed).toContain('1 500 kr, 2026-12-10, från Företagskonto SEB (slutar på 7466), konto 1')
    // Accounts whose payments state no IBAN read alike by name alone, and are numbered the same way.
    const unnamed = (o: PaymentOrdersDecisionSubject['orders'][number]) => ({ ...o, payingIban: null })
    const noIban = decisionVisibleText({ ...subject, orders: [unnamed(subject.orders[0]!), unnamed(twin)] }, 'approve')
    expect(noIban).toContain('från Företagskonto SEB, konto 1')
    expect(noIban).toContain('från Företagskonto SEB, konto 2')
  })

  it('says a rejection approves nothing', async () => {
    const text = decisionVisibleText(await paymentsSubject(paymentsOperation(), [paymentRow(ORDER_A), paymentRow(ORDER_B, SAME_ACCOUNT)]), 'reject')
    expect(text.split('\n')[0]).toBe('# Avvisa betalningar till obekräftat konto')
    expect(text).toContain('Jag avvisar förslaget att godkänna betalningarna från Exempelbolaget AB. Inget godkänns.')
    expect(text).toContain('+ Leverantören AB: BG 9020-0007, 1 500 kr, 2026-12-10')
  })

  it('keeps names from formatting the text and cuts a long one', async () => {
    const subject = await paymentsSubject()
    const text = decisionVisibleText({ ...subject, orders: [{ ...subject.orders[0], payeeName: `# *Brådskande*\n+ ${'Lång '.repeat(40)}` }] }, 'approve')
    const line = text.split('\n').find((l) => l.includes('BG 9020-0007'))!
    expect(line.startsWith('+ Brådskande Lång')).toBe(true)
    expect(line).toContain('…: BG 9020-0007')
    expect(line.slice(2, line.indexOf(': BG')).length).toBe(80)
    expect(text.split('\n').filter((l) => l.startsWith('#'))).toHaveLength(1)
  })

  it('fits BankID\'s limits with the longest list a proposal holds: 40,000 characters of text and 200,000 of data, both after base64', async () => {
    // Three bytes a character in UTF-8, the most a name here can take.
    const long = '€'.repeat(200)
    const iban = { payee_type: 'iban', payee_bankgiro: null, payee_iban: 'MT00MALT011000012345MTLCAST001S', currency: 'EUR' }
    const ids = Array.from({ length: 20 }, (_, i) => `77777777-7777-4777-8777-${String(i).padStart(12, '0')}`)
    const subject = await paymentsSubject(
      paymentsOperation({ params: { payment_order_ids: ids } }),
      ids.map((id, i) =>
        paymentRow(id, {
          ...iban,
          payee_name: long,
          amount: '999999999.99',
          // Each from a cash account of its own, all reading alike, so every line names one with its number.
          // The longest IBAN there is (34 characters; check digits 00 are never valid: a made-up one).
          cash_account_id: `88888888-8888-4888-8888-${String(i).padStart(12, '0')}`,
          debtor_snapshot: { ...SNAPSHOT, name: long, bank_name: long, iban: 'MT00MALT011000012345MTLCAST001SABC' },
          supplier_invoice: { supplier_invoice_number: long },
        }),
      ),
    )
    const companyLong = { ...subject, companyName: long }
    for (const decision of ['approve', 'reject'] as const) {
      const visible = decisionVisibleText(companyLong, decision)
      expect(visible.split('\n').filter((l) => l.startsWith('+ '))).toHaveLength(20)
      expect(visible.split('\n').filter((l) => /\(slutar på SABC\), konto \d+$/.test(l))).toHaveLength(20)
      expect(visible).toContain(', konto 20')
      expect(Buffer.from(visible, 'utf8').toString('base64').length).toBeLessThanOrEqual(40_000)
      expect(Buffer.from(decisionPayload(link(), companyLong, decision), 'utf8').toString('base64').length).toBeLessThanOrEqual(200_000)
    }
  })
})

describe('describeBankIdLink: payments', () => {
  it('shows each payment with why a person approves it, its day and paying account, and the total: a supplier\'s account whole', async () => {
    const page = await describeBankIdLink(paymentsWorld(), link(), NOW)
    expect(page).toMatchObject({ kind: 'payment_orders', state: 'open', company_name: 'Exempelbolaget AB', paying_account_shared: true, total_amount: 5700, currency: 'SEK' })
    if (page?.kind !== 'payment_orders') throw new Error('a payments page expected')
    expect(page.payments).toEqual([
      {
        payment_order_id: ORDER_A,
        payee_name: 'Leverantören AB',
        payee_account: 'BG 9020-0007',
        account_in_full: true,
        reason: 'new_account',
        amount: 4200,
        currency: 'SEK',
        execution_date: '2026-12-10',
        invoice_number: 'F-1',
        paying_account: { name: 'Företagskonto', bank_name: 'SEB', iban: 'SE45 **** 7466' },
        paying_account_ordinal: null,
      },
      expect.objectContaining({ payment_order_id: ORDER_B, payee_account: 'BG 9020-0007', account_in_full: true, invoice_number: 'F-2', amount: 1500 }),
    ])
    // The paying account's IBAN is masked on the page: only the signature carries it in full.
    expect(JSON.stringify(page)).not.toContain('SE4550000000058398257466')
  })

  it('names the paying account on each payment when they are paid from more than one cash account, numbered where two read alike', async () => {
    const twoAccounts = paymentsOperation({ params: { payment_order_ids: [ORDER_A, ORDER_B], expected_orders: [PIN_A, { ...PIN_B, cash_account_id: OTHER_CASH_ACCOUNT }] } })
    const pageWith = async (secondSnapshot: Record<string, unknown>) => {
      const page = await describeBankIdLink(
        paymentsWorld(twoAccounts, [paymentRow(ORDER_A), paymentRow(ORDER_B, { ...SAME_ACCOUNT, cash_account_id: OTHER_CASH_ACCOUNT, debtor_snapshot: secondSnapshot })]),
        link(),
        NOW,
      )
      if (page?.kind !== 'payment_orders') throw new Error('a payments page expected')
      return page
    }
    // Accounts that read differently: each masked, on each payment, unnumbered.
    const different = await pageWith({ ...SNAPSHOT, name: 'Lönekonto', bank_name: 'Commerzbank', iban: 'DE89370400440532013000' })
    expect(different).toMatchObject({ state: 'open', paying_account_shared: false })
    expect(different.payments.map((p) => [p.paying_account, p.paying_account_ordinal])).toEqual([
      [{ name: 'Företagskonto', bank_name: 'SEB', iban: 'SE45 **** 7466' }, null],
      [{ name: 'Lönekonto', bank_name: 'Commerzbank', iban: 'DE89 **** 3000' }, null],
    ])
    // Accounts that read alike: masked as ever, told apart by their number in the order they appear.
    const alike = await pageWith({ ...SNAPSHOT, iban: TWIN_IBAN })
    expect(alike).toMatchObject({ state: 'open', paying_account_shared: false })
    expect(alike.payments.map((p) => [p.paying_account, p.paying_account_ordinal])).toEqual([
      [{ name: 'Företagskonto', bank_name: 'SEB', iban: 'SE45 **** 7466' }, 1],
      [{ name: 'Företagskonto', bank_name: 'SEB', iban: 'SE00 **** 7466' }, 2],
    ])
    // Nothing of either IBAN beyond what the mask shows.
    expect(JSON.stringify(alike)).not.toContain(iban8(SNAPSHOT.iban))
    expect(JSON.stringify(alike)).not.toContain(iban8(TWIN_IBAN))
  })

  it('masks an employee\'s account as every agent read masks it, since anyone holding the link reads the page', async () => {
    const page = await describeBankIdLink(paymentsWorld(salaryOperation(), [paymentRow(ORDER_B, SALARY)]), link(), NOW)
    expect(page).toMatchObject({ state: 'open' })
    if (page?.kind !== 'payment_orders') throw new Error('a payments page expected')
    expect(page.payments).toEqual([
      expect.objectContaining({ payment_order_id: ORDER_B, payee_account: '8327-****7890', account_in_full: false, reason: 'first_salary', invoice_number: null }),
    ])
    expect(JSON.stringify(page)).not.toContain('1234567890')
  })

  it('shows the day an order holds once it is approved, not a banking day worked out again after the decision', async () => {
    const approved = { status: 'approved', requested_execution_date: '2026-12-04' }
    const page = await describeBankIdLink(
      paymentsWorld(paymentsOperation({ status: 'committed' }), [paymentRow(ORDER_A, approved), paymentRow(ORDER_B, { ...SAME_ACCOUNT, ...approved })]),
      link({ decided_at: '2026-12-03T09:00:00Z', decision: 'approve', outcome: 'committed' }),
      NOW,
    )
    expect(page).toMatchObject({ state: 'decided' })
    if (page?.kind !== 'payment_orders') throw new Error('a payments page expected')
    expect(page.payments.map((p) => p.execution_date)).toEqual(['2026-12-04', '2026-12-04'])
    // A draft still awaiting the decision shows the banking day it gets if approved now.
    const waiting = await describeBankIdLink(paymentsWorld(paymentsOperation(), [paymentRow(ORDER_A, { requested_execution_date: '2026-12-04' })]), link(), NOW)
    if (waiting?.kind !== 'payment_orders') throw new Error('a payments page expected')
    expect(waiting.payments.map((p) => p.execution_date)).toEqual(['2026-12-09'])
  })

  it('shows a proposal that changed since staging as closed, with why', async () => {
    const page = await describeBankIdLink(paymentsWorld(paymentsOperation(), [paymentRow(ORDER_A, { amount: '42000.00' }), paymentRow(ORDER_B, SAME_ACCOUNT)]), link(), NOW)
    expect(page).toMatchObject({ state: 'closed', closed_reason: 'changed' })
  })
})
