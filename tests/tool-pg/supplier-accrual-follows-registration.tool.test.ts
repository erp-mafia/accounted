/**
 * The periodisering of a supplier invoice follows its registration verifikat,
 * over a real PostgREST and Postgres and through the application's own doors.
 *
 * - Återför on the registration ends the plan: before, its months kept being
 *   posted for a purchase that was no longer in the books.
 * - Bokför after that plans the line as it reads now.
 * - Ångra kreditering, and Radera on the storno, start the plan again: before,
 *   the credit's undo left the whole cost on 1710 for good.
 */
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const { createToolPgClient } = await import('./client')
  return {
    ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
    createServiceClientNoCookies: () => createToolPgClient(),
  }
})

import { postDueInstallments } from '@/lib/bookkeeping/accruals/service'
import { planAgainAfterStornoDeleted } from '@/lib/bookkeeping/accruals/supplier-invoice-plans'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { cancelAccrualsOnOriginReversal } from '@/lib/bookkeeping/handlers/cancel-accruals-on-origin-reversal'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { eventBus } from '@/lib/events/bus'
import { createLogger } from '@/lib/logger'
import { bookSupplierInvoice } from '@/lib/supplier-invoices/book-service'
import { creditSupplierInvoice } from '@/lib/supplier-invoices/credit'
import { uncreditSupplierInvoice } from '@/lib/supplier-invoices/manage'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { installClaimsAuthUid } from './claims-auth-uid'
import { createToolPgClient } from './client'

const INVOICE_DATE = '2026-01-10'
/** January to March have begun: three months of 1 000 kr. */
const TODAY = '2026-03-20'

beforeAll(installClaimsAuthUid)
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${TODAY}T09:00:00Z`) })
  eventBus.clear()
  // As EVENT_CONSUMERS subscribes it (lib/composition/event-consumers.ts).
  eventBus.on('journal_entry.reversed', cancelAccrualsOnOriginReversal)
})
afterAll(() => {
  vi.useRealTimers()
  eventBus.clear()
})

/** A booked supplier invoice of 12 000 kr + moms, its one line on 6310 spread over twelve months from `from`. */
async function bookedInvoice(from = '2026-01-01', to = '2026-12-31') {
  const { userId, companyId } = await seedCompany()
  const pool = getPool()
  const supabase: SupabaseClient = createToolPgClient({ actingUserId: userId })
  const ctx = { supabase, companyId, userId, log: createLogger('test/supplier-accrual') }
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Köparen AB', 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const [supplierId, invoiceId, itemId] = [randomUUID(), randomUUID(), randomUUID()]
  await pool.query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type) VALUES ($1, $2, $3, 'Försäkring AB', 'swedish_business')`,
    [supplierId, userId, companyId],
  )
  await pool.query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, status,
        currency, subtotal, vat_amount, total, remaining_amount)
     VALUES ($1, $2, $3, $4, 1, 'L-1', $5, '2026-02-10', 'registered', 'SEK', 12000, 3000, 15000, 15000)`,
    [invoiceId, userId, companyId, supplierId, INVOICE_DATE],
  )
  await pool.query(
    `INSERT INTO public.supplier_invoice_items
       (id, supplier_invoice_id, description, quantity, unit_price, line_total, account_number, vat_rate, vat_amount,
        accrual_period_start, accrual_period_end, accrual_balance_account)
     VALUES ($1, $2, 'Företagsförsäkring', 1, 12000, 12000, '6310', 0.25, 3000, $3, $4, '1710')`,
    [itemId, invoiceId, from, to],
  )

  async function book(): Promise<string> {
    const outcome = await bookSupplierInvoice(ctx, invoiceId)
    if (!outcome.ok || outcome.dryRun) throw new Error(`not booked: ${JSON.stringify(outcome)}`)
    expect(outcome.warnings ?? []).toEqual([])
    return outcome.data.journal_entry_id
  }
  const registrationId = await book()

  /** Debit less credit, over every verifikat in the books. */
  async function balances(): Promise<Record<string, number>> {
    const { rows } = await pool.query<{ account: string; balance: string }>(
      `SELECT l.account_number AS account, sum(l.debit_amount - l.credit_amount) AS balance
         FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id
        WHERE e.company_id = $1 AND e.status IN ('posted', 'reversed')
        GROUP BY 1 HAVING sum(l.debit_amount - l.credit_amount) <> 0`,
      [companyId],
    )
    return Object.fromEntries(rows.map((row) => [row.account, Number(row.balance)]))
  }
  async function plans() {
    const { rows } = await pool.query<{ status: string; account: string; posted: number; pending: number }>(
      `SELECT s.status, s.target_account AS account,
              count(*) FILTER (WHERE i.status = 'posted')::int AS posted, count(*) FILTER (WHERE i.status = 'pending')::int AS pending
         FROM public.accrual_schedules s JOIN public.accrual_schedule_installments i ON i.schedule_id = s.id
        WHERE s.supplier_invoice_id = $1 GROUP BY s.id ORDER BY s.created_at`,
      [invoiceId],
    )
    return rows
  }
  /** The daily posting run, on the last day of April. */
  const postApril = () => postDueInstallments(supabase, companyId, { userId, today: '2026-04-30' })
  return { ctx, supabase, companyId, userId, invoiceId, itemId, registrationId, book, balances, plans, postApril }
}

const BOOKED = { '1710': 9000, '2440': -15000, '2641': 3000, '6310': 3000 }

describe('Återför on the registration of a periodiserad supplier invoice', () => {
  it('ends the plan and its posted months, and Bokför plans the line as it reads now', async () => {
    const invoice = await bookedInvoice()
    expect(await invoice.balances()).toEqual(BOOKED)

    await reverseEntry(invoice.supabase, invoice.companyId, invoice.userId, invoice.registrationId)
    expect(await invoice.balances()).toEqual({})
    expect(await invoice.postApril()).toMatchObject({ posted: 0, failed: 0 })
    expect(await invoice.balances()).toEqual({})

    // The invoice reads not booked, so its line can be moved.
    await getPool().query(`UPDATE public.supplier_invoice_items SET account_number = '5010' WHERE id = $1`, [invoice.itemId])
    await invoice.book()
    expect(await invoice.balances()).toEqual({ '1710': 9000, '2440': -15000, '2641': 3000, '5010': 3000 })
    expect(await invoice.plans()).toEqual([
      { status: 'cancelled', account: '6310', posted: 3, pending: 0 },
      { status: 'active', account: '5010', posted: 3, pending: 9 },
    ])
  })

  it('books no month of a plan whose end did not run', async () => {
    const invoice = await bookedInvoice()
    // The process died between the storno and its consumer.
    eventBus.clear()
    await reverseEntry(invoice.supabase, invoice.companyId, invoice.userId, invoice.registrationId)
    const before = await invoice.balances()
    expect(await invoice.postApril()).toMatchObject({ posted: 0, failed: 1 })
    expect(await invoice.balances()).toEqual(before)
  })

  it('a rättelse keeps the plan, and the storno of the rättelse ends it', async () => {
    const invoice = await bookedInvoice()
    const { corrected } = await correctEntry(invoice.supabase, invoice.companyId, invoice.userId, invoice.registrationId, [
      { account_number: '1710', debit_amount: 12000, credit_amount: 0, line_description: 'Försäkring 2026' },
      { account_number: '2640', debit_amount: 3000, credit_amount: 0 },
      { account_number: '2440', debit_amount: 0, credit_amount: 15000 },
    ])
    expect(await invoice.balances()).toEqual({ '1710': 9000, '2440': -15000, '2640': 3000, '6310': 3000 })
    expect(await invoice.postApril()).toMatchObject({ posted: 1, failed: 0 })
    expect(await invoice.plans()).toMatchObject([{ status: 'active', posted: 4 }])

    await reverseEntry(invoice.supabase, invoice.companyId, invoice.userId, corrected.id)
    expect(await invoice.balances()).toEqual({})
    expect(await invoice.plans()).toMatchObject([{ status: 'cancelled' }])
  })

  it('Radera on that storno starts the plan again', async () => {
    // Nothing of it has begun, so the storno is the last verifikat.
    const invoice = await bookedInvoice('2026-04-01', '2026-12-31')
    const storno = await reverseEntry(invoice.supabase, invoice.companyId, invoice.userId, invoice.registrationId)
    expect(await invoice.plans()).toMatchObject([{ status: 'cancelled' }])

    const { error } = await invoice.supabase.rpc('delete_last_voucher', { p_company_id: invoice.companyId, p_entry_id: storno.id })
    expect(error).toBeNull()
    // As the delete route does, with the storno's reverses_id.
    const planAgain = () => planAgainAfterStornoDeleted(invoice.supabase, invoice.companyId, invoice.userId, invoice.registrationId)
    expect(await planAgain()).toMatchObject({ created: 1, failed: 0 })
    expect(await invoice.plans()).toMatchObject([{ status: 'cancelled' }, { status: 'active', pending: 9 }])
    // Asked again, the living plan covers the line.
    expect(await planAgain()).toMatchObject({ created: 0, failed: 0 })
  })
})

describe('Ångra kreditering of a periodiserad supplier invoice', () => {
  it('starts the plan again: the months that have begun at once, the rest as they come', async () => {
    const invoice = await bookedInvoice()
    expect(await creditSupplierInvoice(invoice.ctx, invoice.invoiceId, { credit_date: TODAY })).toMatchObject({ ok: true })
    expect(await invoice.balances()).toEqual({})
    expect(await invoice.plans()).toMatchObject([{ status: 'cancelled' }])

    const preview = await uncreditSupplierInvoice(invoice.ctx, invoice.invoiceId, { dryRun: true })
    expect(preview).toMatchObject({ ok: true, dryRun: true, preview: { will: expect.stringContaining('periodisering starts again') } })

    const undone = await uncreditSupplierInvoice(invoice.ctx, invoice.invoiceId)
    expect(undone).toMatchObject({ ok: true, data: { changed: true } })
    expect(undone).not.toHaveProperty('warnings')
    expect(await invoice.balances()).toEqual(BOOKED)
    expect(await invoice.plans()).toEqual([
      { status: 'cancelled', account: '6310', posted: 3, pending: 0 },
      { status: 'active', account: '6310', posted: 3, pending: 9 },
    ])
    expect(await invoice.postApril()).toMatchObject({ posted: 1, failed: 0 })
    expect(await invoice.balances()).toMatchObject({ '1710': 8000, '6310': 4000 })
  })

  it('finishes a plan the credit could not end, then starts a new one', async () => {
    const invoice = await bookedInvoice()
    expect(await creditSupplierInvoice(invoice.ctx, invoice.invoiceId, { credit_date: TODAY })).toMatchObject({ ok: true })
    // The last status write of the credit was lost: the plan reads active, its months struck.
    await getPool().query(`UPDATE public.accrual_schedules SET status = 'active' WHERE supplier_invoice_id = $1`, [invoice.invoiceId])

    expect(await uncreditSupplierInvoice(invoice.ctx, invoice.invoiceId)).toMatchObject({ ok: true })
    expect(await invoice.balances()).toEqual(BOOKED)
    expect(await invoice.plans()).toMatchObject([{ status: 'cancelled' }, { status: 'active', posted: 3, pending: 9 }])
  })
})
