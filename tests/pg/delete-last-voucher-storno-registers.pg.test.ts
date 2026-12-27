import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import {
  insertCustomerInvoice,
  insertSupplierInvoice,
  seedCashCompany,
  type CashCompany,
} from '@/tests/pg/kontantmetod-carry-fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

/**
 * Covers 20261227193720_delete_storno_keeps_registers.
 *
 * Deleting a storno posts the verifikat it reversed again. Before this
 * migration a payment came back without its invoice (the storno had removed
 * the payment row and opened the invoice), and a planenlig avskrivning
 * without its register row, so the year was booked a second time.
 *
 * Pinned:
 *  - the storno of a payment is refused by name and changes nothing: the four
 *    payment types, a samlingsverifikat, and a correction of a payment;
 *  - undoing a rättelse of a customer payment still works: the payment rows go
 *    back with the correction, and the storno is then deleted;
 *  - a customer payment that never had a row is brought back while the invoice
 *    still counts it;
 *  - the storno of an avskrivning gives the register its link back, and the
 *    year cannot be booked twice; it is refused when the year was depreciated
 *    again, or the asset was removed or disposed of since.
 */

type Queryable = Pick<PoolClient, 'query'>
type Seed = { userId: string; companyId: string; fiscalPeriodId: string }

const PAYMENT_REFUSED = { code: 'PT409', message: 'JOURNAL_ENTRY_DELETE_PAYMENT_STORNO' }
const DEPRECIATION_REFUSED = { code: 'PT409', message: 'JOURNAL_ENTRY_DELETE_DEPRECIATION_STORNO' }

/** A verifikat posted with swapped or given lines, beside `originalId`, as the engine writes it. */
async function beside(
  seed: Seed,
  originalId: string,
  kind: 'storno' | 'correction',
  voucherNumber: number,
  voucherSeries = 'A',
): Promise<string> {
  const id = randomUUID()
  const client = await getPool().connect()
  const swap = kind === 'storno'
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
          description, source_type, ${swap ? 'reverses_id' : 'correction_of_id'}, status, bank_booking_context)
       SELECT $1, $2, $3, $4, $5, $6, o.entry_date, $7, $7, o.id, 'draft', '[]'::jsonb
         FROM public.journal_entries o WHERE o.id = $8`,
      [id, seed.userId, seed.companyId, seed.fiscalPeriodId, voucherNumber, voucherSeries, kind, originalId],
    )
    await client.query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order)
       SELECT $1, account_number, ${swap ? 'credit_amount, debit_amount' : 'debit_amount, credit_amount'}, currency, sort_order
         FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
      [id, originalId],
    )
    await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [id])
    if (swap) {
      await client.query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [originalId, id])
    }
    await client.query('COMMIT')
    return id
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

const deleteLast = (db: Queryable, companyId: string, entryId: string) =>
  db.query(`SELECT public.delete_last_voucher($1::uuid, $2::uuid)`, [companyId, entryId])

async function status(id: string, db: Queryable = getPool()): Promise<string | null> {
  const { rows } = await db.query<{ status: string }>(`SELECT status FROM public.journal_entries WHERE id = $1`, [id])
  return rows[0]?.status ?? null
}

/** What the delete wrote about the registers in the audit trail. */
async function effects(entryId: string, db: Queryable): Promise<Record<string, unknown>> {
  await db.query('RESET ROLE')
  const { rows } = await db.query<{ effects: Record<string, unknown> }>(
    `SELECT old_state -> 'register_effects' AS effects FROM public.audit_log
      WHERE record_id = $1 AND action = 'DELETE' AND table_name = 'journal_entries' AND old_state ? 'register_effects'`,
    [entryId],
  )
  return rows[0]!.effects
}

const isSupplier = (sourceType: string) => sourceType.startsWith('supplier_invoice')

/** An invoice, its payment verifikat A1 and (unless `row` is false) the payment row that says so. */
async function paidInvoice(sourceType: string, opts: { row?: boolean; batch?: boolean } = {}) {
  const company = await seedCashCompany('accrual')
  const supplier = isSupplier(sourceType)
  const invoiceId = supplier
    ? await insertSupplierInvoice(company, { subtotal: 1000, vat: 0 })
    : await insertCustomerInvoice(company, { subtotal: 1000, vat: 0 })
  const debt = supplier ? '2440' : '1510'
  const paymentId = await insertPostedJournalEntry({
    ...company,
    voucherNumber: 1,
    sourceType,
    sourceId: opts.batch ? null : invoiceId,
    lines: [
      { accountNumber: supplier ? debt : '1930', debitAmount: 1000, creditAmount: 0 },
      { accountNumber: supplier ? '1930' : debt, debitAmount: 0, creditAmount: 1000 },
    ],
  })
  await getPool().query(
    supplier
      ? `UPDATE public.supplier_invoices SET status = 'paid', paid_amount = 1000, remaining_amount = 0, paid_at = now(), payment_journal_entry_id = $2 WHERE id = $1`
      : `UPDATE public.invoices SET status = 'paid', paid_amount = 1000, remaining_amount = 0, paid_at = now() WHERE id = $1 AND $2::uuid IS NOT NULL`,
    [invoiceId, paymentId],
  )
  if (opts.row !== false) {
    await getPool().query(
      supplier
        ? `INSERT INTO public.supplier_invoice_payments (user_id, company_id, supplier_invoice_id, payment_date, amount, journal_entry_id)
           VALUES ($1, $2, $3, '2026-06-01', 1000, $4)`
        : `INSERT INTO public.invoice_payments (user_id, company_id, invoice_id, payment_date, amount, journal_entry_id)
           VALUES ($1, $2, $3, '2026-06-01', 1000, $4)`,
      [company.userId, company.companyId, invoiceId, paymentId],
    )
  }
  return { company, invoiceId, paymentId }
}

/** What the storno's sync leaves on the invoice (payment-sync.ts): no payment row, open again. */
async function takenOff(sourceType: string, invoiceId: string): Promise<void> {
  if (isSupplier(sourceType)) {
    await getPool().query(`DELETE FROM public.supplier_invoice_payments WHERE supplier_invoice_id = $1`, [invoiceId])
    await getPool().query(
      `UPDATE public.supplier_invoices SET status = 'registered', paid_amount = 0, remaining_amount = total, paid_at = NULL, payment_journal_entry_id = NULL WHERE id = $1`,
      [invoiceId],
    )
  } else {
    await getPool().query(`DELETE FROM public.invoice_payments WHERE invoice_id = $1`, [invoiceId])
    await getPool().query(`UPDATE public.invoices SET status = 'sent', paid_amount = 0, remaining_amount = total, paid_at = NULL WHERE id = $1`, [invoiceId])
  }
}

/** What correctEntry moves from the original to the correction (relinkPaymentRowsToEntry). */
async function movePayment(fromId: string, toId: string): Promise<void> {
  for (const [table, column] of [
    ['invoice_payments', 'journal_entry_id'],
    ['supplier_invoice_payments', 'journal_entry_id'],
    ['supplier_invoices', 'payment_journal_entry_id'],
  ]) {
    await getPool().query(`UPDATE public.${table} SET ${column} = $2 WHERE ${column} = $1`, [fromId, toId])
  }
}

async function invoicePayments(invoiceId: string, db: Queryable = getPool()): Promise<Array<string | null>> {
  const { rows } = await db.query<{ journal_entry_id: string | null }>(
    `SELECT journal_entry_id FROM public.invoice_payments WHERE invoice_id = $1`,
    [invoiceId],
  )
  return rows.map((row) => row.journal_entry_id)
}

async function expectRefused(company: CashCompany, stornoId: string, originalId: string): Promise<void> {
  await expect(withUserContext(company.userId, (c) => deleteLast(c, company.companyId, stornoId))).rejects.toMatchObject(PAYMENT_REFUSED)
  expect(await status(stornoId)).toBe('posted')
  expect(await status(originalId)).toBe('reversed')
}

describe('delete_last_voucher on the storno of a payment', () => {
  it.each(['invoice_paid', 'invoice_cash_payment', 'supplier_invoice_paid', 'supplier_invoice_cash_payment'])(
    'refuses for %s: the invoice no longer counts the payment',
    async (sourceType) => {
      const { company, invoiceId, paymentId } = await paidInvoice(sourceType)
      const stornoId = await beside(company, paymentId, 'storno', 2)
      await takenOff(sourceType, invoiceId)

      await expectRefused(company, stornoId, paymentId)
    },
  )

  it.each(['invoice_paid', 'supplier_invoice_paid'])('refuses for a samlingsverifikat (%s), which names no invoice', async (sourceType) => {
    const { company, invoiceId, paymentId } = await paidInvoice(sourceType, { batch: true })
    const stornoId = await beside(company, paymentId, 'storno', 2)
    await takenOff(sourceType, invoiceId)

    await expectRefused(company, stornoId, paymentId)
  })

  it('refuses for the storno of a corrected payment', async () => {
    const { company, invoiceId, paymentId } = await paidInvoice('invoice_paid')
    await beside(company, paymentId, 'storno', 2)
    const correctionId = await beside(company, paymentId, 'correction', 3)
    await movePayment(paymentId, correctionId)
    const stornoId = await beside(company, correctionId, 'storno', 4)
    await takenOff('invoice_paid', invoiceId)

    await expectRefused(company, stornoId, correctionId)
  })

  it('refuses for a payment on a migrated invoice, whose paid amount from before has no row', async () => {
    const { company, invoiceId, paymentId } = await paidInvoice('invoice_paid')
    const stornoId = await beside(company, paymentId, 'storno', 2)
    await takenOff('invoice_paid', invoiceId)
    await getPool().query(`UPDATE public.invoices SET status = 'partially_paid', paid_amount = 400, remaining_amount = 600 WHERE id = $1`, [invoiceId])
    await getPool().query(
      `INSERT INTO public.migration_source_records (company_id, user_id, provider, account_key, resource, source_id, target_id)
       VALUES ($1, $2, 'fortnox', 'test', 'salesInvoices', $3, $4)`,
      [company.companyId, company.userId, randomUUID(), invoiceId],
    )

    await expectRefused(company, stornoId, paymentId)
  })

  it('brings back a payment that never had a row while the invoice still counts it', async () => {
    const { company, paymentId } = await paidInvoice('invoice_paid', { row: false })
    const stornoId = await beside(company, paymentId, 'storno', 2)

    const after = await withUserContext(company.userId, async (c) => {
      await deleteLast(c, company.companyId, stornoId)
      return { payment: await status(paymentId, c), storno: await status(stornoId, c) }
    })
    expect(after).toEqual({ payment: 'posted', storno: null })
  })
})

describe('delete_last_voucher on both halves of a rättelse of a payment', () => {
  it('hands a customer payment back to its verifikat, which then stands again', async () => {
    const { company, invoiceId, paymentId } = await paidInvoice('invoice_paid')
    const stornoId = await beside(company, paymentId, 'storno', 2)
    const correctionId = await beside(company, paymentId, 'correction', 3)
    await movePayment(paymentId, correctionId)
    const [row] = (await getPool().query<{ id: string }>(`SELECT id FROM public.invoice_payments WHERE invoice_id = $1`, [invoiceId])).rows

    const after = await withUserContext(company.userId, async (c) => {
      await deleteLast(c, company.companyId, correctionId)
      const handedBack = await invoicePayments(invoiceId, c)
      await deleteLast(c, company.companyId, stornoId)
      return {
        handedBack,
        payments: await invoicePayments(invoiceId, c),
        payment: await status(paymentId, c),
        effects: await effects(correctionId, c),
      }
    })
    expect(after).toMatchObject({
      handedBack: [paymentId],
      payments: [paymentId],
      payment: 'posted',
      effects: { returned_invoice_payment_ids: [row!.id] },
    })
  })

  it('refuses the storno once deleting the correction opened a supplier invoice again', async () => {
    const { company, invoiceId, paymentId } = await paidInvoice('supplier_invoice_paid')
    const stornoId = await beside(company, paymentId, 'storno', 2)
    const correctionId = await beside(company, paymentId, 'correction', 3)
    await movePayment(paymentId, correctionId)

    const paid = await withUserContext(company.userId, async (c) => {
      await deleteLast(c, company.companyId, correctionId)
      const { rows } = await c.query<{ paid: number }>(`SELECT paid_amount::float8 AS paid FROM public.supplier_invoices WHERE id = $1`, [invoiceId])
      await expect(deleteLast(c, company.companyId, stornoId)).rejects.toMatchObject(PAYMENT_REFUSED)
      return rows[0]!.paid
    })
    expect(paid).toBe(0)
  })
})

const COMMIT_SQL = `SELECT * FROM public.commit_asset_depreciation(
  $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::numeric, 0::numeric, NULL::date, NULL::text, NULL::text)`

async function depreciationDraft(seed: Seed, amount: number, voucherSeries = 'A'): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries
       (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
     VALUES ($1, $2, $3, $4, 0, $5, '2026-12-31', 'Planenlig avskrivning 2026: Dator', 'year_end', 'draft')`,
    [id, seed.userId, seed.companyId, seed.fiscalPeriodId, voucherSeries],
  )
  await getPool().query(
    `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
     VALUES ($1, '7832', $2, 0), ($1, '1229', 0, $2)`,
    [id, amount],
  )
  return id
}

/** Avskrivning A1 of an asset, posted from the register, its storno A2, and the register row released. */
async function reversedDepreciation() {
  const seed = await seedCompany()
  const assetId = randomUUID()
  await getPool().query(
    `INSERT INTO public.assets
       (id, user_id, company_id, name, category, acquisition_date, acquisition_cost, salvage_value,
        useful_life_months, depreciation_method, bas_asset_account, bas_accumulated_account, bas_expense_account)
     VALUES ($1, $2, $3, 'Dator', 'equipment', '2026-01-01', 100000, 0, 60, 'linear', '1220', '1229', '7832')`,
    [assetId, seed.userId, seed.companyId],
  )
  const entryId = await depreciationDraft(seed, 20000)
  const { rows } = await getPool().query<{ voucher_number: number; schedule_id: string }>(COMMIT_SQL, [
    seed.companyId, assetId, entryId, seed.fiscalPeriodId, 20000,
  ])
  const scheduleId = rows[0]!.schedule_id
  const stornoId = await beside(seed, entryId, 'storno', rows[0]!.voucher_number + 1)
  await getPool().query(`UPDATE public.depreciation_schedules SET journal_entry_id = NULL, posted_at = NULL WHERE id = $1`, [scheduleId])
  return { ...seed, assetId, entryId, scheduleId, stornoId }
}

describe('delete_last_voucher on the storno of a planenlig avskrivning', () => {
  it('links the register row to its verifikat again, so the year is not booked twice', async () => {
    const d = await reversedDepreciation()
    const again = await depreciationDraft(d, 20000)

    await withUserContext(d.userId, async (c) => {
      await deleteLast(c, d.companyId, d.stornoId)
      const { rows } = await c.query(
        `SELECT journal_entry_id, posted_at IS NOT NULL AS posted, planned_depreciation::float8 AS amount
           FROM public.depreciation_schedules WHERE id = $1`,
        [d.scheduleId],
      )
      expect(rows).toEqual([{ journal_entry_id: d.entryId, posted: true, amount: 20000 }])
      expect(await status(d.entryId, c)).toBe('posted')
      expect(await effects(d.stornoId, c)).toMatchObject({ reanchored_depreciation_schedule_ids: [d.scheduleId] })
      await expect(c.query(COMMIT_SQL, [d.companyId, d.assetId, again, d.fiscalPeriodId, 20000])).rejects.toMatchObject({ code: '23505' })
    })
  })

  const expectKept = async (d: Awaited<ReturnType<typeof reversedDepreciation>>) => {
    await expect(withUserContext(d.userId, (c) => deleteLast(c, d.companyId, d.stornoId))).rejects.toMatchObject(DEPRECIATION_REFUSED)
    expect(await status(d.stornoId)).toBe('posted')
    expect(await status(d.entryId)).toBe('reversed')
  }

  it('refuses when the year was depreciated again in another series', async () => {
    const d = await reversedDepreciation()
    const again = await depreciationDraft(d, 12000, 'B')
    await getPool().query(COMMIT_SQL, [d.companyId, d.assetId, again, d.fiscalPeriodId, 12000])

    await expectKept(d)
  })

  it('refuses when the asset was removed from the register', async () => {
    const d = await reversedDepreciation()
    await getPool().query(`DELETE FROM public.assets WHERE id = $1`, [d.assetId])

    await expectKept(d)
  })

  it('refuses when the asset was disposed of after the storno, and not when it was before', async () => {
    const d = await reversedDepreciation()
    const dispose = (assetId: string, entryId: string) =>
      getPool().query(
        `UPDATE public.assets SET disposed_at = '2026-12-31', disposed_proceeds = 0, disposal_type = 'scrap', disposal_journal_entry_id = $2 WHERE id = $1`,
        [assetId, entryId],
      )
    await dispose(d.assetId, await insertPostedJournalEntry({ ...d, voucherSeries: 'B', voucherNumber: 1, sourceType: 'system' }))
    await expectKept(d)

    const e = await reversedDepreciation()
    await dispose(
      e.assetId,
      await insertPostedJournalEntry({ ...e, voucherSeries: 'B', voucherNumber: 1, sourceType: 'system', createdAt: '2026-01-01T00:00:00Z' }),
    )
    await withUserContext(e.userId, async (c) => {
      await deleteLast(c, e.companyId, e.stornoId)
      expect(await status(e.entryId, c)).toBe('posted')
    })
  })

  it('leaves a year-end verifikat with no register row as before', async () => {
    const seed = await seedCompany()
    const entryId = await insertPostedJournalEntry({ ...seed, voucherNumber: 1, sourceType: 'year_end' })
    const stornoId = await beside(seed, entryId, 'storno', 2)
    await withUserContext(seed.userId, async (c) => {
      await deleteLast(c, seed.companyId, stornoId)
      expect(await status(entryId, c)).toBe('posted')
    })
  })
})
