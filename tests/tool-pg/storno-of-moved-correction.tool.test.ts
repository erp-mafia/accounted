/**
 * The storno of a correction, when the verifikat it corrects lies behind the
 * lock date.
 *
 * A correction in an open month takes over what the first verifikat booked:
 * the bank row, the payment row and the invoice's pointer. One moved out of a
 * locked month writes nothing there, so they stay on the first verifikat. The
 * storno of the correction looked for them on the correction, found none, and
 * left the invoice paid and the bank row booked with nothing in the ledger
 * behind either. No other door could undo it: the first verifikat is already
 * reversed.
 *
 * Both months are played here, over a real PostgREST and Postgres, and must
 * end the same.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})

import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { IssuedInvoiceStornoError } from '@/lib/bookkeeping/errors'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { linkTransactionToJournalEntry } from '@/lib/transactions/link-journal-entry'
import { insertCashAccount, insertTransaction, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const DAY = '2026-03-10'
const LOCKED_THROUGH = '2026-03-31'
const supabase = createToolPgClient()
type Row = [account: string, debit: number, credit: number]
const lines = (rows: Row[], project?: string) =>
  rows.map(([account_number, debit_amount, credit_amount]) => ({
    account_number, debit_amount, credit_amount, ...(project ? { project } : {}),
  }))

async function company() {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const one = async (sql: string, id: string) => (await pool.query(sql, [id])).rows[0]

  return {
    pool,
    userId,
    companyId,
    post: async (sourceType: string, sourceId: string | null, rows: Row[]) =>
      (
        await createJournalEntry(supabase, companyId, userId, {
          fiscal_period_id: fiscalPeriodId,
          entry_date: DAY,
          description: 'Underlag',
          source_type: sourceType as never,
          ...(sourceId ? { source_id: sourceId } : {}),
          lines: lines(rows),
        })
      ).id,
    bankRow: (amount: number) =>
      insertTransaction({ companyId, userId, amount, date: DAY, description: 'Betalning', cashAccountId }),
    /** The same amounts on a project: the least a correction can change. */
    correct: async (entryId: string, rows: Row[], project: string) => {
      const { corrected } = await correctEntry(supabase, companyId, userId, entryId, lines(rows, project), {
        inFirstOpenPeriodWhenLocked: true,
      })
      return corrected.id
    },
    lock: (locked: boolean) =>
      locked
        ? pool.query(`UPDATE public.company_settings SET bookkeeping_locked_through = $2 WHERE company_id = $1`, [companyId, LOCKED_THROUGH])
        : undefined,
    reverse: (entryId: string) => reverseEntry(supabase, companyId, userId, entryId),
    entryStatus: async (id: string) => (await one(`SELECT status FROM public.journal_entries WHERE id = $1`, id)).status,
    bank: (id: string) => one(`SELECT journal_entry_id, is_business FROM public.transactions WHERE id = $1`, id),
    balance: async (account: string) => {
      const { rows } = await pool.query<{ balance: string }>(
        `SELECT coalesce(sum(l.debit_amount - l.credit_amount), 0) AS balance
           FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
          WHERE e.company_id = $1 AND l.account_number = $2 AND e.status IN ('posted', 'reversed')`,
        [companyId, account],
      )
      return Number(rows[0]!.balance)
    },
    one,
  }
}

const SALE: Row[] = [['1510', 1250, 0], ['3001', 0, 1000], ['2611', 0, 250]]
const PAYMENT: Row[] = [['1930', 1250, 0], ['1510', 0, 1250]]
const PURCHASE: Row[] = [['4010', 1000, 0], ['2641', 250, 0], ['2440', 0, 1250]]
const FREE = { journal_entry_id: null, is_business: null }

async function sentInvoice(c: Awaited<ReturnType<typeof company>>) {
  const [customerId, id] = [randomUUID(), randomUUID()]
  await c.pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
    [customerId, c.userId, c.companyId],
  )
  await c.pool.query(
    `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
       currency, subtotal, vat_amount, total, remaining_amount, vat_treatment, vat_rate)
     VALUES ($1, $2, $3, $4, 'F-1', $5, '2099-12-31', 'sent', 'invoice', 'SEK', 1000, 250, 1250, 1250, 'standard_25', 25)`,
    [id, c.userId, c.companyId, customerId, DAY],
  )
  const sale = await c.post('invoice_created', id, SALE)
  await c.pool.query(`UPDATE public.invoices SET journal_entry_id = $1 WHERE id = $2`, [sale, id])
  return { id, sale }
}

describe.each([
  ['the month is open', false],
  ['the month is locked', true],
])('the storno of a correction, when %s', (_, locked) => {
  it('takes the payment off the invoice and frees the bank row, also through a correction of the correction', async () => {
    const c = await company()
    const { id } = await sentInvoice(c)
    const bankRowId = await c.bankRow(1250)
    const paid = await c.post('invoice_paid', id, PAYMENT)
    expect(await linkTransactionToJournalEntry(supabase, c.userId, c.companyId, {
      transactionId: bankRowId, journalEntryId: paid, invoiceId: id,
    })).toMatchObject({ ok: true })
    await c.lock(locked)

    const first = await c.correct(paid, PAYMENT, 'P1')
    expect(await c.entryStatus(paid)).toBe(locked ? 'posted' : 'reversed')
    const second = await c.correct(first, PAYMENT, 'P2')
    await c.reverse(second)

    const invoice = await c.one(`SELECT status, paid_amount, remaining_amount FROM public.invoices WHERE id = $1`, id)
    expect({ ...invoice, paid_amount: Number(invoice.paid_amount), remaining_amount: Number(invoice.remaining_amount) }).toEqual({
      status: 'sent', paid_amount: 0, remaining_amount: 1250,
    })
    expect(await c.one(`SELECT count(*)::int AS n FROM public.invoice_payments WHERE invoice_id = $1`, id)).toEqual({ n: 0 })
    expect(await c.bank(bankRowId)).toEqual(FREE)
    expect([await c.balance('1510'), await c.balance('1930')]).toEqual([1250, 0])
  })

  it('frees a bank row that was booked without an invoice', async () => {
    const c = await company()
    const bankRowId = await c.bankRow(-1250)
    const COST: Row[] = [['4010', 1250, 0], ['1930', 0, 1250]]
    const booked = await c.post('manual', null, COST)
    expect(await linkTransactionToJournalEntry(supabase, c.userId, c.companyId, {
      transactionId: bankRowId, journalEntryId: booked,
    })).toMatchObject({ ok: true })
    await c.lock(locked)

    await c.reverse(await c.correct(booked, COST, 'P1'))

    expect(await c.bank(bankRowId)).toEqual(FREE)
    expect(await c.balance('1930')).toBe(0)
  })

  it('lets a supplier invoice be booked again', async () => {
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
    const registration = await c.post('supplier_invoice_registered', id, PURCHASE)
    await c.pool.query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $1 WHERE id = $2`, [registration, id])
    await c.lock(locked)

    await c.reverse(await c.correct(registration, PURCHASE, 'P1'))

    expect(await c.one(`SELECT registration_journal_entry_id FROM public.supplier_invoices WHERE id = $1`, id)).toEqual({
      registration_journal_entry_id: null,
    })
    expect(await c.balance('2440')).toBe(0)
  })

  it('is refused for the sale of a sent invoice, which is withdrawn with Kreditera', async () => {
    const c = await company()
    const { sale } = await sentInvoice(c)
    await c.lock(locked)
    const correction = await c.correct(sale, SALE, 'P1')

    await expect(c.reverse(correction)).rejects.toBeInstanceOf(IssuedInvoiceStornoError)
    expect(await c.balance('1510')).toBe(1250)
  })
})
