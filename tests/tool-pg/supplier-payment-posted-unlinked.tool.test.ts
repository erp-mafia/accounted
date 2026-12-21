/**
 * One payment of a supplier invoice, one verifikat, also when the answer to
 * its booking is lost or the process stops halfway.
 *
 * The engine posts in one database call. When its answer never arrives the
 * verifikat stands in the books while the invoice reads unpaid, and every door
 * that pays the invoice afterwards must find it: a second one would take the
 * money out of the bank account twice. Posted verifikat are never changed or
 * deleted (BFL 5 kap 5 §), so the door refuses and a person links or reverses.
 *
 * Over a real PostgREST and Postgres, through the application's own doors.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})

import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { bookSupplierBankMatch } from '@/lib/invoices/book-supplier-bank-match'
import {
  bookSupplierSettlement,
  planSupplierSettlement,
  type SettleableSupplierInvoice,
} from '@/lib/invoices/settle-supplier-payment'
import { linkSupplierInvoiceToVoucher } from '@/lib/invoices/supplier-voucher-matching'
import { createLogger } from '@/lib/logger'
import { previewSupplierPaymentBatch } from '@/lib/payments/batch-service'
import { settleOrderWithDebit } from '@/lib/payments/orders/auto-settle'
import { unpayableOrders } from '@/lib/payments/orders/release'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { matchTransactionBatch } from '@/lib/transactions/match-batch'
import type { SupplierInvoice } from '@/types'
import { insertCashAccount, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const DAY = '2026-03-10'
const supabase = createToolPgClient()
type Client = typeof supabase
const refused = { ok: false, code: 'VOUCHER_POSTED_NOT_LINKED' }

/** The database posts the first verifikat; its answer never arrives, and the connection stays down: nothing after it is sent, so no read-back finds it posted. */
function clientLosingFirstCommitAnswer(): Client {
  let lost = false
  return createToolPgClient({
    beforeRequest: async () => {
      if (lost) throw new TypeError('fetch failed')
    },
    afterResponse: async (method, url) => {
      if (lost || method !== 'POST' || !url.includes('/rpc/commit_journal_entry')) return
      lost = true
      throw new TypeError('fetch failed')
    },
  })
}

/** The process stops once `done` has been answered: nothing after it happens. */
function clientStoppingAfter(done: (method: string, url: string) => boolean): Client {
  let stopped = false
  return createToolPgClient({
    beforeRequest: async () => {
      if (stopped) throw new TypeError('fetch failed')
    },
    afterResponse: async (method, url) => {
      if (done(method, url)) stopped = true
    },
  })
}
const afterPaymentRow = () => clientStoppingAfter((method, url) => method === 'POST' && url.includes('/supplier_invoice_payments'))
const afterRowClaim = () => clientStoppingAfter((method, url) => method === 'PATCH' && url.includes('/transactions'))

/** The books answer nothing about verifikat. */
const unreadableBooks = () =>
  createToolPgClient({
    beforeRequest: async (method, url) => {
      if (method === 'GET' && url.includes('/journal_entries') && url.includes('source_id=in.')) throw new TypeError('fetch failed')
    },
  })

async function company(method: 'accrual' | 'cash') {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', $3, true)`,
    [userId, companyId, method],
  )
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true, iban: 'SE4550000000058398257466' })
  const supplierId = randomUUID()
  await pool.query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, country, bankgiro, city)
     VALUES ($1, $2, $3, 'Leverantör AB', 'swedish_business', 'SE', '5050-1055', 'Falun')`,
    [supplierId, userId, companyId],
  )
  const ctx = (client: Client = supabase) => ({ supabase: client, companyId, userId, log: createLogger('test') })

  async function invoice() {
    const id = randomUUID()
    await pool.query(
      `INSERT INTO public.supplier_invoices (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
         invoice_date, due_date, status, currency, subtotal, vat_amount, total, remaining_amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '2099-12-31', 'registered', 'SEK', 1000, 250, 1250, 1250)`,
      [id, userId, companyId, supplierId, Math.floor(Math.random() * 2_000_000_000) + 1, `LF-${id.slice(0, 6)}`, DAY],
    )
    await pool.query(
      `INSERT INTO public.supplier_invoice_items
         (supplier_invoice_id, description, quantity, unit, unit_price, line_total, account_number, vat_rate, vat_amount, sort_order)
       VALUES ($1, 'Varor', 1, 'st', 1000, 1000, '4010', 0.25, 250, 0)`,
      [id],
    )
    if (method === 'accrual') {
      const registration = await createJournalEntry(supabase, companyId, userId, {
        fiscal_period_id: fiscalPeriodId,
        entry_date: DAY,
        description: 'Leverantörsfaktura',
        source_type: 'supplier_invoice_registered',
        source_id: id,
        lines: [
          { account_number: '4010', debit_amount: 1000, credit_amount: 0 },
          { account_number: '2641', debit_amount: 250, credit_amount: 0 },
          { account_number: '2440', debit_amount: 0, credit_amount: 1250 },
        ],
      })
      await pool.query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $1 WHERE id = $2`, [registration.id, id])
    }
    return id
  }

  const read = async (id: string) => {
    const { data, error } = await supabase
      .from('supplier_invoices')
      .select('*, supplier:suppliers(*), items:supplier_invoice_items(*)')
      .eq('id', id)
      .single()
    if (error) throw error
    return data as SettleableSupplierInvoice
  }

  /** An unbooked bank row on 1930. */
  async function bankRow(amount: number) {
    const id = randomUUID()
    await pool.query(
      `INSERT INTO public.transactions (id, company_id, user_id, currency, amount, date, description, cash_account_id, category)
       VALUES ($1, $2, $3, 'SEK', $4, $5, 'Leverantör AB', $6, 'uncategorized')`,
      [id, companyId, userId, amount, DAY, cashAccountId],
    )
    return id
  }
  const readRow = async (id: string) => {
    const { data, error } = await supabase.from('transactions').select('*').eq('id', id).single()
    if (error) throw error
    return data
  }

  /** The plan is also the dry run of every mark as paid door. */
  const plan = async (id: string, client: Client = supabase, amount?: number) =>
    planSupplierSettlement(ctx(client), await read(id), { amount, paymentDate: DAY, paymentAccount: '1930', force: true })
  const markPaid = async (id: string, client: Client = supabase, amount?: number) => {
    const planned = await plan(id, supabase, amount)
    return planned.ok ? bookSupplierSettlement(ctx(client), planned.plan, { user_id: userId }) : planned
  }
  const matchRow = async (id: string, rowId: string, client: Client = supabase) =>
    bookSupplierBankMatch(client, {
      transaction: await readRow(rowId),
      invoice: (await read(id)) as SupplierInvoice,
      userId,
      companyId,
      log: createLogger('test'),
      match: { action: 'matched', method: 'manual_confirm', confidence: 1 },
      linkBasis: { basis: 'user_confirmed' },
    })
  const matchBatch = (ids: string[], rowId: string, dryRun: boolean) =>
    matchTransactionBatch(
      ctx(),
      rowId,
      { allocations: ids.map((id) => ({ kind: 'supplier_invoice', supplier_invoice_id: id, amount: 1250 })) } as never,
      { dryRun },
    )

  /** The signed bank payment order of the invoice, as the bank reported it executed. */
  async function executedOrder(invoiceId: string) {
    const { rows } = await pool.query<{ result: { ok: boolean; code?: string; orders: Array<{ id: string }> } }>(
      `SELECT public.create_payment_orders($1, $2::jsonb, $3) AS result`,
      [
        companyId,
        JSON.stringify([
          {
            supplier_invoice_id: invoiceId,
            amount: 1250,
            currency: 'SEK',
            requested_execution_date: DAY,
            cash_account_id: cashAccountId,
            debtor_snapshot: { iban: 'SE4550000000058398257466', bic: 'ESSESESS', currency: 'SEK' },
            payee_type: 'bankgiro',
            payee_bankgiro: '50501055',
            payee_name: 'Leverantör AB',
            payee_source: 'supplier',
            reference_type: 'message',
            reference: 'LF',
            idempotency_key: randomUUID(),
          },
        ]),
        userId,
      ],
    )
    const created = rows[0]!.result
    if (!created.ok) throw new Error(created.code)
    const id = created.orders[0]!.id
    const move = (set: string) => pool.query(`UPDATE public.payment_orders SET ${set} WHERE id = $1`, [id])
    await move(`status = 'approved'`)
    return {
      id,
      execute: async () => {
        await move(`status = 'submitted', provider = 'open_payments', provider_payment_id = 'pay-${id.slice(0, 8)}', submitted_at = now()`)
        await move(`status = 'accepted'`)
        await move(`status = 'executed', executed_at = now()`)
      },
      read: async () => {
        const { data, error } = await supabase.from('payment_orders').select('*').eq('id', id).single()
        if (error) throw error
        return data as PaymentOrderRow
      },
    }
  }

  /** What has left the bank account, as the ledger has it. */
  const bank = async () => {
    const { rows } = await pool.query<{ moved: string }>(
      `SELECT coalesce(sum(l.debit_amount - l.credit_amount), 0) AS moved
         FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE e.company_id = $1 AND l.account_number = '1930' AND e.status IN ('posted', 'reversed')`,
      [companyId],
    )
    return Number(rows[0]!.moved)
  }
  const paymentEntry = async (invoiceId: string) => {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM public.journal_entries
        WHERE source_id = $1 AND status = 'posted' AND source_type IN ('supplier_invoice_paid', 'supplier_invoice_cash_payment')
        ORDER BY voucher_number DESC`,
      [invoiceId],
    )
    return rows[0]!.id
  }
  const reverse = (entryId: string) => reverseEntry(supabase, companyId, userId, entryId)
  const link = (invoiceId: string, entryId: string) =>
    linkSupplierInvoiceToVoucher(supabase, userId, companyId, { supplierInvoiceId: invoiceId, journalEntryId: entryId })

  return { ctx, companyId, invoice, read, bankRow, readRow, plan, markPaid, matchRow, matchBatch, executedOrder, bank, paymentEntry, reverse, link }
}

describe('a supplier payment whose verifikat was posted and never linked', () => {
  it.each([
    ['the answer was lost', 'accrual', clientLosingFirstCommitAnswer],
    ['the answer was lost', 'cash', clientLosingFirstCommitAnswer],
    ['the process stopped after the payment row', 'accrual', afterPaymentRow],
    ['the process stopped after the payment row', 'cash', afterPaymentRow],
  ] as const)('is paid a second time by no door: %s (%s)', async (_how, method, failing) => {
    const c = await company(method)
    const [id, other] = [await c.invoice(), await c.invoice()]
    await c.markPaid(id, failing()).catch(() => null)
    expect(await c.bank()).toBe(-1250)
    expect(await c.read(id)).toMatchObject({ status: 'registered', paid_amount: 0 })

    const named = { ...refused, details: { journal_entry_id: await c.paymentEntry(id), invoice_id: id } }
    expect(await c.plan(id)).toMatchObject(named)
    expect(await c.markPaid(id)).toMatchObject(named)
    expect(await c.matchRow(id, await c.bankRow(-1250))).toMatchObject(named)
    if (method === 'accrual') {
      const row = await c.bankRow(-2500)
      expect(await c.matchBatch([other, id], row, true)).toMatchObject(named)
      expect(await c.matchBatch([other, id], row, false)).toMatchObject(named)
    }
    expect(await c.bank()).toBe(-1250)

    // The way out the answer names: a storno, then the payment is booked once.
    await c.reverse(await c.paymentEntry(id))
    expect(await c.read(id)).toMatchObject({ status: 'registered', paid_amount: 0, remaining_amount: 1250 })
    expect(await c.markPaid(id)).toMatchObject({ ok: true })
    expect(await c.bank()).toBe(-1250)
    expect(await c.read(id)).toMatchObject({ status: 'paid', paid_amount: 1250, remaining_amount: 0 })
  })

  it.each(['accrual', 'cash'] as const)('settles the invoice once it is linked (%s)', async (method) => {
    const c = await company(method)
    const id = await c.invoice()
    await c.markPaid(id, clientLosingFirstCommitAnswer())

    expect(await c.link(id, await c.paymentEntry(id))).toMatchObject({ ok: true })
    expect(await c.read(id)).toMatchObject({ status: 'paid', paid_amount: 1250, remaining_amount: 0 })
    expect(await c.bank()).toBe(-1250)
  })

  it.each([
    ['the answer was lost', clientLosingFirstCommitAnswer],
    ['the process stopped after the row was claimed', afterRowClaim],
  ])('is found when a bank row was being matched: %s', async (_how, failing) => {
    const c = await company('accrual')
    const id = await c.invoice()
    const row = await c.bankRow(-1250)
    await c.matchRow(id, row, failing()).catch(() => null)
    expect(await c.bank()).toBe(-1250)
    expect(await c.read(id)).toMatchObject({ status: 'registered', paid_amount: 0 })

    expect(await c.markPaid(id)).toMatchObject(refused)
    if (!(await c.readRow(row)).journal_entry_id) expect(await c.matchRow(id, row)).toMatchObject(refused)
    expect(await c.bank()).toBe(-1250)

    await c.reverse(await c.paymentEntry(id))
    const matched = await c.matchRow(id, row)
    expect(matched, JSON.stringify(matched)).toMatchObject({ ok: true })
    expect(await c.bank()).toBe(-1250)
    expect(await c.read(id)).toMatchObject({ status: 'paid', paid_amount: 1250 })
  })

  it('stops nothing when the books cannot be read: the payment is refused', async () => {
    const c = await company('accrual')
    const id = await c.invoice()
    const row = await c.bankRow(-1250)
    expect(await c.plan(id, unreadableBooks())).toMatchObject({ ok: false, code: 'SI_PAID_FAILED' })
    expect(await c.matchRow(id, row, unreadableBooks())).toMatchObject({ ok: false, code: 'BANK_ROW_READ_FAILED' })
    expect(await c.bank()).toBe(0)
  })
})

describe('part payments of a supplier invoice', () => {
  it('are booked one after the other', async () => {
    const c = await company('accrual')
    const id = await c.invoice()
    for (const amount of [500, 300, 450]) expect(await c.markPaid(id, supabase, amount)).toMatchObject({ ok: true })
    expect(await c.read(id)).toMatchObject({ status: 'paid', paid_amount: 1250, remaining_amount: 0 })
  })

  it.each([
    ['no payment row names it', clientLosingFirstCommitAnswer],
    ['its payment row was never counted', afterPaymentRow],
  ])('keep the one that stands when the next is reversed: %s', async (_how, failing) => {
    const c = await company('accrual')
    const id = await c.invoice()
    expect(await c.markPaid(id, supabase, 500)).toMatchObject({ ok: true })
    await c.markPaid(id, failing(), 300)
    expect(await c.markPaid(id, supabase, 300)).toMatchObject(refused)

    await c.reverse(await c.paymentEntry(id))
    expect(await c.read(id)).toMatchObject({ status: 'partially_paid', paid_amount: 500, remaining_amount: 750 })
    expect(await c.markPaid(id, supabase, 750)).toMatchObject({ ok: true })
    expect(await c.bank()).toBe(-1250)
  })
})

describe('bank payments of an invoice whose payment is already booked', () => {
  it('sends no new one, and takes the invoice again after the storno', async () => {
    const c = await company('accrual')
    const id = await c.invoice()
    const order = await c.executedOrder(id)
    expect(await unpayableOrders(supabase, [await order.read()])).toEqual(new Set())
    await c.markPaid(id, clientLosingFirstCommitAnswer())

    // An order not signed yet: the signing refuses it.
    expect(await unpayableOrders(supabase, [await order.read()])).toEqual(new Set([order.id]))
    await getPool().query(`UPDATE public.payment_orders SET status = 'cancelled' WHERE id = $1`, [order.id])
    expect((await previewSupplierPaymentBatch(supabase, c.companyId, { ids: [id] })).excluded).toEqual([
      { id, reason: 'payment_already_booked' },
    ])

    await c.reverse(await c.paymentEntry(id))
    expect((await previewSupplierPaymentBatch(supabase, c.companyId, { ids: [id] })).excluded).toEqual([])
  })

  it('leaves an executed order open for its debit, which settles it after the storno', async () => {
    const c = await company('accrual')
    const id = await c.invoice()
    const order = await c.executedOrder(id)
    await order.execute()
    const row = await c.bankRow(-1250)
    const settle = async (client: Client) =>
      settleOrderWithDebit(client, {
        order: await order.read(),
        transaction: { id: row },
        confidence: 0.95,
        basis: 'payee',
        log: createLogger('test'),
        writer: supabase,
      })
    expect(await settle(clientLosingFirstCommitAnswer())).toMatchObject({ ok: false, reason: 'booking_failed' })

    expect(await settle(supabase)).toMatchObject({ ok: false, reason: 'booking_failed', code: 'VOUCHER_POSTED_NOT_LINKED' })
    expect(await order.read()).toMatchObject({ status: 'executed', supplier_invoice_payment_id: null })
    expect(await c.bank()).toBe(-1250)

    await c.reverse(await c.paymentEntry(id))
    expect(await settle(supabase)).toMatchObject({ ok: true })
    expect(await order.read()).toMatchObject({ status: 'executed', matched_transaction_id: row })
    expect(await c.bank()).toBe(-1250)
  })

  it('settles the executed order when the verifikat is linked instead', async () => {
    const c = await company('accrual')
    const id = await c.invoice()
    const order = await c.executedOrder(id)
    await c.markPaid(id, clientLosingFirstCommitAnswer())
    await order.execute()

    expect(await c.link(id, await c.paymentEntry(id))).toMatchObject({ ok: true })
    expect((await order.read()).supplier_invoice_payment_id).not.toBeNull()
  })
})
