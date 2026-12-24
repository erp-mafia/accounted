/**
 * "Ångra kreditering" of a supplier invoice whose credit was corrected. The
 * credit note can still name the verifikat that was corrected, while the
 * rättelse is what stands: a rättelse moved out of a locked year writes
 * nothing to the year it corrects. The undo takes back what stands, or the
 * invoice is owed again in the leverantörsreskontra and not on 2440.
 *
 * Over a real PostgREST and Postgres, through the application's own doors. The
 * judge is 2440, added up from the lines.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: vi.fn(), createServiceClient: () => createToolPgClient() }
})

import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { creditSupplierInvoice } from '@/lib/supplier-invoices/credit'
import { uncreditSupplierInvoice } from '@/lib/supplier-invoices/manage'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { clientHeldAt, contextOf } from './lost-answer'

const supabase = createToolPgClient()

/** An invoice of 1 250 kr booked and credited in 2025, beside an open 2026. */
async function creditedIn2025() {
  const { userId, companyId } = await seedCompany()
  const pool = getPool()
  const year = await insertFiscalPeriod({ userId, companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31' })
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'Butik AB', 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const [supplierId, invoiceId] = [randomUUID(), randomUUID()]
  await pool.query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, country) VALUES ($1, $2, $3, 'Leverantör AB', 'swedish_business', 'SE')`,
    [supplierId, userId, companyId],
  )
  await pool.query(
    `INSERT INTO public.supplier_invoices (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
       invoice_date, due_date, status, currency, subtotal, vat_amount, total, remaining_amount)
     VALUES ($1, $2, $3, $4, 1, 'LF-1', '2025-11-10', '2099-12-31', 'registered', 'SEK', 1000, 250, 1250, 1250)`,
    [invoiceId, userId, companyId, supplierId],
  )
  await pool.query(
    `INSERT INTO public.supplier_invoice_items
       (supplier_invoice_id, description, quantity, unit, unit_price, line_total, account_number, vat_rate, vat_amount, sort_order)
     VALUES ($1, 'Varor', 1, 'st', 1000, 1000, '4010', 0.25, 250, 0)`,
    [invoiceId],
  )
  const registration = await createJournalEntry(supabase, companyId, userId, {
    fiscal_period_id: year,
    entry_date: '2025-11-10',
    description: 'Leverantörsfaktura',
    source_type: 'supplier_invoice_registered',
    source_id: invoiceId,
    lines: [
      { account_number: '4010', debit_amount: 1000, credit_amount: 0 },
      { account_number: '2641', debit_amount: 250, credit_amount: 0 },
      { account_number: '2440', debit_amount: 0, credit_amount: 1250 },
    ],
  })
  await pool.query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $1 WHERE id = $2`, [registration.id, invoiceId])
  const ctx = contextOf({ companyId, userId }, supabase)
  expect(await creditSupplierInvoice(ctx, invoiceId, { credit_date: '2025-11-15' })).toMatchObject({ ok: true })

  const creditNote = async () => {
    const { rows } = await pool.query<{ id: string; status: string; entry: string }>(
      `SELECT id, status, registration_journal_entry_id::text AS entry FROM public.supplier_invoices WHERE credited_invoice_id = $1`,
      [invoiceId],
    )
    return rows[0]!
  }
  /** The credit belonged on another cost account: Rätta rader. */
  const correctCredit = async (entryId: string) => {
    const { corrected } = await correctEntry(
      supabase,
      companyId,
      userId,
      entryId,
      [
        { account_number: '2440', debit_amount: 1250, credit_amount: 0 },
        { account_number: '4000', debit_amount: 0, credit_amount: 1000 },
        { account_number: '2641', debit_amount: 0, credit_amount: 250 },
      ],
      { inFirstOpenPeriodWhenLocked: true },
    )
    return corrected
  }
  const balance = async (account: string) => {
    const { rows } = await pool.query<{ open: string }>(
      `SELECT coalesce(sum(l.credit_amount - l.debit_amount), 0) AS open
         FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE e.company_id = $1 AND l.account_number = $2 AND e.status IN ('posted', 'reversed')`,
      [companyId, account],
    )
    return Number(rows[0]!.open)
  }
  const owed = async () => {
    const { rows } = await pool.query<{ status: string; remaining_amount: string }>(
      `SELECT status, remaining_amount FROM public.supplier_invoices WHERE id = $1`,
      [invoiceId],
    )
    return { status: rows[0]!.status, reskontra: Number(rows[0]!.remaining_amount), ledger: await balance('2440') }
  }
  const lockYear = () => pool.query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [year])
  return { pool, ctx, invoiceId, creditNote, correctCredit, balance, owed, lockYear }
}

describe('Ångra kreditering of a credit that was corrected', () => {
  it('takes back the rättelse in the open year, when the year of the credit is locked', async () => {
    const c = await creditedIn2025()
    const { entry: credit } = await c.creditNote()
    await c.lockYear()
    await c.correctCredit(credit)
    // Nothing was written to the locked year: the credit note names the verifikat it was booked by.
    expect(await c.creditNote()).toMatchObject({ entry: credit })
    expect(await c.owed()).toEqual({ status: 'credited', reskontra: 0, ledger: 0 })

    expect(await uncreditSupplierInvoice(c.ctx, c.invoiceId)).toMatchObject({ ok: true })
    expect(await c.owed()).toEqual({ status: 'registered', reskontra: 1250, ledger: 1250 })
    expect(await c.balance('4000')).toBe(0)
    expect(await c.creditNote()).toMatchObject({ status: 'reversed' })
  })

  it('says beforehand that it is the rättelse it takes back', async () => {
    const c = await creditedIn2025()
    const { entry: credit } = await c.creditNote()
    await c.lockYear()
    const rattelse = await c.correctCredit(credit)

    expect(await uncreditSupplierInvoice(c.ctx, c.invoiceId, { dryRun: true })).toMatchObject({
      ok: true,
      preview: { posts_storno: true, credit_journal_entry_id: rattelse.id, storno_date: rattelse.entry_date },
    })
    expect(await c.owed()).toEqual({ status: 'credited', reskontra: 0, ledger: 0 })
  })

  it('takes back the rättelse when the credit note was left on the verifikat it corrected', async () => {
    const c = await creditedIn2025()
    const { id, entry: credit } = await c.creditNote()
    await c.correctCredit(credit)
    // As a rättelse left it before the pointer followed (#4054), or when that write fails.
    await c.pool.query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $1 WHERE id = $2`, [credit, id])

    expect(await uncreditSupplierInvoice(c.ctx, c.invoiceId)).toMatchObject({ ok: true })
    expect(await c.owed()).toEqual({ status: 'registered', reskontra: 1250, ledger: 1250 })
  })

  it('restores nothing when the credit is corrected while it is undone, and takes back the rättelse the next time', async () => {
    const c = await creditedIn2025()
    const { entry: credit } = await c.creditNote()
    // The undo has read what stands and is about to book its storno.
    const held = clientHeldAt((method, url) => method === 'POST' && url.includes('/journal_entries'))
    const undo = uncreditSupplierInvoice(contextOf(c.ctx, held.client), c.invoiceId)
    await held.reached
    await c.correctCredit(credit)
    held.release()

    expect(await undo).toMatchObject({ ok: false, code: 'SI_UNCREDIT_FAILED' })
    expect(await c.owed()).toEqual({ status: 'credited', reskontra: 0, ledger: 0 })

    expect(await uncreditSupplierInvoice(c.ctx, c.invoiceId)).toMatchObject({ ok: true })
    expect(await c.owed()).toEqual({ status: 'registered', reskontra: 1250, ledger: 1250 })
  })

  it('books nothing when the rättelse was stornoed by hand', async () => {
    const c = await creditedIn2025()
    const { entry: credit } = await c.creditNote()
    await c.lockYear()
    const rattelse = await c.correctCredit(credit)
    await reverseEntry(supabase, c.ctx.companyId, c.ctx.userId, rattelse.id)

    expect(await uncreditSupplierInvoice(c.ctx, c.invoiceId)).toMatchObject({ ok: true, data: { reversal_entry_id: null } })
    expect(await c.owed()).toEqual({ status: 'registered', reskontra: 1250, ledger: 1250 })
  })
})
