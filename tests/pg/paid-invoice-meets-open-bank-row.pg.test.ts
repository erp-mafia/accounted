/**
 * "Markera som betald" meets the bank row the feed brought in already, on
 * real Postgres, for a customer invoice (settleInvoicePayment) and a supplier
 * invoice (bookSupplierSettlement).
 *
 * The door names no bank row: a person says the invoice is paid, on a date,
 * to or from a bank account. The payment verifikat it posts books the money
 * the bank row shows. With no link between the two the row stayed under Att
 * bokföra with Bokför beside the verifikat that books it, which invites
 * booking the same money twice. The typed verifikat doors met their rows
 * already (tests/pg/verifikat-meets-open-bank-row.pg.test.ts); the payment
 * doors met nothing.
 *
 * The rule is the bank matcher's own (lib/reconciliation/voucher-bank-link.ts):
 * the same amount on the same date on the same account links the row, a date
 * a few days off leaves a suggestion on it, and two rows that fit equally are
 * left for a person to pick. An overridden duplicate guard changes none of
 * it: the override answers a warning about booking the money twice, and the
 * link books nothing.
 *
 * The row gets no invoice tag, so a storno or koppla bort leaves nothing
 * behind on it. The duplicate-payment guard instead reads a row whose
 * verifikat a payment row names, and whose text names that invoice's
 * counterparty, as that invoice's money
 * (lib/invoices/duplicate-payment-candidates.ts): it is no warning when the
 * same counterparty's next invoice of that amount is paid, however the row
 * came to hold the verifikat. A row booked straight from the bank side still
 * is, and so is a row that names another customer than the one whose payment
 * took it: the matcher links on amount and date alone.
 *
 * The judge is the bank row itself, read back from the database. The doors
 * run as the signed-in owner under RLS, as "Markera som betald" does. The
 * behandlingshistorik row every link leaves is the matcher's own and is
 * pinned with the typed verifikat doors.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { insertPostedJournalEntry, insertTransaction } from './fixtures'
import { books, type Books } from './bank-row-shapes'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import {
  findDuplicatePaymentCandidatesForInvoice,
  findDuplicatePaymentCandidatesForSupplierInvoice,
} from '@/lib/invoices/duplicate-payment-candidates'
import { settleInvoicePayment, type InvoiceWithCustomerName } from '@/lib/invoices/settle-invoice-payment'
import {
  bookSupplierSettlement,
  planSupplierSettlement,
  type SettleableSupplierInvoice,
} from '@/lib/invoices/settle-supplier-payment'
import type { OperationContext } from '@/lib/operations/types'
import { dismissSupplierInvoiceSuggestion } from '@/lib/invoices/dismiss-supplier-suggestion'
import { manualLink } from '@/lib/reconciliation/bank-reconciliation'
import { runUnattendedReconciliationSweep } from '@/lib/reconciliation/unattended-sweep'

const pool = () => getPool()
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never
const PAID_ON = '2026-03-20'
const TOTAL = 1250

async function company(): Promise<Books> {
  const b = await books()
  await pool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true)`,
    [b.userId, b.companyId],
  )
  return b
}

/** A row the bank feed brought in, still under Att bokföra. */
function openRow(b: Books, amount: number, date = PAID_ON, description = 'Bankgiroinsättning'): Promise<string> {
  return insertTransaction({ companyId: b.companyId, userId: b.userId, cashAccountId: b.cash, amount, date, description })
}

interface RowState {
  journal_entry_id: string | null
  reconciliation_method: string | null
  potential_journal_entry_id: string | null
  invoice_id: string | null
  supplier_invoice_id: string | null
}

async function rowState(tx: string): Promise<RowState> {
  const { rows } = await pool().query<RowState>(
    `SELECT journal_entry_id::text, reconciliation_method, potential_journal_entry_id::text,
            invoice_id::text, supplier_invoice_id::text
       FROM public.transactions WHERE id = $1`,
    [tx],
  )
  return rows[0]!
}

const OPEN: RowState = {
  journal_entry_id: null,
  reconciliation_method: null,
  potential_journal_entry_id: null,
  invoice_id: null,
  supplier_invoice_id: null,
}

/** Linked by the matcher on the exact amount and date, with no invoice tag. */
const linkedTo = (journalEntryId: string): RowState => ({
  ...OPEN,
  journal_entry_id: journalEntryId,
  reconciliation_method: 'auto_exact',
})

/**
 * A row booked straight from the bank side on a verifikat that is no invoice
 * payment: what the guard's already_booked reason exists for.
 */
async function rowBookedFromBankSide(b: Books, amount: number, date: string, description: string): Promise<string> {
  const entry = await insertPostedJournalEntry({
    userId: b.userId,
    companyId: b.companyId,
    fiscalPeriodId: b.period,
    entryDate: date,
    description: 'Bokförd från banken',
    lines:
      amount > 0
        ? [
            { accountNumber: '1930', debitAmount: amount, creditAmount: 0 },
            { accountNumber: '3001', debitAmount: 0, creditAmount: amount },
          ]
        : [
            { accountNumber: '6110', debitAmount: -amount, creditAmount: 0 },
            { accountNumber: '1930', debitAmount: 0, creditAmount: -amount },
          ],
  })
  const row = await insertTransaction({
    companyId: b.companyId,
    userId: b.userId,
    cashAccountId: b.cash,
    amount,
    date,
    description,
    journalEntryId: entry,
  })
  await pool().query(`UPDATE public.transactions SET is_business = true WHERE id = $1`, [row])
  return row
}

/**
 * A payment that came in with the previous system's books (SIE): the row is
 * booked on a verifikat that clears the reskontra account, and no payment row
 * here names it. With another source type, the same verifikat booked here.
 */
async function rowPaidAgainstReskontra(
  b: Books,
  amount: number,
  date: string,
  description: string,
  sourceType = 'import',
): Promise<string> {
  const size = Math.abs(amount)
  const bank = { accountNumber: '1930', debitAmount: amount > 0 ? size : 0, creditAmount: amount > 0 ? 0 : size }
  const ledger = { accountNumber: amount > 0 ? '1510' : '2440', debitAmount: bank.creditAmount, creditAmount: bank.debitAmount }
  const entry = await insertPostedJournalEntry({
    userId: b.userId,
    companyId: b.companyId,
    fiscalPeriodId: b.period,
    entryDate: date,
    description: 'Betalning',
    sourceType,
    lines: [bank, ledger],
  })
  const row = await insertTransaction({
    companyId: b.companyId,
    userId: b.userId,
    cashAccountId: b.cash,
    amount,
    date,
    description,
    journalEntryId: entry,
  })
  await pool().query(`UPDATE public.transactions SET is_business = true WHERE id = $1`, [row])
  return row
}

/** The guard as the mark-paid doors ask it for a customer's next invoice of that amount. */
function nextCustomerInvoiceGuard(b: Books, customerName = 'Kund AB') {
  return findDuplicatePaymentCandidatesForInvoice(b.client, {
    companyId: b.companyId,
    invoice: { invoice_number: 'F-next', invoice_date: '2026-04-01', customer_name: customerName, currency: 'SEK', total: TOTAL, total_sek: null, exchange_rate: null },
    paymentAmount: TOTAL,
    paymentDate: '2026-04-20',
  })
}

function nextSupplierInvoiceGuard(b: Books) {
  return findDuplicatePaymentCandidatesForSupplierInvoice(b.client, {
    companyId: b.companyId,
    invoice: {
      supplier_invoice_number: 'LF-next',
      invoice_date: '2026-04-01',
      supplier_name: 'Leverantör AB',
      currency: 'SEK',
      total: TOTAL,
      total_sek: null,
      exchange_rate: null,
    },
    paymentAmount: TOTAL,
    paymentDate: '2026-04-20',
  })
}

/** A sent customer invoice of 1 250 kr, booked on 1510 when it was issued. */
async function customerInvoice(b: Books, customerName = 'Kund AB'): Promise<InvoiceWithCustomerName> {
  const issueId = await insertPostedJournalEntry({
    userId: b.userId,
    companyId: b.companyId,
    fiscalPeriodId: b.period,
    entryDate: '2026-03-01',
    description: 'Kundfaktura',
    sourceType: 'invoice_created',
    lines: [
      { accountNumber: '1510', debitAmount: TOTAL, creditAmount: 0 },
      { accountNumber: '3001', debitAmount: 0, creditAmount: 1000 },
      { accountNumber: '2611', debitAmount: 0, creditAmount: 250 },
    ],
  })
  const customerId = randomUUID()
  await pool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, $4, 'swedish_business')`,
    [customerId, b.userId, b.companyId, customerName],
  )
  const invoiceId = randomUUID()
  await pool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, currency,
        subtotal, vat_amount, total, vat_treatment, vat_rate, status, paid_amount, remaining_amount, journal_entry_id)
     VALUES ($1, $2, $3, $4, $5, '2026-03-01', '2026-03-31', 'SEK',
             1000, 250, $6, 'standard_25', 25, 'sent', 0, $6, $7)`,
    [invoiceId, b.userId, b.companyId, customerId, `F-${invoiceId.slice(0, 8)}`, TOTAL, issueId],
  )
  const { data, error } = await b.client.from('invoices').select('*, customer:customers(name)').eq('id', invoiceId).single()
  if (error || !data) throw new Error(`invoice not read back: ${error?.message}`)
  return data as unknown as InvoiceWithCustomerName
}

type OwnRows = Array<{ account_number: string; debit_amount: number; credit_amount: number }>

function markPaid(
  b: Books,
  invoice: InvoiceWithCustomerName,
  opts: { customLines?: OwnRows; paymentDate?: string; overridesDuplicateGuard?: boolean } = {},
) {
  return runWithActor({ type: 'user' }, () =>
    settleInvoicePayment(b.client, b.companyId, b.userId, {
      invoice,
      paymentAmountInInvoiceCurrency: TOTAL,
      paymentDate: opts.paymentDate ?? PAID_ON,
      accountingMethod: 'accrual',
      entityType: 'aktiebolag',
      settlementAccountNumber: '1930',
      paymentSource: 'manual',
      ...(opts.customLines ? { customLines: opts.customLines } : {}),
      ...(opts.overridesDuplicateGuard ? { duplicateGuardBypass: { user_id: b.userId, actor_type: 'user' as const } } : {}),
    }),
  )
}

/** A registered supplier invoice of 1 250 kr, booked on 2440 when it arrived. */
async function supplierInvoice(b: Books): Promise<SettleableSupplierInvoice> {
  const registrationId = await insertPostedJournalEntry({
    userId: b.userId,
    companyId: b.companyId,
    fiscalPeriodId: b.period,
    entryDate: '2026-03-01',
    description: 'Leverantörsfaktura',
    sourceType: 'supplier_invoice_registered',
    lines: [
      { accountNumber: '4010', debitAmount: 1000, creditAmount: 0 },
      { accountNumber: '2641', debitAmount: 250, creditAmount: 0 },
      { accountNumber: '2440', debitAmount: 0, creditAmount: TOTAL },
    ],
  })
  const supplierId = randomUUID()
  await pool().query(
    `INSERT INTO public.suppliers
       (id, user_id, company_id, name, supplier_type, country, default_payment_terms, default_currency)
     VALUES ($1, $2, $3, 'Leverantör AB', 'swedish_business', 'SE', 30, 'SEK')`,
    [supplierId, b.userId, b.companyId],
  )
  const invoiceId = randomUUID()
  await pool().query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
        invoice_date, due_date, received_date, status, currency,
        subtotal, vat_amount, total, paid_amount, remaining_amount,
        vat_treatment, reverse_charge, is_credit_note, registration_journal_entry_id)
     VALUES ($1, $2, $3, $4, 1, $5, '2026-03-01', '2026-03-31', '2026-03-01', 'registered', 'SEK',
             1000, 250, $6, 0, $6, 'standard_25', false, false, $7)`,
    [invoiceId, b.userId, b.companyId, supplierId, `LF-${invoiceId.slice(0, 8)}`, TOTAL, registrationId],
  )
  const { data, error } = await b.client
    .from('supplier_invoices')
    .select('*, supplier:suppliers(name, supplier_type), items:supplier_invoice_items(*)')
    .eq('id', invoiceId)
    .single()
  if (error || !data) throw new Error(`supplier invoice not read back: ${error?.message}`)
  return data as unknown as SettleableSupplierInvoice
}

async function markSupplierPaid(b: Books, invoice: SettleableSupplierInvoice, opts: { force?: boolean } = {}) {
  const ctx = { supabase: b.client, companyId: b.companyId, userId: b.userId, log } as OperationContext
  return runWithActor({ type: 'user' }, async () => {
    const planned = await planSupplierSettlement(ctx, invoice, {
      paymentDate: PAID_ON,
      paymentAccount: '1930',
      ...(opts.force ? { force: true } : {}),
    })
    if (!planned.ok) return planned
    return bookSupplierSettlement(ctx, planned.plan, { user_id: b.userId, actor_type: 'user' })
  })
}

describe('a customer invoice marked paid meets its open bank row', () => {
  it('links the row of the same amount on the payment date to the payment verifikat, with no invoice tag', async () => {
    const b = await company()
    const invoice = await customerInvoice(b)
    const row = await openRow(b, TOTAL)

    const outcome = await markPaid(b, invoice)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok || !outcome.journalEntryId) throw new Error('no payment verifikat')
    expect(await rowState(row)).toEqual(linkedTo(outcome.journalEntryId))
  })

  it('links it for the person\'s own rows too', async () => {
    const b = await company()
    const invoice = await customerInvoice(b)
    const row = await openRow(b, TOTAL)

    const outcome = await markPaid(b, invoice, {
      customLines: [
        { account_number: '1930', debit_amount: TOTAL, credit_amount: 0 },
        { account_number: '1510', debit_amount: 0, credit_amount: TOTAL },
      ],
    })

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok || !outcome.journalEntryId) throw new Error('no payment verifikat')
    expect(await rowState(row)).toEqual(linkedTo(outcome.journalEntryId))
  })

  it('links it after an overridden duplicate guard too', async () => {
    const b = await company()
    const invoice = await customerInvoice(b)
    const row = await openRow(b, TOTAL)

    const outcome = await markPaid(b, invoice, { overridesDuplicateGuard: true })

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok || !outcome.journalEntryId) throw new Error('no payment verifikat')
    expect(await rowState(row)).toEqual(linkedTo(outcome.journalEntryId))
  })

  it('leaves a suggestion, not a link, on a row a few days off the payment date', async () => {
    const b = await company()
    const invoice = await customerInvoice(b)
    const row = await openRow(b, TOTAL, '2026-03-22')

    const outcome = await markPaid(b, invoice)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok || !outcome.journalEntryId) throw new Error('no payment verifikat')
    expect(await rowState(row)).toEqual({ ...OPEN, potential_journal_entry_id: outcome.journalEntryId })
  })

  it('leaves two rows that fit equally for a person to pick, and the payment stands', async () => {
    const b = await company()
    const invoice = await customerInvoice(b)
    const first = await openRow(b, TOTAL)
    const second = await openRow(b, TOTAL)

    const outcome = await markPaid(b, invoice)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    for (const row of [first, second]) {
      expect(await rowState(row)).toEqual(OPEN)
    }
  })

  it('takes no row of another amount', async () => {
    const b = await company()
    const invoice = await customerInvoice(b)
    const row = await openRow(b, TOTAL + 100)

    const outcome = await markPaid(b, invoice)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    expect(await rowState(row)).toEqual(OPEN)
  })
})

describe('the linked row and the same customer\'s next invoice of that amount', () => {
  it('is no duplicate warning: the row is the paid invoice\'s money', async () => {
    const b = await company()
    const march = await customerInvoice(b)
    const row = await openRow(b, TOTAL, PAID_ON, 'Kund AB')

    const outcome = await markPaid(b, march)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok || !outcome.journalEntryId) throw new Error('no payment verifikat')
    expect(await rowState(row)).toEqual(linkedTo(outcome.journalEntryId))
    expect(await nextCustomerInvoiceGuard(b)).toEqual([])
  })

  it('is none either when a person linked the row to the payment verifikat afterwards', async () => {
    const b = await company()
    const march = await customerInvoice(b)
    // Two days off: the matcher only suggests, and a person confirms.
    const row = await openRow(b, TOTAL, '2026-03-22', 'Kund AB')
    const outcome = await markPaid(b, march)
    if (!outcome.ok || !outcome.journalEntryId) throw new Error('no payment verifikat')
    const paymentVerifikat = outcome.journalEntryId

    const linked = await runWithActor({ type: 'user' }, () =>
      manualLink(b.client, b.companyId, row, paymentVerifikat, b.userId, '1930', { linkBasis: { basis: 'user_confirmed' } }),
    )

    expect(linked).toMatchObject({ success: true })
    expect(await rowState(row)).toMatchObject({ journal_entry_id: paymentVerifikat, invoice_id: null })
    expect(await nextCustomerInvoiceGuard(b)).toEqual([])
  })

  it('a row booked straight from the bank side is still the warning it was', async () => {
    const b = await company()
    const march = await customerInvoice(b)
    const row = await openRow(b, TOTAL, PAID_ON, 'Kund AB')
    const outcome = await markPaid(b, march)
    if (!outcome.ok || !outcome.journalEntryId) throw new Error('no payment verifikat')
    expect(await rowState(row)).toEqual(linkedTo(outcome.journalEntryId))
    const booked = await rowBookedFromBankSide(b, TOTAL, '2026-04-18', 'Kund AB')

    const candidates = await nextCustomerInvoiceGuard(b)

    expect(candidates.map((c) => [c.id, c.match_reason])).toEqual([[booked, 'already_booked']])
  })

  // The matcher links on amount and date alone. Another customer's payment,
  // the only open row of that amount that day, is taken by this invoice's
  // verifikat; when that customer's own invoice is then marked paid, the row
  // that names them is the warning: paying would book the bank account twice
  // for one row.
  it('a row that names another customer than the one whose payment took it is still the warning', async () => {
    const b = await company()
    const kundInvoice = await customerInvoice(b)
    const betaRow = await openRow(b, TOTAL, PAID_ON, 'Beta Måleri AB')

    const outcome = await markPaid(b, kundInvoice)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok || !outcome.journalEntryId) throw new Error('no payment verifikat')
    expect(await rowState(betaRow)).toEqual(linkedTo(outcome.journalEntryId))
    const candidates = await nextCustomerInvoiceGuard(b, 'Beta Måleri AB')
    expect(candidates.map((c) => [c.id, c.match_reason, c.journal_entry_id])).toEqual([
      [betaRow, 'already_booked', outcome.journalEntryId],
    ])
  })

  // Two housing associations share the first word the probe looks for. The
  // row names the one now paying more fully than the one whose payment took it.
  it('and so is one whose first word the two customers share', async () => {
    const b = await company()
    const solenInvoice = await customerInvoice(b, 'Brf Solen')
    const manenRow = await openRow(b, TOTAL, PAID_ON, 'BRF MÅNEN')

    const outcome = await markPaid(b, solenInvoice)

    if (!outcome.ok || !outcome.journalEntryId) throw new Error('no payment verifikat')
    expect(await rowState(manenRow)).toEqual(linkedTo(outcome.journalEntryId))
    expect((await nextCustomerInvoiceGuard(b, 'Brf Månen')).map((c) => [c.id, c.match_reason])).toEqual([
      [manenRow, 'already_booked'],
    ])
  })
})

describe('a supplier invoice marked paid meets its open bank row', () => {
  it('links the outgoing row of the same amount on the payment date to the payment verifikat, with no invoice tag', async () => {
    const b = await company()
    const invoice = await supplierInvoice(b)
    const row = await openRow(b, -TOTAL)

    const outcome = await markSupplierPaid(b, invoice)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok) throw new Error('supplier payment refused')
    expect(await rowState(row)).toEqual(linkedTo(outcome.journalEntryId))
  })

  it('never takes a row the person has dismissed the invoice for, nor does a later sweep, and a person still can', async () => {
    const b = await company()
    const invoice = await supplierInvoice(b)
    const row = await openRow(b, -TOTAL)
    await pool().query(`UPDATE public.transactions SET potential_supplier_invoice_id = $1 WHERE id = $2`, [invoice.id, row])
    const dismissed = await runWithActor({ type: 'user' }, () =>
      dismissSupplierInvoiceSuggestion(b.client, b.companyId, b.userId, row, invoice.id),
    )
    expect(dismissed).toEqual({ ok: true, cleared: true })

    const outcome = await markSupplierPaid(b, invoice)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok) throw new Error('supplier payment refused')
    expect(await rowState(row)).toEqual(OPEN)

    const sweep = await runWithActor({ type: 'user' }, () => runUnattendedReconciliationSweep(b.client, b.companyId, b.userId))
    expect(sweep).toMatchObject({ applied: 0, suggested: 0, errors: 0 })
    expect(await rowState(row)).toEqual(OPEN)

    const linked = await runWithActor({ type: 'user' }, () =>
      manualLink(b.client, b.companyId, row, outcome.journalEntryId, b.userId, '1930', { linkBasis: { basis: 'user_confirmed' } }),
    )
    expect(linked).toMatchObject({ success: true })
    expect((await rowState(row)).journal_entry_id).toBe(outcome.journalEntryId)
  })

  it('links it after an overridden duplicate guard too', async () => {
    const b = await company()
    const invoice = await supplierInvoice(b)
    const row = await openRow(b, -TOTAL)

    const outcome = await markSupplierPaid(b, invoice, { force: true })

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok) throw new Error('supplier payment refused')
    expect(await rowState(row)).toEqual(linkedTo(outcome.journalEntryId))
  })

  it('the linked row is no duplicate warning for the same supplier\'s next invoice, and a row booked from the bank side still is', async () => {
    const b = await company()
    const march = await supplierInvoice(b)
    const row = await openRow(b, -TOTAL, PAID_ON, 'Leverantör AB')

    const outcome = await markSupplierPaid(b, march)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok) throw new Error('supplier payment refused')
    expect(await rowState(row)).toEqual(linkedTo(outcome.journalEntryId))
    expect(await nextSupplierInvoiceGuard(b)).toEqual([])

    const booked = await rowBookedFromBankSide(b, -TOTAL, '2026-04-18', 'Leverantör AB')
    expect((await nextSupplierInvoiceGuard(b)).map((c) => [c.id, c.match_reason])).toEqual([[booked, 'already_booked']])
  })
})

/**
 * A monthly invoice of the same amount, in a company whose earlier months came
 * in by SIE. March's invoice is registered here; the next one is dated
 * 2026-04-01 and paid 2026-04-20.
 */
describe('an earlier month\'s payment from imported books and this month\'s invoice', () => {
  it('a supplier payment from before March\'s invoice is no duplicate warning; one from after it is', async () => {
    const b = await company()
    await supplierInvoice(b)
    await rowPaidAgainstReskontra(b, -TOTAL, '2026-02-27', 'Leverantör AB')
    expect(await nextSupplierInvoiceGuard(b)).toEqual([])

    const later = await rowPaidAgainstReskontra(b, -TOTAL, '2026-03-28', 'Leverantör AB')
    expect((await nextSupplierInvoiceGuard(b)).map((c) => [c.id, c.match_reason])).toEqual([[later, 'already_booked']])
  })

  it('a customer payment from before March\'s invoice is none either', async () => {
    const b = await company()
    await customerInvoice(b)
    await rowPaidAgainstReskontra(b, TOTAL, '2026-02-27', 'Kund AB')
    expect(await nextCustomerInvoiceGuard(b)).toEqual([])
  })

  it('an invoice between that has an early payment of its own does not speak for another payment', async () => {
    const b = await company()
    const march = await supplierInvoice(b)
    await pool().query(
      `INSERT INTO public.supplier_invoice_payments (user_id, company_id, supplier_invoice_id, payment_date, amount, currency)
       VALUES ($1, $2, $3, '2026-02-27', $4, 'SEK')`,
      [b.userId, b.companyId, march.id, TOTAL],
    )
    const paid = await rowPaidAgainstReskontra(b, -TOTAL, '2026-02-27', 'Leverantör AB')
    expect((await nextSupplierInvoiceGuard(b)).map((c) => [c.id, c.match_reason])).toEqual([[paid, 'already_booked']])
  })

  it('with no invoice between, the payment still is one: it may be a prepayment of this one', async () => {
    const b = await company()
    const paid = await rowPaidAgainstReskontra(b, -TOTAL, '2026-02-27', 'Leverantör AB')
    expect((await nextSupplierInvoiceGuard(b)).map((c) => [c.id, c.match_reason])).toEqual([[paid, 'already_booked']])
  })

  it('a credited invoice between asks for no money, so the payment still is one', async () => {
    const b = await company()
    const march = await supplierInvoice(b)
    await pool().query(`UPDATE public.supplier_invoices SET status = 'credited' WHERE id = $1`, [march.id])
    const paid = await rowPaidAgainstReskontra(b, -TOTAL, '2026-02-27', 'Leverantör AB')
    expect((await nextSupplierInvoiceGuard(b)).map((c) => [c.id, c.match_reason])).toEqual([[paid, 'already_booked']])
  })

  it('a payment booked here against 2440 still is one: the bank would be booked twice', async () => {
    const b = await company()
    await supplierInvoice(b)
    const prepaid = await rowPaidAgainstReskontra(b, -TOTAL, '2026-02-27', 'Leverantör AB', 'manual')
    expect((await nextSupplierInvoiceGuard(b)).map((c) => [c.id, c.match_reason])).toEqual([[prepaid, 'already_booked']])
  })

  it('money booked straight to a cost still is: it may be this purchase', async () => {
    const b = await company()
    await supplierInvoice(b)
    const booked = await rowBookedFromBankSide(b, -TOTAL, '2026-02-27', 'Leverantör AB')
    expect((await nextSupplierInvoiceGuard(b)).map((c) => [c.id, c.match_reason])).toEqual([[booked, 'already_booked']])
  })
})
