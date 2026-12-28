import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { listUnheardPayments } from '../unheard-payments'

const COMPANY = 'company-1'
/** The day after the payment day most of these ask for. */
const NOW = new Date('2026-12-24T09:00:00Z')

type Row = Record<string, unknown>

/** A signed salary the bank has planned for the 23rd and answered about this morning. */
const salary = (id: string, payee: string, overrides: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  purpose: 'salary',
  status: 'accepted',
  batch_id: 'batch-1',
  signing: { status: 'signed' },
  supplier_invoice_id: null,
  supplier_invoice: null,
  salary_run_id: 'run-1',
  run: { salary_entry_id: 'entry-run' },
  employee_id: `emp-${id}`,
  counter_account: null,
  amount: 28291,
  currency: 'SEK',
  fx_total_amount: null,
  debtor_snapshot: null,
  payee_name: payee,
  cash_account_id: 'acct-1',
  end_to_end_id: `ACC${id}`,
  requested_execution_date: '2026-12-23',
  provider_payment_id: `pay-${id}`,
  provider_status_at: '2026-12-24T08:45:00Z',
  provider_not_found_at: null,
  seen_at_bank_at: null,
  outcome_unknown_at: null,
  matched_transaction_id: null,
  created_at: '2026-12-15T09:00:00Z',
  ...overrides,
})
/** One that is no salary. */
const other = (purpose: string, id: string, payee: string, overrides: Row = {}): Row => salary(id, payee, { purpose, salary_run_id: null, run: null, employee_id: null, ...overrides })
const invoice = (id: string, payee: string, overrides: Row = {}): Row =>
  other('supplier_invoice', id, payee, { supplier_invoice_id: `inv-${id}`, supplier_invoice: { status: 'approved' }, ...overrides })
const tax = (id: string, overrides: Row = {}): Row => other('skattekonto', id, 'Skatteverket', overrides)

/** Money out, as the bank feed brings it: no name of the payee and no id of ours. */
const debit = (id: string, amount: number, date: string, overrides: Row = {}): Row => ({
  id,
  company_id: COMPANY,
  amount: -amount,
  currency: 'SEK',
  date,
  value_date: null,
  cash_account_id: 'acct-1',
  description: 'Överföring',
  original_description: null,
  end_to_end_id: null,
  supplier_invoice_id: null,
  is_ignored: false,
  is_business: null,
  ...overrides,
})
const viaApi = (orderId: string): Row => ({
  company_id: COMPANY,
  payment_order_id: orderId,
  event_type: 'status_changed',
  to_status: 'awaiting_second_signer',
  detail: { second_signature_via_api: true },
})

type Booked = { entry?: string; account: string }
/** What stands in the company's books beside its payments; every debit is open unless `booked` says on which verifikat and account it stands. */
interface Rest {
  debits?: Row[]
  booked?: Record<string, Booked | Booked[]>
  events?: Row[]
  accounts?: Row[]
  pays?: Row[]
}
/** On the verifikat of run-1. */
const ON_RUN = { entry: 'entry-run', account: '7210' }
/** Every debit booked on the run, but for those said to be booked otherwise. */
const onRun = (debits: Row[], booked: Record<string, Booked | Booked[]> = {}): Rest => ({
  debits,
  booked: { ...Object.fromEntries(debits.flatMap(({ id, amount }) => ((amount as number) < 0 ? [[id, ON_RUN]] : []))), ...booked },
})

function books(orders: Row[], { debits = [], booked = {}, events = [], accounts = [], pays = [] }: Rest = {}) {
  const bookings = Object.entries(booked).flatMap(([id, on]) => [on].flat().map(({ entry, account }, i) => ({ id, entry: entry ?? `entry-${id}-${i}`, account })))
  return createRowsMockSupabase({
    payment_orders: orders,
    transactions: debits,
    open_bank_rows: debits.filter(({ id }) => !booked[id as string]).map(({ id }) => ({ id, company_id: COMPANY })),
    bank_row_anchors: bookings.map(({ id, entry }) => ({ company_id: COMPANY, transaction_id: id, journal_entry_id: entry })),
    journal_entries: bookings.map(({ entry, account }) => ({
      id: entry,
      company_id: COMPANY,
      lines: [{ account_number: account, debit_amount: '28291.00' }, { account_number: '1930', debit_amount: 0 }],
    })),
    payment_order_events: events,
    cash_accounts: accounts,
    salary_run_employees: pays,
    salary_runs: [{ id: 'run-1', company_id: COMPANY, status: 'approved', payment_date: '2026-12-23', payment_file_generated_at: null, salary_entry_id: null }],
  })
}
const listed = (orders: Row[], rest: Rest = {}, now = NOW) =>
  listUnheardPayments(books(orders, rest).supabase as unknown as SupabaseClient, COMPANY, now)
const told = async (...args: Parameters<typeof listed>) => (await listed(...args)).map((row) => [row.state, row.payee_names])

describe('listUnheardPayments: which payments are told', () => {
  it('tells a signed payment whose day has passed, whatever it pays, in one row', async () => {
    const orders = [
      invoice('o1', 'Derome Bygg AB', { amount: '1357.10' }),
      salary('o2', 'Anna', { requested_execution_date: '2026-12-22', provider_status_at: '2026-12-23T22:15:00Z' }),
      tax('o3', { amount: 9000 }),
      other('expense_payout', 'o4', 'Bertil', { amount: 400 }),
      // Entered by hand, for no invoice.
      other('manual', 'o5', 'Bygg AB', { amount: 500 }),
    ]
    expect(await listed(orders)).toEqual([
      {
        kind: 'unheard',
        state: 'day_passed',
        payee_names: ['Anna', 'Bertil', 'Bygg AB', 'Derome Bygg AB', 'Skatteverket'],
        amount: 39548.1,
        currency: 'SEK',
        due_date: '2026-12-22',
        answered_at: '2026-12-23T22:15:00Z',
      },
    ])
  })

  it('waits until the day is over in Sweden', async () => {
    // Half past midnight on the 24th in Stockholm is still the 23rd in UTC.
    expect(await told([salary('o1', 'Anna')], {}, new Date('2026-12-23T22:30:00Z'))).toEqual([])
    expect(await told([salary('o1', 'Anna')], {}, new Date('2026-12-23T23:30:00Z'))).toEqual([['day_passed', ['Anna']]])
  })

  it('tells one the bank has not answered about for three days, not one it was quiet about for a day or two', async () => {
    const planned = (id: string, payee: string, answeredAt: string | null) => invoice(id, payee, { requested_execution_date: '2027-01-05', provider_status_at: answeredAt })
    const orders = [
      planned('o1', 'Acme', '2026-12-07T10:00:00Z'),
      planned('o2', 'Bygg AB', '2026-12-21T08:59:00Z'),
      planned('o3', 'Cykel AB', '2026-12-21T09:01:00Z'),
      // Never answered about since it was made, on the 15th.
      planned('o4', 'Derome', null),
    ]
    expect(await listed(orders)).toMatchObject([{ state: 'no_answer', payee_names: ['Acme', 'Bygg AB', 'Derome'], due_date: '2027-01-05', answered_at: '2026-12-07T10:00:00Z' }])
  })

  it('tells one that waits for a second signatory at once, and where that one signs: a signing is signed as a whole', async () => {
    const waiting = (id: string, payee: string, batch: string) => salary(id, payee, { status: 'awaiting_second_signer', batch_id: batch, requested_execution_date: '2027-01-05' })
    const orders = [waiting('o1', 'Anna', 'batch-1'), waiting('o2', 'Bertil', 'batch-1'), waiting('o3', 'Cecilia', 'batch-2'), waiting('o4', 'David', 'batch-2')]
    expect(await told(orders, { events: ['o1', 'o2', 'o3'].map(viaApi) })).toEqual([
      ['second_signature', ['Anna', 'Bertil']],
      ['second_signature_in_bank', ['Cecilia', 'David']],
    ])
    // One that is not told of is signed with the others all the same.
    const paid = { ...waiting('o4', 'David', 'batch-2'), supplier_invoice: { status: 'paid' } }
    expect(await told([...orders.slice(0, 3), paid], { events: ['o1', 'o2', 'o3'].map(viaApi) })).toEqual([
      ['second_signature', ['Anna', 'Bertil']],
      ['second_signature_in_bank', ['Cecilia']],
    ])
  })

  it('asks whether the money left once the day has passed, and until then for the signature, however long the bank has been quiet', async () => {
    const waiting = (id: string, payee: string, overrides: Row) => salary(id, payee, { status: 'awaiting_second_signer', ...overrides })
    const orders = [
      waiting('o1', 'Anna', {}),
      waiting('o2', 'Bertil', { provider_status_at: '2026-12-17T12:49:40Z' }),
      waiting('o3', 'Cecilia', { requested_execution_date: '2027-01-05', provider_status_at: '2026-12-17T12:49:40Z' }),
    ]
    expect(await told(orders, { events: ['o1', 'o2', 'o3'].map(viaApi) })).toEqual([
      ['day_passed', ['Anna', 'Bertil']],
      ['second_signature', ['Cecilia']],
    ])
  })

  it('tells one whose making the bank never answered, before its day too', async () => {
    const lost = tax('o1', { status: 'submitted', signing: { status: 'failed' }, outcome_unknown_at: '2026-12-24T08:00:00Z', provider_status_at: null, requested_execution_date: '2027-01-12' })
    expect(await told([lost])).toEqual([['answer_lost', ['Skatteverket']]])
    // It keeps the mark once a person has settled it.
    for (const status of ['executed', 'cancelled', 'failed']) expect(await told([{ ...lost, status }])).toEqual([])
  })

  describe('one the bank does not find', () => {
    /** The bank answered about it a quarter ago, does not find it since, and is to pay it in the new year. */
    const LOST = { provider_status_at: '2026-12-24T08:30:00Z', provider_not_found_at: '2026-12-24T08:45:00Z', requested_execution_date: '2027-01-05' }

    it('is told at once, whatever it pays, apart from one that may never have been signed', async () => {
      const orders = [
        invoice('o1', 'Derome Bygg AB', LOST),
        salary('o2', 'Anna', { ...LOST, status: 'awaiting_signature' }),
        tax('o3', LOST),
        other('expense_payout', 'o4', 'Bertil', LOST),
        other('manual', 'o5', 'Bygg AB', LOST),
        salary('o6', 'Cecilia', { ...LOST, status: 'submitted', signing: { status: 'failed' } }),
        salary('o7', 'David', { ...LOST, status: 'awaiting_second_signer' }),
        // The bank answers about these two again.
        salary('o8', 'Eva', { ...LOST, provider_status_at: '2026-12-24T08:46:00Z' }),
        salary('o9', 'Fredrik', { ...LOST, provider_not_found_at: '2026-12-20T08:45:00Z' }),
      ]
      expect(await told(orders)).toEqual([
        ['not_found', ['Anna', 'Bertil', 'Bygg AB', 'Derome Bygg AB', 'Skatteverket']],
        ['not_found_unsigned', ['Cecilia', 'David']],
      ])
    })

    it('asks for nothing more once a person has seen it in the online bank, until its payment day has passed since', async () => {
      const seen = (seenAt: string | null, day: string, lostAt = LOST.provider_not_found_at) =>
        told([invoice('o1', 'Bygg AB', { ...LOST, provider_status_at: '2026-12-18T13:00:00Z', provider_not_found_at: lostAt, seen_at_bank_at: seenAt, requested_execution_date: day })])
      const lostOnThe18th = '2026-12-18T14:00:00Z'
      expect(await seen('2026-12-24T08:50:00Z', '2027-01-05')).toEqual([])
      // It leaves today.
      expect(await seen('2026-12-19T08:00:00Z', '2026-12-24', lostOnThe18th)).toEqual([])
      // It should have left yesterday, and nobody has looked since.
      expect(await seen('2026-12-19T08:00:00Z', '2026-12-23', lostOnThe18th)).toEqual([['not_found', ['Bygg AB']]])
      expect(await seen('2026-12-23T08:00:00Z', '2026-12-23', lostOnThe18th)).toEqual([['not_found', ['Bygg AB']]])
      expect(await seen('2026-12-24T08:00:00Z', '2026-12-23', lostOnThe18th)).toEqual([])
      // Seen, found by the bank, and lost again.
      expect(await seen('2026-12-19T08:00:00Z', '2027-01-05')).toEqual([['not_found', ['Bygg AB']]])
    })

    it('asks for the second signature it waits for once it has been seen, in the online bank: none is started here', async () => {
      const waiting = (overrides: Row = {}) =>
        told([salary('o1', 'Anna', { ...LOST, status: 'awaiting_second_signer', seen_at_bank_at: '2026-12-24T08:50:00Z', ...overrides })], { events: [viaApi('o1')] })
      expect(await waiting()).toEqual([['second_signature_in_bank', ['Anna']]])
      // Its day has passed: whether the money left, until somebody has looked since.
      const day = { provider_not_found_at: '2026-12-18T14:00:00Z', provider_status_at: '2026-12-18T13:00:00Z', requested_execution_date: '2026-12-23' }
      expect(await waiting({ ...day, seen_at_bank_at: '2026-12-19T08:00:00Z' })).toEqual([['not_found_unsigned', ['Anna']]])
      expect(await waiting({ ...day, seen_at_bank_at: '2026-12-24T08:00:00Z' })).toEqual([])
    })

    it('is not told once its debit is booked as what it pays', async () => {
      expect(await told([salary('o1', 'Anna', { ...LOST, requested_execution_date: '2026-12-23' })], onRun([debit('tx-1', 28291, '2026-12-23')]))).toEqual([])
    })

    it('is told also when its invoice needs no payment any more: it may leave as a second one, and holds up others until somebody has looked', async () => {
      for (const status of ['paid', 'credited', 'reversed']) {
        expect(await told([invoice('o1', 'Bygg AB', { ...LOST, supplier_invoice: { status } })])).toEqual([['not_found', ['Bygg AB']]])
        // Found by the bank again, it is as any other of an invoice that needs none.
        expect(await told([invoice('o1', 'Bygg AB', { ...LOST, provider_status_at: '2026-12-24T08:46:00Z', supplier_invoice: { status } })])).toEqual([])
      }
    })
  })

  describe('one signed together with a payment that was signed, or that the bank does not find', () => {
    const LOST = { provider_status_at: '2026-12-24T08:30:00Z', provider_not_found_at: '2026-12-24T08:45:00Z', requested_execution_date: '2027-01-05' }

    it('is asked about once its day has passed, though it reads unsigned: the bank may have paid it too', async () => {
      const unsigned = (overrides: Row = {}) => salary('o2', 'Bertil', { status: 'submitted', signing: { status: 'failed' }, ...overrides })
      const signed = salary('o1', 'Anna', { signed_at: '2026-12-15T09:30:00Z', requested_execution_date: '2027-01-05' })
      expect(await told([signed, unsigned()])).toEqual([['day_passed', ['Bertil']]])
      expect(await told([{ ...signed, signed_at: null }, unsigned()])).toEqual([])
      const lost = salary('o1', 'Anna', LOST)
      expect(await told([lost, unsigned()])).toEqual([
        ['day_passed', ['Bertil']],
        ['not_found', ['Anna']],
      ])
      expect(await told([lost, unsigned({ requested_execution_date: '2027-01-05' })])).toEqual([['not_found', ['Anna']]])
      expect(await told([lost, unsigned({ batch_id: 'batch-2' })])).toEqual([['not_found', ['Anna']]])
    })

    it('is signed by the second signatory in the online bank: no signing with the other is started here', async () => {
      const waiting = (id: string, payee: string, overrides: Row = {}) => salary(id, payee, { status: 'awaiting_second_signer', requested_execution_date: '2027-01-05', ...overrides })
      expect(await told([waiting('o1', 'Anna'), waiting('o2', 'Bertil', LOST)], { events: ['o1', 'o2'].map(viaApi) })).toEqual([
        ['not_found_unsigned', ['Bertil']],
        ['second_signature_in_bank', ['Anna']],
      ])
    })

    it('is signed nowhere once the other has been let go here, for the signature would cover it: the row says to cancel it', async () => {
      const waiting = salary('o1', 'Anna', { status: 'awaiting_second_signer', requested_execution_date: '2027-01-05' })
      const letGo = salary('o2', 'Bertil', { status: 'cancelled', provider_status: 'PATC' })
      expect(await told([waiting, letGo], { events: [viaApi('o1')] })).toEqual([['second_signature_let_go', ['Anna']]])
      // Ended by the bank, it is in no basket any more.
      expect(await told([waiting, { ...letGo, provider_status: 'CANC' }], { events: [viaApi('o1')] })).toEqual([['second_signature', ['Anna']]])
      // Said before all else that is known of it, such as that its day has passed.
      expect(await told([{ ...waiting, requested_execution_date: '2026-12-23' }, letGo], { events: [viaApi('o1')] })).toEqual([['second_signature_let_go', ['Anna']]])
    })

    it('nor is one the bank does not find, which can not be cancelled: the row says to answer about it, and once it is seen there to remove it', async () => {
      const waiting = salary('o1', 'Anna', { status: 'awaiting_second_signer', ...LOST })
      const letGo = salary('o2', 'Bertil', { status: 'cancelled', provider_status: 'PATC' })
      const events = [viaApi('o1')]
      expect(await told([waiting, letGo], { events })).toEqual([['second_signature_let_go_not_found', ['Anna']]])
      const seen = { ...waiting, seen_at_bank_at: '2026-12-24T08:50:00Z' }
      expect(await told([seen, letGo], { events })).toEqual([['second_signature_let_go_seen', ['Anna']]])
      // Its payment day has passed since: whether it is still there is asked again.
      const before = { ...seen, requested_execution_date: '2026-12-23', seen_at_bank_at: '2026-12-22T08:50:00Z', provider_not_found_at: '2026-12-22T08:45:00Z', provider_status_at: '2026-12-22T08:30:00Z' }
      expect(await told([before, letGo], { events })).toEqual([['second_signature_let_go_not_found', ['Anna']]])
    })
  })

  it('takes a payment whose BankID finished for signed while the bank confirms it, and no other that nobody has signed', async () => {
    const unsigned = (id: string, status: string, signing: string, overrides: Row = {}) => salary(id, id, { status, signing: { status: signing }, ...overrides })
    const silent = { provider_status_at: '2026-12-07T10:00:00Z' }
    const orders = [
      unsigned('confirming', 'awaiting_signature', 'signed'),
      unsigned('in BankID', 'awaiting_signature', 'awaiting_signature'),
      // Told as "signerades aldrig", and asked for as Signera igen (failed-payments.ts, unsigned-payments.ts).
      unsigned('stopped', 'submitted', 'failed', { ...silent, batch_id: 'batch-2' }),
      unsigned('to sign again', 'submitted', 'created', { ...silent, batch_id: 'batch-3' }),
      ...['draft', 'approved', 'executed', 'rejected', 'cancelled', 'failed'].map((status) => unsigned(status, status, 'signed', silent)),
    ]
    expect(await told(orders)).toEqual([['day_passed', ['confirming']]])
  })

  it('tells one in a BankID the bank has said nothing of for days: it may be signed', async () => {
    const inBankId = (id: string, payee: string, overrides: Row) => salary(id, payee, { status: 'awaiting_signature', signing: { status: 'awaiting_signature' }, provider_status_at: '2026-12-20T10:00:00Z', ...overrides })
    const orders = [inBankId('o1', 'Anna', {}), inBankId('o2', 'Bertil', { requested_execution_date: '2027-01-05' }), inBankId('o3', 'Cecilia', { provider_status_at: '2026-12-22T10:00:00Z' })]
    expect(await told(orders)).toEqual([
      ['day_passed', ['Anna']],
      ['no_answer', ['Bertil']],
    ])
    // It was: its debit stands there.
    expect(await told(orders.slice(0, 2), onRun([debit('tx-1', 28291, '2026-12-23')]))).toEqual([['no_answer', ['Bertil']]])
  })

  it('leaves out an invoice that needs no payment any more, whatever its payment waits for', async () => {
    const waiting = { status: 'awaiting_second_signer', requested_execution_date: '2027-01-05' }
    const lost = { status: 'submitted', outcome_unknown_at: '2026-12-24T08:00:00Z' }
    const orders = ['paid', 'credited', 'reversed'].flatMap((status, i) => [
      invoice(`o${i}`, status, { supplier_invoice: { status } }),
      invoice(`w${i}`, status, { supplier_invoice: { status }, ...waiting }),
      invoice(`l${i}`, status, { supplier_invoice: { status }, ...lost }),
    ])
    expect(await told([...orders, invoice('o9', 'Bygg AB', { supplier_invoice: { status: 'overdue' } })])).toEqual([['day_passed', ['Bygg AB']]])
  })

  it('leaves out a salary nobody has signed to the end that the bank shows has left another way, and tells a signed one of it all the same', async () => {
    const debits = [debit('tx-1', 28291, '2026-12-22', { cash_account_id: 'acct-2' })]
    const later = { requested_execution_date: '2027-01-05' }
    for (const day of [{}, later]) expect(await told([salary('o1', 'Anna', { status: 'awaiting_second_signer', ...day })], { debits })).toEqual([])
    expect(await told([salary('o1', 'Anna', { status: 'submitted', outcome_unknown_at: '2026-12-24T08:00:00Z', ...later })], { debits })).toEqual([])
    expect(await told([salary('o1', 'Anna', { provider_status_at: '2026-12-17T12:00:00Z', ...later })], { debits })).toEqual([['no_answer', ['Anna']]])
    expect(await told([salary('o1', 'Anna')], { debits })).toEqual([['day_passed', ['Anna']]])
  })
})

describe('listUnheardPayments: when the bank row answers', () => {
  const ANNA_TOLD = [['day_passed', ['Anna']]]
  const paid = (amount = 28291, date = '2026-12-23', overrides: Row = {}) => debit('tx-1', amount, date, overrides)

  it('takes a payment for paid once its debit is booked as what it pays', async () => {
    const orders = [salary('o1', 'Anna')]
    for (const date of ['2026-12-22', '2026-12-23', '2026-12-26']) expect(await told(orders, onRun([paid(28291, date)]))).toEqual([])
    expect(await told(orders, onRun([paid(28291, '2026-12-27', { value_date: '2026-12-26' })]))).toEqual([])
    expect(await told(orders, onRun([paid(28291, '2026-12-23', { cash_account_id: null })]))).toEqual([])
    // On the payment day too, of one the bank does not answer about.
    const today = [salary('o1', 'Anna', { requested_execution_date: '2026-12-24', provider_status_at: '2026-12-17T10:00:00Z' })]
    expect(await told(today)).toEqual([['no_answer', ['Anna']]])
    expect(await told(today, onRun([paid(28291, '2026-12-24')]))).toEqual([])
    // And one nobody has signed here to the end, for it can be signed in the online bank.
    const onTax = { debits: [paid()], booked: { 'tx-1': { account: '1630' } } }
    for (const waits of [{ status: 'awaiting_second_signer', requested_execution_date: '2026-12-24' }, { status: 'submitted', outcome_unknown_at: '2026-12-20T08:00:00Z' }]) {
      expect(await told([tax('o1', waits)])).toHaveLength(1)
      expect(await told([tax('o1', waits)], onTax)).toEqual([])
    }
  })

  it('says nothing by a row nobody has booked, nor by one that is booked as something else', async () => {
    const on = (account: string) => ({ account })
    const cases: { order: Row; own: (Booked | Booked[])[]; not: (Booked | Booked[])[] }[] = [
      { order: salary('o1', 'Anna'), own: [ON_RUN, [ON_RUN, on('6570')]], not: [on('7210'), on('2820'), []] },
      { order: salary('o1', 'Anna', { run: [{ salary_entry_id: 'entry-run' }] }), own: [ON_RUN], not: [] },
      { order: salary('o1', 'Anna', { run: { salary_entry_id: null } }), own: [], not: [ON_RUN] },
      { order: tax('o1'), own: [on('1630'), on('2012'), on('2510'), [on('5410'), on('1630')]], not: [on('1940'), on('2890'), []] },
      { order: other('manual', 'o1', 'Bygg AB', { counter_account: '1685' }), own: [on('1685')], not: [on('5410'), []] },
      // Every verifikat here credits 1930: what it credits is where the money left.
      { order: other('manual', 'o1', 'Bygg AB', { counter_account: '1930' }), own: [], not: [on('1940')] },
      // An invoice closes with its debit, and whose utlägg a verifikat pays it does not say.
      { order: invoice('o1', 'Acme'), own: [], not: [on('2440'), []] },
      { order: other('expense_payout', 'o1', 'Bertil'), own: [], not: [on('2820'), on('2893'), []] },
    ]
    for (const { order, own, not } of cases) {
      for (const booking of own) expect(await told([order], { debits: [paid()], booked: { 'tx-1': booking } })).toEqual([])
      for (const booking of not) expect(await told([order], { debits: [paid()], booked: { 'tx-1': booking } })).toEqual([['day_passed', [order.payee_name]]])
    }
  })

  it('takes a row that carries the payment\'s own id for its debit, whatever it pays and whatever a person has made of the row', async () => {
    const named = (overrides: Row = {}) => [paid(28291, '2026-12-29', { end_to_end_id: ' acco1 ', ...overrides })]
    for (const order of [salary('o1', 'Anna'), tax('o1'), invoice('o1', 'Acme'), other('expense_payout', 'o1', 'Bertil')]) {
      for (const made of [{}, { is_ignored: true }, { is_business: false }]) expect(await told([order], { debits: named(made) })).toEqual([])
      expect(await told([order], { debits: named(), booked: { 'tx-1': { account: '5410' } } })).toEqual([])
    }
  })

  it("takes the bank's own id of the payment in the text for the same, and not that of another", async () => {
    const anna = salary('o1', 'Anna', { provider_payment_id: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d' })
    const row = (id: string) => [paid(28291, '2026-12-23', { description: 'Lön december', original_description: `5990000001 EndToEndID: ${id}` })]

    expect(await told([anna], { debits: row('9b1deb4d3b7d4bad9bdd2b0d7b3dcb6d') })).toEqual([])
    expect(await told([anna], { debits: row('1b9d6bcdbbfd4b2d9b5dab8dfbbd4bed') })).toEqual(ANNA_TOLD)
  })

  it("is one salary's when the bank names it, though the run it is booked on pays two of the amount", async () => {
    const anna = salary('o1', 'Anna', { provider_payment_id: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d' })
    const bertil = salary('o2', 'Bertil', { provider_payment_id: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed' })
    const row = debit('t1', 28291, '2026-12-23', { original_description: '5990000001 EndToEndID: 1b9d6bcdbbfd4b2d9b5dab8dfbbd4bed' })

    expect(await told([anna, bertil], onRun([row]))).toEqual(ANNA_TOLD)
  })

  it('does not take another debit for it, though it is booked on the run', async () => {
    const others: Row[] = [
      paid(28291, '2026-12-27'),
      paid(28291, '2026-12-21'),
      paid(28290.99),
      paid(28291, '2026-12-23', { currency: 'EUR' }),
      paid(28291, '2026-12-23', { cash_account_id: 'acct-2' }),
      paid(28291, '2026-12-23', { is_ignored: true }),
      paid(28291, '2026-12-23', { is_business: false }),
      paid(28291, '2026-12-23', { end_to_end_id: 'ACC0123456789abcdef0123456789abcdef' }),
      paid(28291, '2026-12-23', { company_id: 'company-2' }),
    ]
    for (const one of others) expect(await told([salary('o1', 'Anna')], onRun([one]))).toEqual(ANNA_TOLD)
    // Money in, on the run as well.
    expect(await told([salary('o1', 'Anna')], { debits: [paid(-28291)], booked: { 'tx-1': ON_RUN } })).toEqual(ANNA_TOLD)
  })

  it('takes no payment for paid by a row that may be the debit of another of the same amount', async () => {
    const [anna, bertil] = [salary('o1', 'Anna'), salary('o2', 'Bertil')]
    const one = onRun([paid()])
    const two = onRun([paid(), debit('tx-2', 28291, '2026-12-23')])
    expect(await told([anna, bertil], one)).toEqual([['day_passed', ['Anna', 'Bertil']]])
    expect(await told([anna, bertil], two)).toEqual([])
    for (const overrides of [
      // The bank has paid this one, and its debit names it too poorly to be linked.
      { status: 'executed' },
      { status: 'executed', requested_execution_date: '2026-12-24' },
      { status: 'executed', requested_execution_date: '2026-12-20' },
      // This one is on its way today, and leaves the same account.
      { requested_execution_date: '2026-12-24' },
    ]) {
      expect(await told([anna, salary('o2', 'Bertil', overrides)], one)).toEqual(ANNA_TOLD)
      expect(await told([anna, salary('o2', 'Bertil', overrides)], two)).toEqual([])
    }
    // The bank never paid this one, or has not been asked to.
    for (const status of ['draft', 'approved', 'rejected', 'cancelled', 'failed']) expect(await told([anna, salary('o2', 'Bertil', { status })], one)).toEqual([])
    // The bank paid this one four days before, and a row between them may be of either.
    const before = salary('o2', 'Bertil', { status: 'executed', requested_execution_date: '2026-12-19' })
    expect(await told([anna, before], onRun([paid(28291, '2026-12-22')]))).toEqual(ANNA_TOLD)
    expect(await told([anna, before], one)).toEqual([])
    // The row is known to be the other's, or the one beside it is.
    for (const day of ['2026-12-23', '2026-12-10']) {
      expect(await told([anna, salary('o2', 'Bertil', { status: 'executed', matched_transaction_id: 'tx-1', requested_execution_date: day })], one)).toEqual(ANNA_TOLD)
    }
    expect(await told([anna, salary('o2', 'Bertil', { status: 'executed', matched_transaction_id: 'tx-2' })], two)).toEqual([])
    // One for another day has other rows, and so has one on another run or that is no salary.
    const elsewhere = [{ requested_execution_date: '2027-01-25' }, { status: 'executed', requested_execution_date: '2026-11-25' }, { salary_run_id: 'run-2', run: { salary_entry_id: 'entry-2' } }]
    for (const overrides of elsewhere) expect((await told([anna, salary('o2', 'Bertil', overrides)], one)).flatMap(([, payees]) => payees)).not.toContain('Anna')
    expect(await told([anna, tax('o2')], one)).toEqual([['day_passed', ['Skatteverket']]])
    // Acme's later day has a row to itself, the first two have one between them.
    const [first, second, later] = [tax('o1'), tax('o2'), tax('o3', { requested_execution_date: '2026-12-28', payee_name: 'later' })]
    const onTax = { debits: [paid(), debit('tx-2', 28291, '2026-12-28')], booked: { 'tx-1': { account: '1630' }, 'tx-2': { account: '1630' } } }
    expect(await told([first, second, later], onTax, new Date('2026-12-30T09:00:00Z'))).toEqual([['day_passed', ['Skatteverket', 'Skatteverket']]])
  })

  it('takes no salary for paid while somebody on the run is paid some other way: the row may be theirs', async () => {
    const pay = (id: string, overrides: Row = {}): Row => ({ id: `pay-${id}`, company_id: COMPANY, salary_run_id: 'run-1', employee_id: `emp-${id}`, net_salary: 28291, ...overrides })
    const anna = salary('o1', 'Anna')
    const rest = (...pays: Row[]) => ({ ...onRun([paid()]), pays })
    expect(await told([anna], rest(pay('o1')))).toEqual([])
    // Whatever the colleague's net salary is said to be: what they are paid may be another amount.
    for (const net_salary of [28291, 100]) expect(await told([anna], rest(pay('o1'), pay('o2', { net_salary })))).toEqual(ANNA_TOLD)
    for (const elsewhere of [{ net_salary: 0 }, { salary_run_id: 'run-0' }, { company_id: 'company-2' }]) expect(await told([anna], rest(pay('o1'), pay('o2', elsewhere)))).toEqual([])
    // The colleague's payment here ended unpaid, or it is on its way or paid.
    const bertil = (status: string) => salary('o2', 'Bertil', { status, amount: 100, requested_execution_date: '2027-01-05' })
    for (const status of ['approved', 'rejected', 'cancelled']) expect(await told([anna, bertil(status)], rest(pay('o1'), pay('o2')))).toEqual(ANNA_TOLD)
    for (const status of ['accepted', 'executed']) expect(await told([anna, bertil(status)], rest(pay('o1'), pay('o2')))).toEqual([])
    // One that carries the payment's id is nobody else's, and a tax payment has no run.
    expect(await told([anna], { debits: [paid(28291, '2026-12-23', { end_to_end_id: 'ACCo1' })], pays: [pay('o1'), pay('o2')] })).toEqual([])
    expect(await told([anna, tax('o3')], { debits: [paid()], booked: { 'tx-1': { account: '1630' } }, pays: [pay('o1'), pay('o2')] })).toEqual(ANNA_TOLD)
  })

  it('takes no payment for paid when the money may have come back, until a person has booked what came in', async () => {
    const cameIn = (overrides: Row = {}) => debit('tx-2', -28291, '2026-12-24', overrides)
    const orders = [salary('o1', 'Anna')]
    expect(await told(orders, onRun([paid(), cameIn()]))).toEqual(ANNA_TOLD)
    // Back with the payment's own id too.
    for (const end_to_end_id of [null, 'ACCo1']) {
      expect(await told(orders, { debits: [paid(28291, '2026-12-23', { end_to_end_id: 'ACCo1' }), cameIn({ date: '2026-12-23', end_to_end_id })] })).toEqual(ANNA_TOLD)
    }
    expect(await told(orders, onRun([paid(), cameIn()], { 'tx-2': { account: '1940' } }))).toEqual([])
    // Before it left, on another account, or set aside.
    for (const overrides of [{ date: '2026-12-22' }, { cash_account_id: 'acct-2' }, { is_ignored: true }, { is_business: false }]) {
      expect(await told(orders, onRun([paid(), cameIn(overrides)]))).toEqual([])
    }
    // Only one of its own amount is in doubt.
    const cecilia = salary('o3', 'Cecilia', { amount: 20000 })
    expect(await told([...orders, cecilia], onRun([paid(), debit('tx-3', 20000, '2026-12-23'), cameIn({ amount: 20000 })]))).toEqual([['day_passed', ['Cecilia']]])
    // Whose it was, nobody can say: another's whose debit stands there, or is known.
    const both = [paid(), debit('tx-3', 28291, '2026-12-23'), cameIn()]
    expect(await told([...orders, salary('o2', 'Bertil')], onRun(both))).toEqual([['day_passed', ['Anna', 'Bertil']]])
    expect(await told([...orders, salary('o2', 'Bertil', { status: 'executed', matched_transaction_id: 'tx-3' })], onRun(both))).toEqual(ANNA_TOLD)
  })

  it('tells the payments rather than takes them for paid when there are more than it looks into', async () => {
    const many = (count: number, of: (i: number) => Row) => Array.from({ length: count }, (_, i) => salary(`m${i}`, 'Bertil', of(i)))
    const each = many(100, (i) => ({ amount: 1000 + i }))
    const rows = onRun([salary('o1', 'Anna'), ...each].map(({ id, amount }) => debit(`tx-${id}`, amount as number, '2026-12-23')))
    expect(await told(each, rows)).toEqual([])
    expect((await told([salary('o1', 'Anna'), ...each], rows)).map(([, payees]) => payees.length)).toEqual([101])

    // Among more rows or payments of the amount than are read, one may speak against it.
    const before = (count: number) => Array.from({ length: count }, (_, i) => debit(`tx-before-${i}`, -28291, '2026-12-22'))
    expect(await told([salary('o1', 'Anna')], onRun([paid(), ...before(498)]))).toEqual([])
    expect(await told([salary('o1', 'Anna')], onRun([paid(), ...before(499)]))).toEqual(ANNA_TOLD)
    const executed = (count: number) => many(count, () => ({ status: 'executed', run: null }))
    expect(await told([salary('o1', 'Anna'), ...executed(498)], onRun([paid()]))).toEqual([])
    expect(await told([salary('o1', 'Anna'), ...executed(499)], onRun([paid()]))).toEqual(ANNA_TOLD)
  })

  it('reads the first payment days when the bank holds more payments than it reads', async () => {
    const later = Array.from({ length: 2000 }, (_, i) => salary(`a${i}`, 'Bertil', { requested_execution_date: '2027-01-10' }))
    expect(await told([...later, salary('o1', 'Anna')])).toEqual(ANNA_TOLD)
  })

  it('knows the account again after a reconnect', async () => {
    const rest = onRun([paid(28291, '2026-12-23', { cash_account_id: 'acct-2' })])
    const account = (id: string, iban: string) => ({ id, company_id: COMPANY, iban, currency: 'SEK' })
    const [first, again] = ['SE4550000000058398257466', 'SE0000000000000000000001']
    expect(await told([salary('o1', 'Anna')], { ...rest, accounts: [account('acct-1', first), account('acct-2', first)] })).toEqual([])
    expect(await told([salary('o1', 'Anna')], { ...rest, accounts: [account('acct-1', first), account('acct-2', again)] })).toEqual(ANNA_TOLD)
  })
})

describe('listUnheardPayments: how they are told', () => {
  it('gives a row to each thing that is known and to each currency, the earliest day first', async () => {
    const lost = invoice('o1', 'Acme', { status: 'submitted', outcome_unknown_at: '2026-12-24T08:00:00Z', requested_execution_date: '2027-01-02' })
    const silent = { requested_execution_date: '2027-01-05', provider_status_at: '2026-12-07T10:00:00Z' }
    const orders = [invoice('o2', 'Bygg AB', silent), lost, salary('o3', 'Anna'), invoice('o4', 'Zinc GmbH', { currency: 'EUR', amount: 90 })]
    expect((await listed(orders)).map((row) => [row.state, row.payee_names, row.amount, row.currency])).toEqual([
      ['day_passed', ['Anna'], 28291, 'SEK'],
      ['day_passed', ['Zinc GmbH'], 90, 'EUR'],
      ['answer_lost', ['Acme'], 28291, 'SEK'],
      ['no_answer', ['Bygg AB'], 28291, 'SEK'],
    ])
  })

  it('reads the payments alone when every one is on its way, and only the company\'s own', async () => {
    const planned = salary('o1', 'Anna', { requested_execution_date: '2027-01-05' })
    const db = books([planned, salary('o2', 'Bertil', { company_id: 'company-2' })])
    expect(await listUnheardPayments(db.supabase as unknown as SupabaseClient, COMPANY, NOW)).toEqual([])
    expect(db.tables()).toEqual(['payment_orders'])

    // One whose day has passed asks the bank rows, and whose they are only when there is one.
    const passed = async (debits: Row[]) => {
      const db = books([salary('o1', 'Anna')], { debits })
      await listUnheardPayments(db.supabase as unknown as SupabaseClient, COMPANY, NOW)
      return db.tables()
    }
    expect(await passed([debit('tx-1', 500, '2026-12-23')])).toEqual(['payment_orders', 'transactions'])
    expect(await passed([debit('tx-1', -28291, '2026-12-23')])).toEqual(['payment_orders', 'transactions'])
    expect(await passed([debit('tx-1', 28291, '2026-12-23')])).toEqual(['payment_orders', 'transactions', 'payment_orders', 'payment_orders', 'bank_row_anchors', 'salary_run_employees', 'payment_orders'])
  })

  it('reads the company\'s own books alone', async () => {
    const waiting = invoice('o2', 'Acme', { status: 'awaiting_second_signer', requested_execution_date: '2027-01-05' })
    const orders = [salary('o1', 'Anna'), invoice('o3', 'Bygg AB'), waiting]
    const db = books(orders, onRun([debit('tx-1', 28291, '2026-12-23')]))
    await listUnheardPayments(db.supabase as unknown as SupabaseClient, COMPANY, NOW)
    const tables = ['payment_orders', 'transactions', 'salary_run_employees', 'bank_row_anchors', 'journal_entries', 'payment_order_events']
    expect(new Set(db.tables())).toEqual(new Set(tables))
    for (const table of tables) {
      expect(db.findCalls(table, 'eq').filter(([column, id]) => column === 'company_id' && id === COMPANY)).toHaveLength(db.findCalls(table, 'select').length)
    }
  })

  it('throws a failed read, for the worklist to soft-fail', async () => {
    const failed = { data: null, error: { message: 'boom' } }
    const anna = { data: [salary('o1', 'Anna')] }
    const rest = {
      transactions: { data: [debit('tx-1', 28291, '2026-12-23')] },
      salary_run_employees: { data: [] },
      bank_row_anchors: { data: [{ transaction_id: 'tx-1', journal_entry_id: 'entry-1' }] },
      journal_entries: { data: [] },
    }
    const unread = [
      createTableMockSupabase({ payment_orders: failed }),
      createTableMockSupabase({
        ...rest,
        payment_orders: { data: [salary('o1', 'Anna', { status: 'awaiting_second_signer', requested_execution_date: '2027-01-05' })] },
        payment_order_events: failed,
      }),
      ...Object.keys(rest).map((table) => createTableMockSupabase({ payment_orders: anna, ...rest, [table]: failed })),
      // The payments of the amount, the one the row is linked to, and those of the run.
      ...[['is', 'matched_transaction_id'], ['in', 'matched_transaction_id'], ['in', 'salary_run_id']].map(([asked, column]) =>
        createTableMockSupabase({ ...rest, payment_orders: (chain) => (chain.some(({ method, args }) => method === asked && args[0] === column) ? failed : anna) }),
      ),
    ]
    for (const db of unread) await expect(listUnheardPayments(db.supabase as unknown as SupabaseClient, COMPANY, NOW)).rejects.toMatchObject({ message: 'boom' })
  })
})
