import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupplierInvoiceStatus } from '@/types'
import {
  isAttestedInList,
  isAwaitingAttestInList,
  isOutstandingInList,
  isToPayInList,
  listTabFromParam,
  listTabsForCompany,
  rowsInYear,
} from '../list-tabs'

const openOrder = { id: 'po-1', status: 'awaiting_signature', created_at: '2026-10-31T10:00:00Z', requested_execution_date: '2026-11-05', provider_status: null, provider_error_code: null }

describe('Registrerade: what can still be attested', () => {
  it('lists an unattested invoice past its due date, which is stored as overdue (the byrå list counts it as waiting)', () => {
    expect(isAwaitingAttestInList({ status: 'overdue', approved_at: null })).toBe(true)
    expect(isAwaitingAttestInList({ status: 'registered', approved_at: null })).toBe(true)
  })

  it('leaves out what is attested, paid or part paid', () => {
    expect(isAwaitingAttestInList({ status: 'approved', approved_at: '2026-10-31T10:00:00Z' })).toBe(false)
    expect(isAwaitingAttestInList({ status: 'overdue', approved_at: '2026-10-31T10:00:00Z' })).toBe(false)
    expect(isAwaitingAttestInList({ status: 'paid', approved_at: null })).toBe(false)
    expect(isAwaitingAttestInList({ status: 'partially_paid', approved_at: null })).toBe(false)
  })
})

describe('Att betala: what the payment file pays', () => {
  it('leaves out what the attest policy holds, a credit note and an invoice with nothing left (lib/supplier-invoices/to-pay.ts)', () => {
    expect(isToPayInList({ status: 'registered', waits_for_attest: true })).toBe(false)
    expect(isToPayInList({ status: 'registered', waits_for_attest: false })).toBe(true)
    expect(isToPayInList({ status: 'approved', is_credit_note: true })).toBe(false)
    expect(isToPayInList({ status: 'partially_paid', remaining_amount: 0 })).toBe(false)
  })

  it('lists a part-paid attested invoice: 4 000 kr matched of 10 000 kr leaves 6 000 kr to pay', () => {
    expect(isToPayInList({ status: 'partially_paid', approved_at: '2026-10-31T10:00:00Z' })).toBe(true)
    expect(isToPayInList({ status: 'approved' })).toBe(true)
    expect(isToPayInList({ status: 'overdue' })).toBe(true)
    expect(isToPayInList({ status: 'registered' })).toBe(true)
  })

  it('leaves out what is settled, debited by the supplier, or already at the bank; a payment file keeps it', () => {
    expect(isToPayInList({ status: 'paid' })).toBe(false)
    expect(isToPayInList({ status: 'approved', auto_debit: true })).toBe(false)
    expect(isToPayInList({ status: 'approved', open_payment: { batch: null, payment_order: openOrder } })).toBe(false)
    expect(isToPayInList({ status: 'approved', open_payment: { batch: { id: 'b-1', created_at: '2026-10-31T10:00:00Z' }, payment_order: null } })).toBe(true)
  })
})

describe('Att betala and a ticked "Inlagd i banken" (crm#1824)', () => {
  // The tabs read today's date in Stockholm: 12 Nov 2026.
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-12T09:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // 12 500 kr due 30 Nov, ticked on 10 Nov.
  const ticked = { status: 'approved', bank_entered_at: '2026-11-10T09:00:00Z', due_date: '2026-11-30', remaining_amount: 12500 }

  it('leaves out a ticked invoice that has not fallen due', () => {
    expect(isToPayInList(ticked)).toBe(false)
    expect(isToPayInList({ ...ticked, due_date: '2026-11-12' })).toBe(false)
  })

  it('brings a ticked invoice back once it has fallen due unpaid', () => {
    expect(isToPayInList({ ...ticked, due_date: '2026-11-11' })).toBe(true)
    expect(isToPayInList({ ...ticked, status: 'overdue', due_date: '2026-11-01' })).toBe(true)
    expect(isToPayInList({ ...ticked, status: 'partially_paid', remaining_amount: 2500, due_date: '2026-11-01' })).toBe(true)
  })

  it('keeps an invoice with a real bank payment order out, ticked or not, due or not', () => {
    const open_payment = { batch: null, payment_order: openOrder }
    expect(isToPayInList({ ...ticked, open_payment })).toBe(false)
    expect(isToPayInList({ ...ticked, status: 'overdue', due_date: '2026-11-01', open_payment })).toBe(false)
  })

  it('keeps an invoice whose bank payment nobody has signed out too: it is signed on Betalningar, not paid again (crm#1925)', () => {
    for (const status of ['draft', 'approved']) {
      const open_payment = { batch: null, payment_order: { ...openOrder, status } }
      expect(isToPayInList({ status: 'approved', open_payment })).toBe(false)
      expect(isToPayInList({ status: 'overdue', due_date: '2026-11-01', open_payment })).toBe(false)
    }
  })

  it('brings the invoice straight back when the tick is taken back', () => {
    expect(isToPayInList({ ...ticked, bank_entered_at: null })).toBe(true)
  })

  it('reads a tick beside a payment file as the tick, until the invoice falls due', () => {
    const open_payment = { batch: { id: 'b-1', created_at: '2026-11-01T10:00:00Z' }, payment_order: null }
    expect(isToPayInList({ ...ticked, open_payment })).toBe(false)
    expect(isToPayInList({ ...ticked, due_date: '2026-11-01', open_payment })).toBe(true)
  })
})

describe('Att hantera: what is left to handle (crm#2249)', () => {
  // Every status the type knows, so a new one has to be placed here.
  const outstanding = {
    registered: true,
    approved: true,
    overdue: true,
    partially_paid: true,
    disputed: true,
    paid: false,
    credited: false,
    reversed: false,
  } satisfies Record<SupplierInvoiceStatus, boolean>

  it('lists every invoice that is not settled, and leaves out paid, credited and reversed ones', () => {
    for (const [status, expected] of Object.entries(outstanding)) {
      expect(isOutstandingInList({ status }), status).toBe(expected)
    }
  })

  it('lists a credit note that is not settled, and leaves it out once it is', () => {
    expect(isOutstandingInList({ status: 'registered', is_credit_note: true })).toBe(true)
    expect(isOutstandingInList({ status: 'credited', is_credit_note: true })).toBe(false)
  })

  it('keeps an invoice whose payment is at the bank: nothing is settled until the payment is matched', () => {
    const open_payment = { batch: null, payment_order: openOrder }
    expect(isOutstandingInList({ status: 'approved', open_payment })).toBe(true)
    expect(isToPayInList({ status: 'approved', open_payment })).toBe(false)
  })
})

describe('listTabFromParam: the view a link opens', () => {
  it('opens Att hantera with no ?tab= or an unknown one', () => {
    expect(listTabFromParam(null)).toBe('outstanding')
    expect(listTabFromParam(undefined)).toBe('outstanding')
    expect(listTabFromParam('')).toBe('outstanding')
    expect(listTabFromParam('unpaid')).toBe('outstanding')
    expect(listTabFromParam('ALL')).toBe('outstanding')
  })

  it('opens the tab the link names: Att göra and the attest mails link to registered and to_pay', () => {
    expect(listTabFromParam('registered')).toBe('registered')
    expect(listTabFromParam('to_pay')).toBe('to_pay')
    expect(listTabFromParam('all')).toBe('all')
    expect(listTabFromParam('paid')).toBe('paid')
    expect(listTabFromParam('outstanding')).toBe('outstanding')
  })
})

describe('listTabsForCompany: Registrerade and Attesterade only where attest is a step', () => {
  const EVERY_VIEW = ['outstanding', 'all', 'registered', 'approved', 'to_pay', 'in_payment', 'paid']
  const WITHOUT_ATTEST = ['outstanding', 'all', 'to_pay', 'in_payment', 'paid']

  it('offers a company that attests every view, and shows the one chosen', () => {
    expect(listTabsForCompany('outstanding', true)).toEqual({ tab: 'outstanding', tabs: EVERY_VIEW })
    expect(listTabsForCompany('registered', true)).toEqual({ tab: 'registered', tabs: EVERY_VIEW })
    expect(listTabsForCompany('approved', true).tab).toBe('approved')
  })

  it('leaves both out for a company that does not, and opens an old link to them on Att hantera', () => {
    expect(listTabsForCompany('to_pay', false)).toEqual({ tab: 'to_pay', tabs: WITHOUT_ATTEST })
    expect(listTabsForCompany('registered', false)).toEqual({ tab: 'outstanding', tabs: WITHOUT_ATTEST })
    expect(listTabsForCompany('approved', false).tab).toBe('outstanding')
  })

  it('waits with them until the policy is read, but keeps the view an attest mail opened', () => {
    expect(listTabsForCompany('outstanding', undefined)).toEqual({ tab: 'outstanding', tabs: WITHOUT_ATTEST })
    expect(listTabsForCompany('registered', undefined)).toEqual({ tab: 'registered', tabs: EVERY_VIEW })
  })

  it('hides no invoice with them: what they hold is in Att hantera, whatever its status and attest', () => {
    const statuses: SupplierInvoiceStatus[] = ['registered', 'approved', 'paid', 'partially_paid', 'overdue', 'disputed', 'credited', 'reversed']
    for (const status of statuses) {
      for (const approved_at of [null, '2026-10-31T10:00:00Z']) {
        const invoice = { status, approved_at }
        if (isAwaitingAttestInList(invoice) || isAttestedInList(invoice)) expect(isOutstandingInList(invoice)).toBe(true)
      }
    }
  })
})

describe('the fiscal year a view shows', () => {
  const year = { period_start: '2026-01-01', period_end: '2026-12-31' }
  const invoices = [
    { id: 'overdue-last-year', status: 'overdue', invoice_date: '2025-12-15', remaining_amount: 5000 },
    { id: 'first-day', status: 'approved', invoice_date: '2026-01-01', remaining_amount: 1000 },
    { id: 'last-day', status: 'registered', invoice_date: '2026-12-31', remaining_amount: 2000 },
    { id: 'paid-last-year', status: 'paid', invoice_date: '2025-11-01', remaining_amount: 0 },
  ]

  it('says how many invoices to pay are dated outside it: the count over every year is the rows plus those', () => {
    const toPay = invoices.filter((invoice) => isToPayInList(invoice))
    const { rows, outsideYear } = rowsInYear(toPay, year)
    expect(rows.map((row) => row.id)).toEqual(['first-day', 'last-day'])
    expect(outsideYear).toBe(1)
    expect(rows.length + outsideYear).toBe(toPay.length)
  })

  it('leaves nothing out when every year is shown', () => {
    expect(rowsInYear(invoices, null)).toEqual({ rows: invoices, outsideYear: 0 })
  })
})
