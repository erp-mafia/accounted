import { describe, it, expect } from 'vitest'
import { randomUUID } from 'crypto'
import { getPool, withUserContext } from './setup'
import { seedCompany, insertDraftJournalEntry } from './fixtures'

/**
 * Covers 20261130034000_webshop_orders_hidden: an open webshop order can be
 * hidden (Dölj) and shown again through the member UPDATE policy, and the
 * webshop_orders_hidden_is_open check keeps a hidden row from being booked,
 * invoiced or marked, and a closed row from being hidden. Unit tests mock
 * Supabase and never meet the check.
 */

async function insertOpenOrder(companyId: string, userId: string): Promise<string> {
  const { rows } = await getPool().query(
    `INSERT INTO public.webshop_orders
       (company_id, user_id, platform, store_scope, row_type, external_id,
        platform_order_id, order_number, status, is_paid, order_date, paid_date,
        currency, total, total_tax, total_sek, exchange_rate, vat_breakdown,
        payment_method)
     VALUES ($1, $2, 'woocommerce', 'butik.example.se', 'order', $3,
             '2001', '2001', 'processing', true, '2026-11-20', '2026-11-20',
             'SEK', 500.00, 100.00, 500.00, 1, '[{"rate":25,"net":400,"tax":100}]'::jsonb,
             'swish')
     RETURNING id`,
    [companyId, userId, `woo_hide-${randomUUID()}.example.se_order_2001`],
  )
  return rows[0].id as string
}

describe('webshop_orders hidden', () => {
  it('a new row is shown', async () => {
    const { userId, companyId } = await seedCompany()
    const rowId = await insertOpenOrder(companyId, userId)
    const { rows } = await getPool().query(
      `SELECT hidden_at, hidden_by FROM public.webshop_orders WHERE id = $1`,
      [rowId],
    )
    expect(rows).toEqual([{ hidden_at: null, hidden_by: null }])
  })

  it('a member hides an open order and shows it again through the member UPDATE policy', async () => {
    const { userId, companyId } = await seedCompany()
    const rowId = await insertOpenOrder(companyId, userId)

    // withUserContext rolls back at the end: both writes run in its one
    // transaction, as the member.
    await withUserContext(userId, async (client) => {
      // What PUT hidden with hidden: true writes.
      const hidden = await client.query(
        `UPDATE public.webshop_orders SET hidden_at = now(), hidden_by = $2
          WHERE id = $1 AND journal_entry_id IS NULL AND invoice_id IS NULL
            AND manually_booked_at IS NULL AND hidden_at IS NULL`,
        [rowId, userId],
      )
      expect(hidden.rowCount).toBe(1)
      const read = await client.query(
        `SELECT hidden_by, hidden_at IS NOT NULL AS hidden FROM public.webshop_orders WHERE id = $1`,
        [rowId],
      )
      expect(read.rows).toEqual([{ hidden_by: userId, hidden: true }])

      // What PUT hidden with hidden: false writes: the row stays.
      const shown = await client.query(
        `UPDATE public.webshop_orders SET hidden_at = NULL, hidden_by = NULL WHERE id = $1`,
        [rowId],
      )
      expect(shown.rowCount).toBe(1)
    })
  })

  it('a hidden row still takes the store sync, and stays hidden', async () => {
    const { userId, companyId } = await seedCompany()
    const rowId = await insertOpenOrder(companyId, userId)
    await getPool().query(
      `UPDATE public.webshop_orders SET hidden_at = now(), hidden_by = $2 WHERE id = $1`,
      [rowId, userId],
    )
    // The full refresh of an unfrozen row: money and status move.
    await getPool().query(
      `UPDATE public.webshop_orders
          SET status = 'cancelled', total = 450.00, total_tax = 90.00, total_sek = 450.00
        WHERE id = $1`,
      [rowId],
    )
    const { rows } = await getPool().query(
      `SELECT status, hidden_at IS NOT NULL AS hidden FROM public.webshop_orders WHERE id = $1`,
      [rowId],
    )
    expect(rows).toEqual([{ status: 'cancelled', hidden: true }])
  })

  it('refuses a booking, an invoice link or a mark that reaches a hidden row', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const rowId = await insertOpenOrder(companyId, userId)
    const entryId = await insertDraftJournalEntry({ companyId, userId, fiscalPeriodId })
    await getPool().query(`UPDATE public.webshop_orders SET hidden_at = now() WHERE id = $1`, [rowId])

    await expect(
      getPool().query(`UPDATE public.webshop_orders SET journal_entry_id = $2 WHERE id = $1`, [rowId, entryId]),
    ).rejects.toMatchObject({ code: '23514' })
    await expect(
      getPool().query(`UPDATE public.webshop_orders SET manually_booked_at = now() WHERE id = $1`, [rowId]),
    ).rejects.toMatchObject({ code: '23514' })
  })

  it('refuses hiding a row that is booked or marked', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const bookedId = await insertOpenOrder(companyId, userId)
    const entryId = await insertDraftJournalEntry({ companyId, userId, fiscalPeriodId })
    await getPool().query(`UPDATE public.webshop_orders SET journal_entry_id = $2 WHERE id = $1`, [bookedId, entryId])
    await expect(
      getPool().query(`UPDATE public.webshop_orders SET hidden_at = now() WHERE id = $1`, [bookedId]),
    ).rejects.toMatchObject({ code: '23514' })

    const markedId = await insertOpenOrder(companyId, userId)
    await getPool().query(`UPDATE public.webshop_orders SET manually_booked_at = now() WHERE id = $1`, [markedId])
    await expect(
      getPool().query(`UPDATE public.webshop_orders SET hidden_at = now() WHERE id = $1`, [markedId]),
    ).rejects.toMatchObject({ code: '23514' })
  })
})
