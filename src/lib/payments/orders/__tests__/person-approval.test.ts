/**
 * A draft bank payment whose account a person confirms as they approve it
 * (../person-approval.ts): why a person is needed, the account in full for
 * the person who decides and masked for an employee everywhere else, and the
 * approval queue showing the person the account in full without storing it.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import {
  invoiceNumberOf,
  masksPayeeAccount,
  ordersByPayeeAccount,
  payeeAccountGroups,
  payeeAccountInBankIdText,
  payeeAccountInFull,
  payeeAccountShown,
  payingAccountOf,
  PERSON_PAYMENT_APPROVAL_TYPE,
  personApprovalReason,
  withPayeeAccountsInFull,
  type PayeeAccountFields,
} from '../person-approval'

const COMPANY = 'c0000000-0000-4000-8000-000000000001'
const ORDER_A = 'a0000000-0000-4000-8000-00000000000a'
const ORDER_B = 'b0000000-0000-4000-8000-00000000000b'

const account = (fields: Record<string, string | null>): PayeeAccountFields =>
  ({
    payee_type: 'bank_account',
    payee_bankgiro: null,
    payee_plusgiro: null,
    payee_clearing: null,
    payee_account: null,
    payee_iban: null,
    payee_source: 'supplier',
    ...fields,
  }) as PayeeAccountFields

const EMPLOYEE = account({ payee_clearing: '8327', payee_account: '1234567890', payee_source: 'employee' })
const SUPPLIER_BG = account({ payee_type: 'bankgiro', payee_bankgiro: '5050-1055' })

describe('personApprovalReason', () => {
  it('names why a person approves: a changed account, an employee\'s first salary, else a new account', () => {
    expect(personApprovalReason({ payee_check: 'changed', payee_source: 'invoice' })).toBe('changed_account')
    expect(personApprovalReason({ payee_check: 'unchecked', payee_source: 'employee' })).toBe('first_salary')
    expect(personApprovalReason({ payee_check: 'new', payee_source: 'supplier' })).toBe('new_account')
    expect(personApprovalReason({ payee_check: 'new', payee_source: 'manual' })).toBe('new_account')
  })
})

describe('the account, in full and as the machine doors show it', () => {
  it('shows the person every account in full', () => {
    expect(payeeAccountInFull(SUPPLIER_BG)).toBe('BG 5050-1055')
    expect(payeeAccountInFull(EMPLOYEE)).toBe('8327 1234567890')
    expect(payeeAccountInFull(account({ payee_type: 'iban', payee_iban: 'DE89370400440532013000' }))).toBe('IBAN DE89 3704 0044 0532 0130 00')
    expect(payeeAccountInFull(account({ payee_clearing: '8327', payee_account: null }))).toBeNull()
  })

  it('masks an employee\'s account for the machine doors and shows any other in full', () => {
    expect(payeeAccountShown(EMPLOYEE)).toBe('8327-****7890')
    expect(payeeAccountShown(SUPPLIER_BG)).toBe('BG 5050-1055')
    expect(payeeAccountShown(account({ payee_clearing: '3300', payee_account: '1234567' }))).toBe('3300 1234567')
  })

  it('names an employee\'s account in the BankID text by its clearing number and last four digits, without asterisks, and any other in full', () => {
    expect(payeeAccountInBankIdText(EMPLOYEE)).toBe('8327, konto som slutar på 7890')
    expect(payeeAccountInBankIdText(SUPPLIER_BG)).toBe('BG 5050-1055')
    expect(payeeAccountInBankIdText(account({ payee_clearing: '3300', payee_account: '1234567' }))).toBe('3300 1234567')
    expect(payeeAccountInBankIdText(account({ payee_type: 'iban', payee_iban: 'DE89370400440532013000' }))).toBe('IBAN DE89 3704 0044 0532 0130 00')
  })

  it('masks an employee\'s bank account only', () => {
    expect(masksPayeeAccount(EMPLOYEE)).toBe(true)
    for (const other of [SUPPLIER_BG, account({ payee_clearing: '3300', payee_account: '1234567' }), account({ payee_type: 'iban', payee_iban: 'DE89370400440532013000' })]) {
      expect(masksPayeeAccount(other)).toBe(false)
    }
  })
})

describe('one account per approval', () => {
  const order = (id: string, fields: PayeeAccountFields, payee_name: string | null = null) => ({ ...fields, id, payee_name })
  const ORDER_C = 'c0000000-0000-4000-8000-00000000000c'
  const ORDER_D = 'd0000000-0000-4000-8000-00000000000d'

  it('groups the orders by the account they pay to, in the order they come, however the account is written', () => {
    const groups = ordersByPayeeAccount([
      order(ORDER_A, SUPPLIER_BG),
      order(ORDER_B, EMPLOYEE),
      // The same bankgiro written without its hyphen is the same account.
      order(ORDER_C, account({ payee_type: 'bankgiro', payee_bankgiro: '50501055' })),
    ])
    expect(groups.map((group) => group.map((o) => o.id))).toEqual([[ORDER_A, ORDER_C], [ORDER_B]])
  })

  it('keeps an order whose account cannot be read apart from every other', () => {
    const unreadable = account({ payee_type: 'bankgiro', payee_bankgiro: null })
    expect(ordersByPayeeAccount([order(ORDER_A, unreadable), order(ORDER_B, unreadable)]).map((group) => group.map((o) => o.id))).toEqual([[ORDER_A], [ORDER_B]])
  })

  it('tells an agent each account as the machine doors show it, with its payee and orders', () => {
    expect(payeeAccountGroups([order(ORDER_A, SUPPLIER_BG, 'Leverantören AB'), order(ORDER_B, EMPLOYEE, 'Anställd Ett'), order(ORDER_D, SUPPLIER_BG, 'Leverantören AB')])).toEqual([
      { payee_account: 'BG 5050-1055', payee_name: 'Leverantören AB', payee_source: 'supplier', payment_order_ids: [ORDER_A, ORDER_D] },
      { payee_account: '8327-****7890', payee_name: 'Anställd Ett', payee_source: 'employee', payment_order_ids: [ORDER_B] },
    ])
  })

  it('says that an account is an employee\'s when one of its payments pays them, whichever comes first', () => {
    // Paid for an invoice of their own too, to the account on the supplier card.
    const invoice = order(ORDER_A, { ...EMPLOYEE, payee_source: 'supplier' } as PayeeAccountFields, 'Anställd Ett')
    const salary = order(ORDER_B, EMPLOYEE, 'Anställd Ett')
    for (const orders of [[invoice, salary], [salary, invoice]]) {
      expect(payeeAccountGroups(orders)).toMatchObject([{ payee_source: 'employee', payment_order_ids: orders.map((o) => o.id) }])
    }
  })
})

describe('payingAccountOf and invoiceNumberOf', () => {
  it('names the paying account with its IBAN masked, and nothing it does not state', () => {
    expect(payingAccountOf({ name: ' Företagskonto ', bank_name: 'SEB', iban: 'SE4550000000058398257466' })).toEqual({
      name: 'Företagskonto',
      bank_name: 'SEB',
      iban: 'SE45 **** 7466',
    })
    expect(payingAccountOf(null)).toEqual({ name: null, bank_name: null, iban: null })
  })

  it('reads the invoice number off either embed shape', () => {
    expect(invoiceNumberOf({ supplier_invoice: { supplier_invoice_number: ' F-12 ' } })).toBe('F-12')
    expect(invoiceNumberOf({ supplier_invoice: [{ supplier_invoice_number: 'F-13' }] })).toBe('F-13')
    expect(invoiceNumberOf({ supplier_invoice: null })).toBeNull()
  })
})

describe('withPayeeAccountsInFull: the approval queue', () => {
  const staged = (orders: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) => ({
    id: 'op-1',
    operation_type: PERSON_PAYMENT_APPROVAL_TYPE,
    status: 'pending',
    preview_data: { payment_orders: orders, order_count: orders.length },
    ...overrides,
  })

  let db: ReturnType<typeof createTableMockSupabase>
  beforeEach(() => {
    db = createTableMockSupabase({
      payment_orders: { data: [{ id: ORDER_A, ...EMPLOYEE }, { id: ORDER_B, ...SUPPLIER_BG }] },
    })
  })

  it('shows a waiting approval each account in full, read through the caller\'s client and never stored', async () => {
    const rows = [staged([{ payment_order_id: ORDER_A, payee_account: '8327-****7890' }, { payment_order_id: ORDER_B, payee_account: 'BG 5050-1055' }])]
    const [listed] = await withPayeeAccountsInFull(db.supabase as never, COMPANY, rows)
    expect((listed.preview_data as { payment_orders: unknown[] }).payment_orders).toEqual([
      { payment_order_id: ORDER_A, payee_account: '8327 1234567890' },
      { payment_order_id: ORDER_B, payee_account: 'BG 5050-1055' },
    ])
    // The stored row is left as it was: the staged preview keeps the employee's account masked.
    expect(rows[0].preview_data.payment_orders[0]).toEqual({ payment_order_id: ORDER_A, payee_account: '8327-****7890' })
    expect(db.calls.some((c) => c.method === 'update' || c.method === 'insert')).toBe(false)
    expect(db.calls).toContainEqual(expect.objectContaining({ table: 'payment_orders', method: 'eq', args: ['company_id', COMPANY] }))
  })

  it('shows the banking day approving it today gives, which moves on while the proposal waits', async () => {
    const line = (requested: string) => ({ payment_order_id: ORDER_A, payee_account: 'BG 5050-1055', requested_execution_date: requested, execution_date: '2026-12-11' })
    db = createTableMockSupabase({ payment_orders: { data: [{ id: ORDER_A, ...SUPPLIER_BG, requested_execution_date: '2026-12-11' }] } })
    const dayShown = async (requested: string, today: string) => {
      const [listed] = await withPayeeAccountsInFull(db.supabase as never, COMPANY, [staged([line(requested)])], today)
      return (listed.preview_data as { payment_orders: unknown[] }).payment_orders[0]
    }
    expect(await dayShown('2026-12-11', '2026-12-10')).toMatchObject({ execution_date: '2026-12-11' })
    // Friday the 11th: the next banking day is Monday the 14th.
    expect(await dayShown('2026-12-11', '2026-12-11')).toMatchObject({ execution_date: '2026-12-14' })
    // A day changed on the payment since staging keeps the staged form: the approval refuses it.
    expect(await dayShown('2026-12-10', '2026-12-11')).toMatchObject({ execution_date: '2026-12-11' })
  })

  it('keeps the staged form of an account that changed since staging, which the approval refuses anyway', async () => {
    db = createTableMockSupabase({ payment_orders: { data: [{ id: ORDER_A, ...EMPLOYEE, payee_account: '9999999999' }] } })
    const [listed] = await withPayeeAccountsInFull(db.supabase as never, COMPANY, [staged([{ payment_order_id: ORDER_A, payee_account: '8327-****7890' }])])
    expect((listed.preview_data as { payment_orders: unknown[] }).payment_orders).toEqual([{ payment_order_id: ORDER_A, payee_account: '8327-****7890' }])
  })

  it('reads nothing for other proposals, or for one no longer waiting', async () => {
    const rows = [
      staged([{ payment_order_id: ORDER_A, payee_account: '8327-****7890' }], { operation_type: 'approve_payment_orders' }),
      staged([{ payment_order_id: ORDER_A, payee_account: '8327-****7890' }], { status: 'committed' }),
    ]
    expect(await withPayeeAccountsInFull(db.supabase as never, COMPANY, rows)).toEqual(rows)
    expect(db.calls.filter((c) => c.table === 'payment_orders')).toEqual([])
  })

  it('lists the rows as stored when the orders cannot be read', async () => {
    db = createTableMockSupabase({ payment_orders: { data: null, error: { message: 'connection reset' } } })
    const rows = [staged([{ payment_order_id: ORDER_A, payee_account: '8327-****7890' }])]
    expect(await withPayeeAccountsInFull(db.supabase as never, COMPANY, rows)).toEqual(rows)
  })
})
