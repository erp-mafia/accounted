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
 * left for a person to pick. A row it links is tagged with the invoice, so
 * the duplicate-payment guard does not read it as a booked payment without
 * an invoice when the same customer's next invoice of that amount is paid.
 * After an overridden duplicate guard nothing is linked: the caller said the
 * row that looks like the payment is another one.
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
import { findDuplicatePaymentCandidatesForInvoice } from '@/lib/invoices/duplicate-payment-candidates'
import { settleInvoicePayment, type InvoiceWithCustomerName } from '@/lib/invoices/settle-invoice-payment'
import {
  bookSupplierSettlement,
  planSupplierSettlement,
  type SettleableSupplierInvoice,
} from '@/lib/invoices/settle-supplier-payment'
import type { OperationContext } from '@/lib/operations/types'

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

/** A sent customer invoice of 1 250 kr, booked on 1510 when it was issued. */
async function customerInvoice(b: Books): Promise<InvoiceWithCustomerName> {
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
     VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
    [customerId, b.userId, b.companyId],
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
  it('links the row of the same amount on the payment date to the payment verifikat', async () => {
    const b = await company()
    const invoice = await customerInvoice(b)
    const row = await openRow(b, TOTAL)

    const outcome = await markPaid(b, invoice)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok || !outcome.journalEntryId) throw new Error('no payment verifikat')
    expect(await rowState(row)).toEqual({
      journal_entry_id: outcome.journalEntryId,
      reconciliation_method: 'auto_exact',
      potential_journal_entry_id: null,
      invoice_id: invoice.id,
      supplier_invoice_id: null,
    })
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
    expect(await rowState(row)).toMatchObject({ journal_entry_id: outcome.journalEntryId, invoice_id: invoice.id })
  })

  it('the linked row is no duplicate warning when the same customer\'s next invoice of that amount is paid', async () => {
    const b = await company()
    const march = await customerInvoice(b)
    const row = await openRow(b, TOTAL, PAID_ON, 'Kund AB')
    const guard = () =>
      findDuplicatePaymentCandidatesForInvoice(b.client, {
        companyId: b.companyId,
        invoice: {
          invoice_number: 'F-next',
          customer_name: 'Kund AB',
          currency: 'SEK',
          total: TOTAL,
          total_sek: null,
          exchange_rate: null,
        },
        paymentAmount: TOTAL,
        paymentDate: '2026-04-20',
      })

    const outcome = await markPaid(b, march)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    // The row is booked, and it is March's: tagged with that invoice.
    expect(await rowState(row)).toMatchObject({ invoice_id: march.id })
    expect(await guard()).toEqual([])
  })

  it('links nothing after an overridden duplicate guard: the caller said the row is another payment', async () => {
    const b = await company()
    const invoice = await customerInvoice(b)
    const row = await openRow(b, TOTAL)

    const outcome = await markPaid(b, invoice, { overridesDuplicateGuard: true })

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    expect(await rowState(row)).toEqual(OPEN)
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

describe('a supplier invoice marked paid meets its open bank row', () => {
  it('links the outgoing row of the same amount on the payment date to the payment verifikat', async () => {
    const b = await company()
    const invoice = await supplierInvoice(b)
    const row = await openRow(b, -TOTAL)

    const outcome = await markSupplierPaid(b, invoice)

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    if (!outcome.ok) throw new Error('supplier payment refused')
    expect(await rowState(row)).toEqual({
      journal_entry_id: outcome.journalEntryId,
      reconciliation_method: 'auto_exact',
      potential_journal_entry_id: null,
      invoice_id: null,
      supplier_invoice_id: invoice.id,
    })
  })

  it('links nothing after an overridden duplicate guard', async () => {
    const b = await company()
    const invoice = await supplierInvoice(b)
    const row = await openRow(b, -TOTAL)

    const outcome = await markSupplierPaid(b, invoice, { force: true })

    expect(outcome).toMatchObject({ ok: true, newStatus: 'paid' })
    expect(await rowState(row)).toEqual(OPEN)
  })
})
