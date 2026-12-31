import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { supplierInvoiceMatchLevel } from '@/lib/invoices/supplier-invoice-matching'
import { loadSupplierInvoiceDecisionFacts } from '../decision-facts'

const COMPANY = 'company-1'
type Row = Record<string, unknown>

const item = (id: string, account_number: string | null, line_total: number, over: Row = {}) => ({ id, account_number, line_total, accrual_balance_account: null, ...over })
const invoice = (id: string, over: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  supplier_id: 'supplier-1',
  status: 'registered',
  approved_at: null,
  is_credit_note: false,
  currency: 'SEK',
  total: 1250,
  remaining_amount: 1250,
  invoice_date: '2098-12-01',
  due_date: '2099-01-01',
  auto_debit: false,
  bank_entered_at: null,
  paid_at: null,
  payment_journal_entry_id: null,
  document_id: null,
  registration_journal_entry_id: null,
  items: [item(`${id}-1`, '5410', 1000)],
  ...over,
})
const entry = (id: string, over: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  status: 'posted',
  voucher_series: 'A',
  voucher_number: 12,
  entry_date: '2098-12-01',
  lines: [
    { account_number: '5410', debit_amount: 1000, credit_amount: 0 },
    { account_number: '2641', debit_amount: 250, credit_amount: 0 },
    { account_number: '2440', debit_amount: 0, credit_amount: 1250 },
  ],
  ...over,
})
const earlier = (id: string, account: string, date: string, over: Row = {}) =>
  invoice(id, { status: 'paid', invoice_date: date, registration_journal_entry_id: `entry-${id}`, items: [item(`${id}-1`, account, 500)], ...over })

const read = (tables: Record<string, Row[]>, ids: string[]) =>
  loadSupplierInvoiceDecisionFacts(createRowsMockSupabase(tables).supabase as never, COMPANY, ids, { evidenceLevel: supplierInvoiceMatchLevel })

describe('loadSupplierInvoiceDecisionFacts', () => {
  it('reads nothing for no ids, and leaves another company’s invoice out', async () => {
    expect((await read({}, [])).size).toBe(0)
    const facts = await read({ supplier_invoices: [invoice('a'), invoice('b', { company_id: 'company-2' })] }, ['a', 'b'])
    expect([...facts.keys()]).toEqual(['a'])
  })

  it('says the account by the company’s own name, with the rows on it', async () => {
    const facts = await read(
      {
        supplier_invoices: [invoice('a', { items: [item('i1', '5410', 400), item('i2', '6110', 100), item('i3', '5410', 500)] })],
        chart_of_accounts: [
          { company_id: COMPANY, account_number: '5410', account_name: 'Förbrukningsinventarier' },
          { company_id: 'company-2', account_number: '6110', account_name: 'Någon annans' },
        ],
      },
      ['a'],
    )
    expect(facts.get('a')).toMatchObject({
      accounts: [
        { account: '5410', amount: 900, name: 'Förbrukningsinventarier', item_ids: ['i1', 'i3'] },
        { account: '6110', amount: 100, name: null, item_ids: ['i2'] },
      ],
      reason: { kind: 'first' },
      booked: null,
      document_id: null,
      looks_paid: null,
    })
  })

  it('compares with the supplier’s own earlier booked invoices, never with itself, a credit note or a reversed one', async () => {
    const facts = await read(
      {
        supplier_invoices: [
          invoice('a', { registration_journal_entry_id: 'entry-a' }),
          earlier('b', '5410', '2098-11-01'),
          earlier('c', '5410', '2098-10-01'),
          earlier('d', '6110', '2098-11-20', { is_credit_note: true }),
          earlier('e', '6110', '2098-11-21', { status: 'reversed' }),
          earlier('f', '6110', '2098-11-22', { registration_journal_entry_id: null }),
          earlier('g', '6110', '2098-11-23', { supplier_id: 'supplier-2' }),
        ],
        journal_entries: [entry('entry-a')],
      },
      ['a'],
    )
    expect(facts.get('a')!.reason).toEqual({ kind: 'same', count: 2 })
  })

  it('says the account the latest one landed on when this one differs', async () => {
    const facts = await read({ supplier_invoices: [invoice('a'), earlier('b', '6110', '2098-11-01')] }, ['a'])
    expect(facts.get('a')!.reason).toEqual({ kind: 'differs', usual: '6110' })
  })

  it('names the verifikat, and reads its account when it was corrected in the books', async () => {
    const lines = [
      { account_number: '6540', debit_amount: 1000, credit_amount: 0 },
      { account_number: '2440', debit_amount: 0, credit_amount: 1000 },
    ]
    const facts = await read(
      { supplier_invoices: [invoice('a', { registration_journal_entry_id: 'entry-a' })], journal_entries: [entry('entry-a', { lines })] },
      ['a'],
    )
    expect(facts.get('a')).toMatchObject({
      booked: { journal_entry_id: 'entry-a', voucher: 'A12', entry_date: '2098-12-01' },
      accounts: [{ account: '6540', amount: 1000, item_ids: [] }],
    })
  })

  it('shows the invoice’s own file, else the one on its verifikat', async () => {
    const facts = await read(
      {
        supplier_invoices: [
          invoice('a', { document_id: 'own', registration_journal_entry_id: 'entry-a' }),
          invoice('b', { registration_journal_entry_id: 'entry-b' }),
        ],
        journal_entries: [entry('entry-a'), entry('entry-b')],
        document_attachments: [
          { id: 'on-b', company_id: COMPANY, original_id: null, journal_entry_id: 'entry-b', is_current_version: true, file_size_bytes: 10, link_struck_at: null, created_at: '2098-12-01T00:00:00Z' },
        ],
      },
      ['a', 'b'],
    )
    expect(facts.get('a')!.document_id).toBe('own')
    expect(facts.get('b')!.document_id).toBe('on-b')
  })

  it('says that it looks paid while it waits for its attest, by the verifikat that books the payment', async () => {
    const facts = await read(
      {
        supplier_invoices: [invoice('a', { registration_journal_entry_id: 'entry-a' })],
        journal_entries: [entry('entry-a'), entry('entry-pay', { voucher_number: 40, entry_date: '2098-12-10' })],
        journal_entry_lines: [
          { id: 'l1', journal_entry_id: 'entry-pay', account_number: '2440', debit_amount: 1250, credit_amount: 0 },
          { id: 'l2', journal_entry_id: 'entry-pay', account_number: '1930', debit_amount: 0, credit_amount: 1250 },
        ],
        transactions: [{ id: 'row-1', company_id: COMPANY, date: '2098-12-10', amount: -1250, journal_entry_id: 'entry-pay' }],
        // The attest policy is on: it holds the payment, and hides nothing here.
        company_attest_policies: [{ company_id: COMPANY, enabled: true, mode: 'any' }],
      },
      ['a'],
    )
    expect(facts.get('a')!.looks_paid).toEqual({ kind: 'verifikat', voucher: 'A40' })
  })

  it('says what it is for in its largest row’s words', async () => {
    const items = [item('i1', '5410', 40, { description: 'Frakt' }), item('i2', '5410', 900, { description: ' Arbetsskor ' }), item('i3', '5410', 5000, { description: null })]
    expect((await read({ supplier_invoices: [invoice('a', { items })] }, ['a'])).get('a')!.what).toBe('Arbetsskor')
    expect((await read({ supplier_invoices: [invoice('a')] }, ['a'])).get('a')!.what).toBeNull()
  })

  it('says the day it would be booked only where booking is a step of its own', async () => {
    const booksOn = async (settings: Row, over: Row = {}) =>
      (await read({ supplier_invoices: [invoice('a', over)], company_settings: [{ company_id: COMPANY, ...settings }], journal_entries: [entry('entry-a')] }, ['a'])).get('a')!.books_on
    const deferring = { accounting_method: 'accrual', defer_invoice_booking: true }
    expect(await booksOn(deferring)).toBe('2098-12-01')
    expect(await booksOn(deferring, { registration_journal_entry_id: 'entry-a' })).toBeNull()
    // Booked at registration: a missing verifikat can be one that came with an import.
    expect(await booksOn({ accounting_method: 'accrual', defer_invoice_booking: false })).toBeNull()
  })

  it('throws when the invoices cannot be read', async () => {
    const failing = { from: () => ({ select: () => ({ eq: () => ({ in: async () => ({ data: null, error: new Error('down') }) }) }) }) }
    await expect(loadSupplierInvoiceDecisionFacts(failing as never, COMPANY, ['a'])).rejects.toThrow('down')
  })
})
