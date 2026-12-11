import { describe, it, expect } from 'vitest'
import { getPool, withUserContext } from './setup'
import { seedCompany } from './fixtures'

// pg-real coverage for migration 20261211010217: a schedule line for the next
// invoice only names the invoice that billed it, and waits again when that
// invoice is deleted as a draft (ON DELETE SET NULL) or, numbered, makulerad
// (release_one_off_lines_on_invoice_cancel).

async function seed(): Promise<{ scheduleId: string; invoiceId: string; companyId: string; userId: string }> {
  const { companyId, userId } = await seedCompany()
  const { rows: customers } = await getPool().query<{ id: string }>(
    `INSERT INTO public.customers (company_id, user_id, name, customer_type)
     VALUES ($1, $2, 'Kund AB', 'swedish_business') RETURNING id`,
    [companyId, userId],
  )
  const { rows: schedules } = await getPool().query<{ id: string }>(
    `INSERT INTO public.recurring_invoice_schedules
       (company_id, user_id, customer_id, name, day_of_month, next_run_date)
     VALUES ($1, $2, $3, 'Hyra', 1, '2027-01-01') RETURNING id`,
    [companyId, userId, customers[0]!.id],
  )
  const { rows: invoices } = await getPool().query<{ id: string }>(
    `INSERT INTO public.invoices (company_id, user_id, customer_id, invoice_date, due_date, status)
     VALUES ($1, $2, $3, '2027-01-01', '2027-01-31', 'draft') RETURNING id`,
    [companyId, userId, customers[0]!.id],
  )
  return { scheduleId: schedules[0]!.id, invoiceId: invoices[0]!.id, companyId, userId }
}

const addLine = (scheduleId: string, description: string, oneOff: boolean, invoiceId: string | null = null) =>
  getPool().query<{ id: string; one_off: boolean; one_off_invoice_id: string | null }>(
    `INSERT INTO public.recurring_invoice_schedule_items
       (schedule_id, sort_order, description, quantity, unit, unit_price, one_off, one_off_invoice_id)
     VALUES ($1, 0, $2, 1, 'st', 400, $3, $4) RETURNING id, one_off, one_off_invoice_id`,
    [scheduleId, description, oneOff, invoiceId],
  )

describe('recurring_invoice_schedule_items.one_off', () => {
  it('a line saved without naming it is a template line', async () => {
    const { scheduleId } = await seed()
    const { rows } = await getPool().query<{ one_off: boolean; one_off_invoice_id: string | null }>(
      `INSERT INTO public.recurring_invoice_schedule_items (schedule_id, sort_order, description, quantity, unit, unit_price)
       VALUES ($1, 0, 'Hyra', 1, 'st', 8000) RETURNING one_off, one_off_invoice_id`,
      [scheduleId],
    )
    expect(rows[0]).toEqual({ one_off: false, one_off_invoice_id: null })
  })

  it('a template line is never marked as billed', async () => {
    const { scheduleId, invoiceId } = await seed()
    await expect(addLine(scheduleId, 'Hyra', false, invoiceId)).rejects.toThrow(/billed_is_one_off/)
  })

  it('the run takes each waiting line once', async () => {
    const { scheduleId, invoiceId } = await seed()
    const { rows } = await addLine(scheduleId, 'Nyckel', true)
    const take = () =>
      getPool().query(
        `UPDATE public.recurring_invoice_schedule_items SET one_off_invoice_id = $1
          WHERE schedule_id = $2 AND id = ANY($3::uuid[]) AND one_off_invoice_id IS NULL RETURNING id`,
        [invoiceId, scheduleId, [rows[0]!.id]],
      )
    expect((await take()).rowCount).toBe(1)
    expect((await take()).rowCount).toBe(0)
  })

  // What applyRecurringScheduleUpdate relies on: its DELETE answers which lines
  // it removed, and one the run took a moment before is not among them.
  it('an edit that meets the run does not remove the line the run took', async () => {
    const { scheduleId, invoiceId } = await seed()
    const { rows } = await addLine(scheduleId, 'Nyckel', true)
    const run = await getPool().connect()
    const edit = await getPool().connect()
    try {
      await run.query('BEGIN')
      await run.query(`UPDATE public.recurring_invoice_schedule_items SET one_off_invoice_id = $1 WHERE id = $2`, [
        invoiceId,
        rows[0]!.id,
      ])
      // Waits for the run, whose line it saw as waiting.
      const removal = edit.query(
        `DELETE FROM public.recurring_invoice_schedule_items
          WHERE schedule_id = $1 AND one_off_invoice_id IS NULL AND one_off RETURNING *`,
        [scheduleId],
      )
      await run.query('COMMIT')
      expect((await removal).rows).toEqual([])
    } finally {
      run.release()
      edit.release()
    }
  })

  it('deleting the draft that had it makes it wait for the next invoice again', async () => {
    const { scheduleId, invoiceId, companyId } = await seed()
    const { rows } = await addLine(scheduleId, 'Nyckel', true, invoiceId)
    await getPool().query(`DELETE FROM public.invoices WHERE id = $1 AND company_id = $2`, [invoiceId, companyId])
    const { rows: after } = await getPool().query(
      `SELECT one_off, one_off_invoice_id FROM public.recurring_invoice_schedule_items WHERE id = $1`,
      [rows[0]!.id],
    )
    expect(after[0]).toEqual({ one_off: true, one_off_invoice_id: null })
  })

  // The member session is what removing a numbered draft in the app runs as.
  it('so does cancelling a numbered one, as the member who cancels it', async () => {
    const { scheduleId, invoiceId, userId } = await seed()
    await getPool().query(`UPDATE public.invoices SET invoice_number = 'F-77' WHERE id = $1`, [invoiceId])
    const { rows } = await addLine(scheduleId, 'Nyckel', true, invoiceId)
    const after = await withUserContext(userId, async (client) => {
      const cancelled = await client.query(
        `UPDATE public.invoices SET status = 'cancelled' WHERE id = $1 AND status = 'draft'`,
        [invoiceId],
      )
      expect(cancelled.rowCount).toBe(1)
      const { rows: lines } = await client.query<{ one_off_invoice_id: string | null }>(
        `SELECT one_off_invoice_id FROM public.recurring_invoice_schedule_items WHERE id = $1`,
        [rows[0]!.id],
      )
      return lines
    })
    expect(after).toEqual([{ one_off_invoice_id: null }])
  })
})
