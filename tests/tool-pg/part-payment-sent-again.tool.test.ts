/**
 * A part payment whose answer never reached the person, sent again.
 *
 * The first one is in the books in full: its verifikat, its payment row and
 * what the invoice has left. Only the answer is gone, so the same request
 * comes once more. An invoice that is paid refuses it by itself; one that is
 * paid in part did not, and the money left the bank account twice in the
 * books. Posted verifikat are never changed (BFL 5 kap 5 §), so the second
 * one has to be stopped before it is posted.
 *
 * Two part payments of the same amount on the same day can both be real: the
 * door names the first, and books another beside that one.
 *
 * Over a real PostgREST and Postgres, through the application's own doors.
 * Losing the answer takes nothing here: the test asks again as if it had
 * never seen it.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})

import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { carriedSekOf, paidOfClearedSek } from '@/lib/bookkeeping/ledger-carried-sek'
import { refundCreditNote, type RefundCreditNoteParams, type RefundCreditNoteRow } from '@/lib/invoices/refund-credit-note'
import { settleInvoicePayment, type SettleInvoicePaymentParams } from '@/lib/invoices/settle-invoice-payment'
import {
  bookSupplierSettlement,
  planSupplierSettlement,
  type SettleableSupplierInvoice,
  type SupplierSettlementInput,
} from '@/lib/invoices/settle-supplier-payment'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { contextOf } from './lost-answer'

const DAY = '2026-03-10'
const NEXT_DAY = '2026-03-11'
const supabase = createToolPgClient()

type Row = [account: string, debit: number, credit: number]
const toLine = ([account_number, debit_amount, credit_amount]: Row) => ({ account_number, debit_amount, credit_amount })

/** 400 kr of 1 250 on DAY, unless the test says otherwise. `beside`: the verifikat of the payment the person has seen. */
interface Sent {
  amount?: number
  date?: string
  beside?: string | null
}
type Answer = { ok: true; journalEntryId: string | null } | { ok: false; code: string; details?: unknown }

async function company() {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const post = (sourceType: string, sourceId: string, lines: Row[]) =>
    createJournalEntry(supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date: DAY,
      description: 'Underlag',
      source_type: sourceType as never,
      source_id: sourceId,
      lines: lines.map(toLine),
    })
  /** What the payments have moved on the bank account, whichever way. */
  const moved = async () => {
    const { rows } = await pool.query<{ moved: string }>(
      `SELECT abs(coalesce(sum(l.debit_amount - l.credit_amount), 0)) AS moved
         FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE e.company_id = $1 AND l.account_number = '1930' AND e.status IN ('posted', 'reversed')`,
      [companyId],
    )
    return Number(rows[0]!.moved)
  }
  /** The verifikat each overridden warning names, as the behandlingshistorik reads them. */
  const overridden = async () => {
    const { rows } = await pool.query<{ named: string }>(
      `SELECT c->>'journal_entry_id' AS named
         FROM public.audit_log a CROSS JOIN LATERAL jsonb_array_elements(a.new_state->'candidates') c
        WHERE a.company_id = $1 AND a.action = 'GUARD_BYPASSED'`,
      [companyId],
    )
    return rows.map((row) => row.named)
  }
  const reverse = (entryId: string) => reverseEntry(supabase, companyId, userId, entryId)
  return { pool, userId, companyId, post, moved, overridden, reverse }
}

async function supplierInvoice() {
  const c = await company()
  const [supplierId, id] = [randomUUID(), randomUUID()]
  await c.pool.query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, country) VALUES ($1, $2, $3, 'Leverantör AB', 'swedish_business', 'SE')`,
    [supplierId, c.userId, c.companyId],
  )
  await c.pool.query(
    `INSERT INTO public.supplier_invoices (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
       invoice_date, due_date, status, currency, subtotal, vat_amount, total, remaining_amount)
     VALUES ($1, $2, $3, $4, 1, 'LF-1', $5, '2099-12-31', 'registered', 'SEK', 1000, 250, 1250, 1250)`,
    [id, c.userId, c.companyId, supplierId, DAY],
  )
  const registration = await c.post('supplier_invoice_registered', id, [
    ['4010', 1000, 0],
    ['2641', 250, 0],
    ['2440', 0, 1250],
  ])
  await c.pool.query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $1 WHERE id = $2`, [registration.id, id])

  const pay = async ({ amount = 400, date = DAY, beside }: Sent = {}): Promise<Answer> => {
    const { data, error } = await supabase
      .from('supplier_invoices')
      .select('*, supplier:suppliers(*), items:supplier_invoice_items(*)')
      .eq('id', id)
      .single()
    if (error) throw error
    const input = { amount, paymentDate: date, paymentAccount: '1930', expectedJournalEntryId: beside ?? undefined }
    const ctx = contextOf(c, supabase)
    const planned = await planSupplierSettlement(ctx, data as SettleableSupplierInvoice, input as SupplierSettlementInput)
    return planned.ok ? bookSupplierSettlement(ctx, planned.plan, { user_id: c.userId }) : planned
  }
  return { ...c, pay }
}

/** An invoice (sign 1) or the kreditfaktura of one already paid (sign -1), booked against 1510. With a rate it is in euro. */
async function customerDocument(sign: 1 | -1, rate: number | null = null) {
  const c = await company()
  const [customerId, id, originalId] = [randomUUID(), randomUUID(), randomUUID()]
  await c.pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
    [customerId, c.userId, c.companyId],
  )
  const insert = (invoiceId: string, number: string, status: string, s: 1 | -1, paid: number, remaining: number, credits: string | null) =>
    c.pool.query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
          currency, exchange_rate, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, vat_rate, credited_invoice_id)
       VALUES ($1, $2, $3, $4, $5, $6, '2026-04-09', $7, 'invoice', $14, $15, $8, $9, $10, $11, $12, 'standard_25', 25, $13)`,
      [invoiceId, c.userId, c.companyId, customerId, number, DAY, status, 1000 * s, 250 * s, 1250 * s, paid, remaining, credits, rate ? 'EUR' : 'SEK', rate],
    )
  if (sign === -1) await insert(originalId, 'F-1', 'credited', 1, 1250, 0, null)
  await insert(id, sign === 1 ? 'F-2' : 'KR-2', 'sent', sign, 0, sign === 1 ? 1250 : 0, sign === 1 ? null : originalId)
  const kr = (amount: number) => amount * (rate ?? 1)
  const booked = await c.post(
    sign === 1 ? 'invoice_created' : 'credit_note',
    id,
    sign === 1
      ? [['1510', kr(1250), 0], ['3001', 0, kr(1000)], ['2611', 0, kr(250)]]
      : [['3001', 1000, 0], ['2611', 250, 0], ['1510', 0, 1250]],
  )
  await c.pool.query(`UPDATE public.invoices SET journal_entry_id = $1 WHERE id = $2`, [booked.id, id])
  const read = async () => {
    const { data, error } = await supabase
      .from('invoices')
      .select('*, customer:customers(*), items:invoice_items(*)')
      .eq('id', id)
      .single()
    if (error) throw error
    return data
  }
  return { ...c, read }
}

async function customerInvoice(rate?: number) {
  const c = await customerDocument(1, rate)
  const pay = async ({ amount = 400, date = DAY, beside, lines }: Sent & { lines?: Row[] } = {}): Promise<Answer> => {
    const params = {
      invoice: await c.read(),
      paymentAmountInInvoiceCurrency: amount,
      paymentDate: date,
      accountingMethod: 'accrual',
      entityType: 'aktiebolag',
      customLines: (lines ?? [['1930', amount, 0], ['1510', 0, amount]]).map(toLine),
      settlementAccountNumber: '1930',
      paymentSource: 'manual',
      ...(beside ? { beside: { journalEntryId: beside, actor: { user_id: c.userId } } } : {}),
    }
    return (await settleInvoicePayment(supabase, c.companyId, c.userId, params as unknown as SettleInvoicePaymentParams)) as Answer
  }
  return { ...c, pay }
}

async function creditNote() {
  const c = await customerDocument(-1)
  const pay = async ({ amount = 400, date = DAY, beside }: Sent = {}): Promise<Answer> => {
    const params = {
      creditNote: (await c.read()) as unknown as RefundCreditNoteRow,
      refundDate: date,
      settlementAccountNumber: '1930',
      customLines: [
        { account_number: '1510', debit_amount: amount, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: amount },
      ],
      ...(beside ? { beside: { journalEntryId: beside, actor: { user_id: c.userId } } } : {}),
    }
    return (await refundCreditNote(supabase, c.companyId, c.userId, params as RefundCreditNoteParams)) as Answer
  }
  return { ...c, pay }
}

const entryOf = (answer: Answer): string => {
  expect(answer).toMatchObject({ ok: true })
  return (answer as { journalEntryId: string }).journalEntryId
}

describe.each([
  ['a supplier invoice', supplierInvoice],
  ['a customer invoice', () => customerInvoice()],
  ['a kreditfaktura paid back in parts', creditNote],
])('a part payment of %s sent again', (_what, seed) => {
  it('is named, and not booked a second time', async () => {
    const invoice = await seed()
    const first = entryOf(await invoice.pay())
    expect(await invoice.moved()).toBe(400)

    const again = await invoice.pay()
    expect(await invoice.moved()).toBe(400)
    expect(again).toMatchObject({
      ok: false,
      code: 'PAYMENT_ALREADY_RECORDED',
      details: { journal_entry_id: first, payment_date: DAY, amount: 400 },
    })
  })

  it('is booked beside the first once a person has seen that one, and only once', async () => {
    const invoice = await seed()
    const first = entryOf(await invoice.pay())
    const second = entryOf(await invoice.pay({ beside: first }))
    expect(await invoice.moved()).toBe(800)
    expect(await invoice.overridden()).toEqual([first])

    // The answer to the second is lost as well: the request still names the first.
    const third = await invoice.pay({ beside: first })
    expect(await invoice.moved()).toBe(800)
    expect(third).toMatchObject({ ok: false, code: 'PAYMENT_ALREADY_RECORDED', details: { journal_entry_id: second } })
  })

  it('is not asked about for another amount, another day or a payment that was reversed', async () => {
    const invoice = await seed()
    const first = entryOf(await invoice.pay())
    entryOf(await invoice.pay({ amount: 300 }))
    entryOf(await invoice.pay({ date: NEXT_DAY }))
    await invoice.reverse(first)
    entryOf(await invoice.pay())
    expect(await invoice.moved()).toBe(1100)
    expect(await invoice.overridden()).toEqual([])
  })
})

// The rows are kronor, and what they pay in euro is read off what 1510 carries. The
// interest among them clears nothing there, so sent again they pay another amount.
it('a part payment in another currency is known again by its rows', async () => {
  const invoice = await customerInvoice(10)
  const lines: Row[] = [['1930', 4000, 0], ['1510', 0, 3950], ['8313', 0, 50]]
  /** What the rows pay, as the mark-paid doors read it. */
  const inEuro = async () => {
    const row = await invoice.read()
    const carried = await carriedSekOf(supabase, invoice.companyId, 'customer', row)
    return paidOfClearedSek({ sek: 4000, remaining: row.remaining_amount, carried, rate: 10 })
  }
  const first = entryOf(await invoice.pay({ amount: await inEuro(), lines }))
  const again = await inEuro()
  expect(again).toBe(397.66)

  expect(await invoice.pay({ amount: again, lines })).toMatchObject({
    ok: false,
    code: 'PAYMENT_ALREADY_RECORDED',
    details: { journal_entry_id: first, amount: 400, currency: 'EUR' },
  })
  expect(await invoice.moved()).toBe(4000)
})
