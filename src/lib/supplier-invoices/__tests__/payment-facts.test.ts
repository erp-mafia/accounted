import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { supplierInvoiceMatchLevel } from '@/lib/invoices/supplier-invoice-matching'
import {
  accountsFollowedSince,
  loadSupplierInvoicePaymentFacts,
  loadSupplierInvoicePaymentFactsByVerifikat,
} from '@/lib/supplier-invoices/payment-facts'

const COMPANY = 'company-1'
const TODAY = '2026-12-16'
type Row = Record<string, unknown>

const invoice = (id: string, over: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  user_id: 'user-1',
  supplier_id: 'supplier-1',
  status: 'approved',
  approved_at: '2026-12-02T08:00:00Z',
  is_credit_note: false,
  currency: 'SEK',
  total: 645,
  total_sek: 645,
  exchange_rate: null,
  invoice_date: '2026-11-20',
  due_date: '2026-12-20',
  remaining_amount: 645,
  auto_debit: false,
  bank_entered_at: null,
  paid_at: null,
  registration_journal_entry_id: null,
  payment_journal_entry_id: null,
  ...over,
})
const account = (id: string, over: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  name: 'Företagskontot',
  ledger_account: '1930',
  enabled: true,
  kind: 'bank',
  bank_connection_id: 'connection-1',
  ...over,
})
const connection = (over: Row = {}): Row => ({ id: 'connection-1', company_id: COMPANY, status: 'active', last_synced_at: '2026-12-16T05:00:00Z', ...over })
const bankRow = (id: string, over: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  cash_account_id: 'account-1',
  date: '2026-10-01',
  amount: -99,
  potential_supplier_invoice_id: null,
  ...over,
})

const read = async (tables: Record<string, Row[]>, ids: string[]) => {
  const { supabase } = createRowsMockSupabase(tables)
  return loadSupplierInvoicePaymentFacts(supabase as never, COMPANY, ids, TODAY)
}

describe('loadSupplierInvoicePaymentFacts', () => {
  it('reads nothing for no ids, and leaves another company out', async () => {
    expect((await read({}, [])).size).toBe(0)
    const facts = await read({ supplier_invoices: [invoice('a'), invoice('b', { company_id: 'company-2' })] }, ['a', 'b'])
    expect([...facts.keys()]).toEqual(['a'])
  })

  it('names the account of the bank row that paid, at the last payment’s day', async () => {
    const facts = await read(
      {
        supplier_invoices: [invoice('a', { status: 'paid', remaining_amount: 0, paid_at: '2026-12-15T12:00:00Z' })],
        supplier_invoice_payments: [
          { id: 'p1', company_id: COMPANY, supplier_invoice_id: 'a', payment_date: '2026-12-01', transaction_id: null, journal_entry_id: 'entry-1' },
          { id: 'p2', company_id: COMPANY, supplier_invoice_id: 'a', payment_date: '2026-12-14', transaction_id: 'row-1', journal_entry_id: 'entry-2' },
        ],
        transactions: [bankRow('row-1')],
        cash_accounts: [account('account-1')],
      },
      ['a'],
    )
    expect(facts.get('a')!.proof.paid).toEqual({ date: '2026-12-14', account: 'Företagskontot' })
  })

  it('a payment without a bank row names the cash account its verifikat credits, and none when nothing names it', async () => {
    const payment = { company_id: COMPANY, payment_date: '2026-12-14', transaction_id: null }
    const facts = await read(
      {
        supplier_invoices: [invoice('a', { status: 'paid' }), invoice('b', { status: 'paid' })],
        supplier_invoice_payments: [
          { id: 'p1', supplier_invoice_id: 'a', journal_entry_id: 'entry-a', ...payment },
          { id: 'p2', supplier_invoice_id: 'b', journal_entry_id: 'entry-b', ...payment },
        ],
        journal_entry_lines: [
          { journal_entry_id: 'entry-a', account_number: '2440', credit_amount: 0 },
          { journal_entry_id: 'entry-a', account_number: '1940', credit_amount: 645 },
          { journal_entry_id: 'entry-b', account_number: '1910', credit_amount: 645 },
        ],
        cash_accounts: [account('account-1'), account('account-2', { name: 'Sparkontot', ledger_account: '1940' })],
      },
      ['a', 'b'],
    )
    expect(facts.get('a')!.proof.paid).toEqual({ date: '2026-12-14', account: 'Sparkontot' })
    expect(facts.get('b')!.proof.paid).toEqual({ date: '2026-12-14', account: null })
  })

  it('a private payment is owed while its utlägg waits for a payout, never an egen insättning', async () => {
    const claim = { company_id: COMPANY, status: 'registered', claimant_name: 'Anna Lind', liability_account: '2893' }
    const facts = await read(
      {
        supplier_invoices: ['owed', 'repaid', 'own'].map((id) => invoice(id, { status: 'paid', payment_journal_entry_id: `entry-${id}` })),
        expense_claims: [
          { id: 'c1', journal_entry_id: 'entry-owed', ...claim },
          { id: 'c2', journal_entry_id: 'entry-repaid', ...claim, status: 'paid' },
          { id: 'c3', journal_entry_id: 'entry-own', ...claim, liability_account: '2018' },
        ],
      },
      ['owed', 'repaid', 'own'],
    )
    expect(facts.get('owed')!.proof.expense_owed).toEqual({ payer: 'Anna Lind' })
    expect(facts.get('repaid')!.proof.expense_owed).toBeNull()
    expect(facts.get('own')!.proof.expense_owed).toBeNull()
  })

  it('gives a payment file its day, from the open file and not an older one', async () => {
    const facts = await read(
      {
        supplier_invoices: [invoice('a')],
        supplier_payment_batch_items: [
          { id: 'i0', company_id: COMPANY, supplier_invoice_id: 'a', batch_id: 'old', payment_date: '2026-11-01', batch: { id: 'old', status: 'cancelled', created_at: '2026-10-30T08:00:00Z' } },
          { id: 'i1', company_id: COMPANY, supplier_invoice_id: 'a', batch_id: 'open', payment_date: '2026-12-18', batch: { id: 'open', status: 'created', created_at: '2026-12-12T08:00:00Z' } },
        ],
      },
      ['a'],
    )
    expect(facts.get('a')!.open_payment!.batch!.id).toBe('open')
    expect(facts.get('a')!.proof.file_payment_day).toBe('2026-12-18')
  })

  it.each([
    ['signed', true],
    ['created', false],
  ])('an order in a signing that is %s: the bank confirms it %s', async (signing, confirming) => {
    const facts = await read(
      {
        supplier_invoices: [invoice('a')],
        payment_orders: [
          { id: 'order-1', company_id: COMPANY, supplier_invoice_id: 'a', status: 'awaiting_signature', batch_id: 'signing-1', outcome_unknown_at: null, created_at: '2026-12-12T08:00:00Z', requested_execution_date: '2026-12-20', supplier_invoice_payment_id: null },
        ],
        payment_order_batches: [{ id: 'signing-1', company_id: COMPANY, status: signing }],
      },
      ['a'],
    )
    expect(facts.get('a')!.proof.bank_confirming).toBe(confirming)
  })
})

describe('ingen betalning hittad: said only where the accounts were searched', () => {
  const late = (over: Row = {}) => invoice('a', { status: 'overdue', due_date: '2026-12-03', ...over })
  const searched = async (tables: Record<string, Row[]>) =>
    (
      await read(
        { supplier_invoices: [late()], cash_accounts: [account('account-1')], bank_connections: [connection()], transactions: [bankRow('first')], ...tables },
        ['a'],
      )
    ).get('a')!.proof.searched_without_hit

  it('every account is followed since before the invoice and no row may be its payment', async () => {
    expect(await searched({})).toBe(true)
  })

  it('stands until the oldest feed it read is no longer fresh', async () => {
    const proofOf = async (connections: Row[]) =>
      (
        await read(
          {
            supplier_invoices: [late()],
            cash_accounts: [account('account-1'), account('account-2', { ledger_account: '1940', bank_connection_id: 'connection-2' })],
            bank_connections: connections,
            transactions: [bankRow('first'), bankRow('first-2', { cash_account_id: 'account-2' })],
          },
          ['a'],
        )
      ).get('a')!.proof
    const proof = await proofOf([connection(), connection({ id: 'connection-2', last_synced_at: '2026-12-14T05:00:00Z' })])
    expect(proof).toMatchObject({ searched_without_hit: true, searched_until: '2026-12-17' })
    expect((await proofOf([connection()])).searched_until).toBeNull()
  })

  it.each<[string, Record<string, Row[]>]>([
    ['no connected bank account', { cash_accounts: [account('account-1', { bank_connection_id: null })] }],
    ['an account no feed reads', { cash_accounts: [account('account-1'), account('account-2', { bank_connection_id: null })] }],
    ['an ended connection', { bank_connections: [connection({ status: 'expired' })] }],
    ['a feed that has gone quiet', { bank_connections: [connection({ last_synced_at: '2026-12-10T05:00:00Z' })] }],
    ['rows that start after the invoice', { transactions: [bankRow('first', { date: '2026-11-25' })] }],
    ['no bank row at all', { transactions: [] }],
    ['a row proposed as its payment', { transactions: [bankRow('first'), bankRow('r', { date: '2026-12-02', amount: -640, potential_supplier_invoice_id: 'a' })] }],
    ['an outgoing row for what is left', { transactions: [bankRow('first'), bankRow('r', { date: '2026-12-02', amount: -645 })] }],
    ['an invoice in another currency', { supplier_invoices: [late({ currency: 'EUR' })] }],
  ])('not with %s', async (_name, tables) => {
    expect(await searched(tables)).toBe(false)
  })

  it('an outgoing row in whole kronor may be it too, one from before the invoice may not', async () => {
    const ore = { supplier_invoices: [late({ remaining_amount: 645.4 })] }
    expect(await searched({ ...ore, transactions: [bankRow('first'), bankRow('r', { date: '2026-12-02', amount: -645 })] })).toBe(false)
    expect(await searched({ transactions: [bankRow('first'), bankRow('r', { date: '2026-11-02', amount: -645 })] })).toBe(true)
  })

  it('a failed read says nothing rather than failing the state', async () => {
    const { supabase } = createRowsMockSupabase({ supplier_invoices: [late()] })
    const failing = {
      ...supabase,
      from: (table: string) => {
        if (table === 'cash_accounts') throw new Error('statement timeout')
        return supabase.from(table)
      },
    }
    const facts = await loadSupplierInvoicePaymentFacts(failing as never, COMPANY, ['a'], TODAY)
    expect(facts.get('a')).toMatchObject({ status: 'overdue', proof: { searched_without_hit: false } })
  })

  it('follows from the account with the shortest history, and a card only when it is connected', () => {
    const connections = [{ id: 'c', status: 'active', last_synced_at: '2026-12-15T05:00:00Z' }]
    const followed = { enabled: true, kind: 'bank', bank_connection_id: 'c' }
    const first = new Map([['a', '2026-01-01'], ['b', '2026-06-01']])
    expect(accountsFollowedSince([{ id: 'a', ...followed }, { id: 'b', ...followed }], connections, first, TODAY)).toEqual({
      since: '2026-06-01',
      freshUntil: '2026-12-18',
    })
    expect(
      accountsFollowedSince([{ id: 'a', ...followed }, { id: 'card', enabled: true, kind: 'card', bank_connection_id: null }], connections, first, TODAY)?.since,
    ).toBe('2026-01-01')
    expect(accountsFollowedSince([{ id: 'a', ...followed, enabled: false }], connections, first, TODAY)).toBeNull()
  })
})

describe('a bank row that looks like the payment of an unpaid invoice', () => {
  const rules = { evidenceLevel: supplierInvoiceMatchLevel }
  // 999-0003 is a valid bankgiro (the giro reading checks it).
  const supplier = { name: 'Exempelrör AB', bankgiro: '999-0003', plusgiro: null }
  const late = (id: string, over: Row = {}) =>
    invoice(id, { status: 'overdue', invoice_date: '2026-11-01', due_date: '2026-11-30', payment_reference: '4711', payee_bankgiro: null, payee_plusgiro: null, supplier, ...over })
  const proposed = (id: string, invoiceId: string, over: Row = {}) =>
    bankRow(id, { date: '2026-12-08', amount: -645, currency: 'SEK', reference: '4711', potential_supplier_invoice_id: invoiceId, ...over })
  const looksPaid = async (tables: Record<string, Row[]>, withRules = true) => {
    const { supabase } = createRowsMockSupabase(tables)
    const facts = await loadSupplierInvoicePaymentFacts(supabase as never, COMPANY, ['a'], TODAY, withRules ? rules : null)
    return facts.get('a')!.proof.looks_paid
  }

  it('names the one open row proposed as its payment, its day and how sure the matcher is', async () => {
    expect(await looksPaid({ supplier_invoices: [late('a')], open_bank_rows: [proposed('r', 'a')] })).toEqual({
      transaction_id: 'r',
      date: '2026-12-08',
      level: 'exakt',
    })
    // The giro and what is left, a month late: stark.
    expect(
      await looksPaid({ supplier_invoices: [late('a', { payment_reference: null })], open_bank_rows: [proposed('r', 'a', { reference: null, counterparty_account: '999-0003' })] }),
    ).toMatchObject({ level: 'stark' })
  })

  it.each<[string, Record<string, Row[]>]>([
    ['no row proposed', { supplier_invoices: [late('a')], open_bank_rows: [] }],
    ['two rows proposed: which one is the person\'s call', { supplier_invoices: [late('a')], open_bank_rows: [proposed('r1', 'a'), proposed('r2', 'a')] }],
    ['a part payment by the OCR', { supplier_invoices: [late('a')], open_bank_rows: [proposed('r', 'a', { amount: -300 })] }],
    ['a row proposed for another invoice', { supplier_invoices: [late('a')], open_bank_rows: [proposed('r', 'b')] }],
    ['a paid invoice', { supplier_invoices: [late('a', { status: 'paid', remaining_amount: 0 })], open_bank_rows: [proposed('r', 'a')] }],
  ])('says nothing with %s', async (_name, tables) => {
    expect((await looksPaid(tables)) ?? null).toBeNull()
  })

  it('names it before the due date too: a payment already gone must not read as one to pay', async () => {
    expect(
      await looksPaid({ supplier_invoices: [late('a', { status: 'approved', due_date: '2026-12-30' })], open_bank_rows: [proposed('r', 'a')] }),
    ).toMatchObject({ transaction_id: 'r', level: 'exakt' })
  })

  it('says nothing without the matcher\'s rules', async () => {
    expect(await looksPaid({ supplier_invoices: [late('a')], open_bank_rows: [proposed('r', 'a')] }, false)).toBeNull()
  })
})

describe('a posted verifikat that already books the payment of an unpaid invoice', () => {
  const late = (id: string, over: Row = {}) => invoice(id, { status: 'overdue', invoice_date: '2026-11-01', due_date: '2026-11-30', ...over })
  // The bank row the verifikat books, and the verifikat: Dr leverantörsskulder, Cr the bank.
  const tables = (over: Record<string, Row[]> = {}): Record<string, Row[]> => ({
    supplier_invoices: [late('a')],
    transactions: [bankRow('r', { date: '2026-12-02', amount: -645, journal_entry_id: 'je-9' })],
    journal_entries: [{ id: 'je-9', company_id: COMPANY, status: 'posted', voucher_series: 'A', voucher_number: 123 }],
    journal_entry_lines: [
      { id: 'l1', journal_entry_id: 'je-9', account_number: '2440', debit_amount: 645, credit_amount: 0 },
      { id: 'l2', journal_entry_id: 'je-9', account_number: '1930', debit_amount: 0, credit_amount: 645 },
    ],
    supplier_invoice_payments: [],
    ...over,
  })
  const bookedOf = async (t: Record<string, Row[]>) => {
    const { supabase } = createRowsMockSupabase(t)
    return (await loadSupplierInvoicePaymentFacts(supabase as never, COMPANY, ['a'], TODAY)).get('a')!.proof.booked_payment ?? null
  }

  it('names the one verifikat that books a bank row of what is left against leverantörsskulder', async () => {
    expect(await bookedOf(tables())).toEqual({ journal_entry_id: 'je-9', voucher_series: 'A', voucher_number: 123, date: '2026-12-02' })
  })

  it.each<[string, Record<string, Row[]>]>([
    ['the bank row booked to a cost again (maybe twice)', {
      journal_entry_lines: [
        { id: 'l1', journal_entry_id: 'je-9', account_number: '6110', debit_amount: 645, credit_amount: 0 },
        { id: 'l2', journal_entry_id: 'je-9', account_number: '1930', debit_amount: 0, credit_amount: 645 },
      ],
    }],
    ['a verifikat linked to another invoice already', { supplier_invoice_payments: [{ id: 'p', company_id: COMPANY, journal_entry_id: 'je-9', supplier_invoice_id: 'b' }] }],
    ['a bank row from before the invoice', { transactions: [bankRow('r', { date: '2026-10-20', amount: -645, journal_entry_id: 'je-9' })] }],
    ['a reversed verifikat', { journal_entries: [{ id: 'je-9', company_id: COMPANY, status: 'reversed', voucher_series: 'A', voucher_number: 123 }] }],
    ['another open invoice of the same amount it could pay', { supplier_invoices: [late('a'), late('b')] }],
    ['two verifikat that each could be it', {
      transactions: [bankRow('r', { date: '2026-12-02', amount: -645, journal_entry_id: 'je-9' }), bankRow('r2', { date: '2026-12-05', amount: -645, journal_entry_id: 'je-10' })],
      journal_entries: [
        { id: 'je-9', company_id: COMPANY, status: 'posted', voucher_series: 'A', voucher_number: 123 },
        { id: 'je-10', company_id: COMPANY, status: 'posted', voucher_series: 'A', voucher_number: 124 },
      ],
      journal_entry_lines: [
        { id: 'l1', journal_entry_id: 'je-9', account_number: '2440', debit_amount: 645, credit_amount: 0 },
        { id: 'l3', journal_entry_id: 'je-10', account_number: '2440', debit_amount: 645, credit_amount: 0 },
      ],
    }],
  ])('says nothing with %s', async (_name, over) => {
    expect(await bookedOf(tables(over))).toBeNull()
  })
})

describe('loadSupplierInvoicePaymentFactsByVerifikat', () => {
  it('finds the invoice by its registration or by the payment that booked all of it', async () => {
    const { supabase } = createRowsMockSupabase({
      supplier_invoices: [
        invoice('a', { registration_journal_entry_id: 'entry-a' }),
        invoice('b', { status: 'paid', payment_journal_entry_id: 'entry-b' }),
      ],
    })
    const facts = await loadSupplierInvoicePaymentFactsByVerifikat(supabase as never, COMPANY, ['entry-a', 'entry-b', 'entry-c'], TODAY)
    expect([...facts].map(([entry, f]) => [entry, f.id]).sort()).toEqual([['entry-a', 'a'], ['entry-b', 'b']])
  })
})
