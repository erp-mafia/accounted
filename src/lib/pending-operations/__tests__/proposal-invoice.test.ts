/**
 * The supplier invoice a waiting proposal is about, as the attest view shows
 * one: what an invoice it registers rests on, whether the approver may attest
 * it in the same press, and the invoice it asks for the attest of.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { createRowsMockSupabase } from '@/tests/helpers'

const memberRows = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: () => memberRows.client }))

import { loadProposalInvoice } from '../proposal-invoice'
import { attestAskedFor, isAboutSupplierInvoice } from '../proposal-invoice-type'

const COMPANY = 'company-1'
const SUPPLIER = '11111111-1111-4111-8111-111111111111'
const INVOICE = '22222222-2222-4222-8222-222222222222'
type Row = Record<string, unknown>

const STAGED = {
  inbox_item_id: 'item-1',
  supplier_id: SUPPLIER,
  supplier_invoice_number: 'F-1',
  invoice_date: '2098-05-15',
  due_date: '2098-06-14',
  currency: 'SEK',
  exchange_rate: null,
  vat_treatment: 'standard_25',
  subtotal: 1000,
  vat_amount: 250,
  total: 1250,
  payment_reference: '12344',
  items: [
    { description: 'Frakt', line_total: 100, account_number: '5710', vat_rate: 0.25, vat_amount: 25 },
    { description: 'Papper', line_total: 900, account_number: '6110', vat_rate: 0.25, vat_amount: 225 },
  ],
}

const earlier = (id: string, account: string, date: string): Row => ({
  id, company_id: COMPANY, supplier_id: SUPPLIER, status: 'paid', is_credit_note: false, invoice_date: date, registration_journal_entry_id: `entry-${id}`, total: 500, currency: 'SEK',
  items: [{ id: `${id}-1`, account_number: account, line_total: 500, accrual_balance_account: null }],
})
const bankRow = (id: string, over: Row = {}): Row => ({ id, company_id: COMPANY, date: '2098-06-10', amount: -1250, currency: 'SEK', description: 'Bg-betalning', reference: '12344', potential_supplier_invoice_id: null, ...over })
const policy = (over: Row = {}): Row => ({
  company_id: COMPANY, enabled: true, threshold_amount: null, mode: 'any', attesters: ['anna'], preparer_may_attest: true, updated_by: 'anna', updated_at: '2098-01-01T00:00:00Z',
  // The embedded substitutions' period, as the rows mock reads a filter on them.
  'company_attest_substitutes.starts_on': '2000-01-01', 'company_attest_substitutes.ends_on': '2999-01-01',
  ...over,
})

function read(params: Row, tables: Record<string, Row[]> = {}, options: { type?: string; settings?: Row; userId?: string } = {}) {
  memberRows.client = createRowsMockSupabase({ company_members: ['anna', 'bo'].map((user_id) => ({ company_id: COMPANY, user_id, role: 'member' })) }).supabase
  const { supabase } = createRowsMockSupabase({
    suppliers: [{ id: SUPPLIER, company_id: COMPANY, name: 'Exempel Kontor AB', supplier_type: 'swedish_business', bankgiro: null, plusgiro: null }],
    company_settings: [{ company_id: COMPANY, accounting_method: 'accrual', defer_invoice_booking: false, ...options.settings }],
    chart_of_accounts: [{ company_id: COMPANY, account_number: '6110', account_name: 'Kontorsmateriel' }],
    ...tables,
  })
  return loadProposalInvoice(
    { supabase: supabase as unknown as SupabaseClient, companyId: COMPANY, userId: options.userId ?? 'anna', log: createLogger('test') },
    { operation_type: options.type ?? 'create_supplier_invoice_from_inbox', params },
  )
}

describe('which proposals are about a supplier invoice', () => {
  it('one that registers it from the inbox, and one that attests it', () => {
    expect(isAboutSupplierInvoice({ operation_type: 'create_supplier_invoice_from_inbox', params: STAGED })).toBe(true)
    expect(isAboutSupplierInvoice({ operation_type: 'create_supplier_invoice_from_inbox', params: { mode: 'register_booked' } })).toBe(false)
    expect(isAboutSupplierInvoice({ operation_type: 'approve_supplier_invoice', params: { supplier_invoice_id: INVOICE } })).toBe(true)
    expect(isAboutSupplierInvoice({ operation_type: 'categorize_transaction', params: {} })).toBe(false)
    expect(attestAskedFor({ operation_type: 'approve_supplier_invoice', params: { supplier_invoice_id: INVOICE } })).toBe(INVOICE)
    expect(attestAskedFor({ operation_type: 'credit_supplier_invoice', params: { supplier_invoice_id: INVOICE } })).toBeNull()
  })
})

describe('a credit note the approval registers on its own', () => {
  it('is nothing to attest or pay: the attest view leaves it to its own card', async () => {
    const params = { ...STAGED, own_credit: true }
    expect(isAboutSupplierInvoice({ operation_type: 'create_supplier_invoice_from_inbox', params })).toBe(false)
    expect(await read(params)).toBeNull()
  })
})

describe('an invoice the approval registers', () => {
  it('says the largest account first, why, the day it books on and when it is due', async () => {
    expect(await read(STAGED, { supplier_invoices: [earlier('a', '6110', '2098-04-01'), earlier('b', '6110', '2098-03-01')] })).toEqual({
      kind: 'registers',
      supplier_name: 'Exempel Kontor AB',
      supplier_invoice_number: 'F-1',
      facts: {
        what: 'Papper',
        accounts: [
          { account: '6110', amount: 900, name: 'Kontorsmateriel' },
          { account: '5710', amount: 100, name: null },
        ],
        accounts_currency: 'SEK',
        reason: { kind: 'same', count: 2 },
        booked: null,
        looks_paid: null,
      },
      due: '2098-06-14',
      books_on: '2098-05-15',
      attest: false,
    })
  })

  it('says the account the supplier usually lands on when this one differs', async () => {
    expect(await read(STAGED, { supplier_invoices: [earlier('a', '5410', '2098-04-01')] })).toMatchObject({ facts: { reason: { kind: 'differs', usual: '5410' } } })
  })

  it('says it looks paid when exactly one open bank row pays it', async () => {
    const paid = async (rows: Row[]) => ((await read(STAGED, { open_bank_rows: rows })) as { facts: { looks_paid: unknown } }).facts.looks_paid
    expect(await paid([bankRow('t1')])).toEqual({ kind: 'bank_row', date: '2098-06-10' })
    expect(await paid([bankRow('t1'), bankRow('t2')])).toBeNull()
    expect(await paid([bankRow('t1', { date: '2098-05-01' })])).toBeNull()
    expect(await paid([bankRow('t1', { potential_supplier_invoice_id: INVOICE })])).toBeNull()
    expect(await paid([bankRow('t1', { amount: -1300 })])).toBeNull()
    expect(await paid([bankRow('t1', { company_id: 'company-2' })])).toBeNull()
  })

  it('books nothing under kontantmetoden, or where the company books in a step of its own, and is not attested in the same press', async () => {
    const tables = { company_attest_policies: [policy()] }
    expect(await read(STAGED, tables, { settings: { accounting_method: 'cash' } })).toMatchObject({ books_on: null, attest: false })
    expect(await read(STAGED, tables, { settings: { defer_invoice_booking: true } })).toMatchObject({ books_on: null, attest: false })
  })

  it('is attested in the same press only by an attester who may attest what they register themselves', async () => {
    const attest = async (over: Row, userId = 'anna', limits: Row[] = []) =>
      ((await read(STAGED, { company_attest_policies: [policy(over)], company_attest_limits: limits }, { userId })) as { attest: boolean }).attest
    expect(await attest({})).toBe(true)
    expect(await attest({ preparer_may_attest: false, attesters: ['anna', 'bo'] })).toBe(false)
    expect(await attest({}, 'bo')).toBe(false)
    expect(await attest({ enabled: false })).toBe(false)
    expect(await attest({ threshold_amount: 5000 })).toBe(false)
    expect(await attest({}, 'anna', [{ company_id: COMPANY, user_id: 'anna', scope: 'supplier_invoice', max_amount_sek: 500 }])).toBe(false)
  })

  it('answers nothing for staged fields that no longer read', async () => {
    expect(await read({ ...STAGED, items: [] })).toBeNull()
  })
})

describe('an invoice the approval attests', () => {
  const invoice = { id: INVOICE, company_id: COMPANY, supplier_invoice_number: '4471', arrival_number: 7, total: '1250.00', currency: 'SEK', due_date: '2098-06-14', supplier: { name: 'Exempel Kontor AB' } }
  const asked = (params: Row, rows: Row[] = [invoice]) => read(params, { supplier_invoices: rows }, { type: 'approve_supplier_invoice' })

  it('names it for the attest view', async () => {
    expect(await asked({ supplier_invoice_id: INVOICE })).toMatchObject({
      kind: 'attests',
      invoice: { supplier_invoice_id: INVOICE, supplier_name: 'Exempel Kontor AB', supplier_invoice_number: '4471', arrival_number: 7, total: 1250, currency: 'SEK', due_date: '2098-06-14' },
    })
  })

  it('answers nothing for another company’s invoice, or an id that is none', async () => {
    expect(await asked({ supplier_invoice_id: INVOICE }, [{ ...invoice, company_id: 'company-2' }])).toBeNull()
    expect(await asked({ supplier_invoice_id: 'nope' })).toBeNull()
  })
})
