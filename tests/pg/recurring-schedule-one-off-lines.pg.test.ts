import { describe, it, expect, vi } from 'vitest'
import type { PoolClient } from 'pg'
import { toRecurringScheduleItemRow } from '@/lib/invoices/recurring-schedule-items'
import { getPool, withUserContext } from './setup'
import { seedCompany } from './fixtures'

// pg-real coverage for migration 20261211010217: a schedule line for the next
// invoice only names the invoice that billed it, and waits again when that
// invoice is deleted as a draft (ON DELETE SET NULL) or, numbered, makulerad
// (release_one_off_lines_on_invoice_cancel). An edit swaps the waiting ones in
// one transaction (replace_recurring_one_off_lines).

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

describe('replace_recurring_one_off_lines', () => {
  type Client = Pick<PoolClient, 'query'>

  /** A line as the app sends it. */
  const given = (description: string) =>
    toRecurringScheduleItemRow('00000000-0000-4000-8000-000000000000', { description, quantity: 1.5, unit: 'st', unit_price: 400.25 }, 3)

  const swap = async (
    client: Client,
    edit: {
      companyId: string
      scheduleId: string
      lastRunAt?: string | null
      waiting: string[]
      billed?: string[]
      lines: unknown[]
      template?: unknown[]
      fields?: Record<string, unknown>
    },
  ) => {
    const { rows } = await client.query<{ swapped: boolean }>(
      `SELECT public.replace_recurring_one_off_lines($1, $2, $3::timestamptz, $4::uuid[], $5::uuid[], $6::jsonb, $7::jsonb, $8::jsonb) AS swapped`,
      [
        edit.companyId,
        edit.scheduleId,
        edit.lastRunAt ?? null,
        edit.waiting,
        edit.billed ?? [],
        JSON.stringify(edit.lines),
        edit.template ? JSON.stringify(edit.template) : null,
        JSON.stringify(edit.fields ?? {}),
      ],
    )
    return rows[0]!.swapped
  }

  const header = async (scheduleId: string) => {
    const { rows } = await getPool().query<Record<string, unknown>>(
      `SELECT name, day_of_month, auto_send, notes, default_dimensions, next_run_date::text AS next_run_date, payment_terms_days
         FROM public.recurring_invoice_schedules WHERE id = $1`,
      [scheduleId],
    )
    return rows[0]!
  }

  /** The run's takeOneOffLines. */
  const take = (client: Client, scheduleId: string, invoiceId: string, ids: string[]) =>
    client.query<{ id: string }>(
      `UPDATE public.recurring_invoice_schedule_items SET one_off_invoice_id = $1
        WHERE schedule_id = $2 AND id = ANY($3::uuid[]) AND one_off_invoice_id IS NULL RETURNING id`,
      [invoiceId, scheduleId, ids],
    )

  const oneOffLines = async (scheduleId: string) => {
    const { rows } = await getPool().query<{ id: string; description: string; one_off_invoice_id: string | null }>(
      `SELECT id, description, one_off_invoice_id FROM public.recurring_invoice_schedule_items
        WHERE schedule_id = $1 AND one_off ORDER BY description`,
      [scheduleId],
    )
    return rows
  }

  /** `second` is sent while `first` is not yet committed, and is answered after it is. */
  async function meeting<T>(first: (client: PoolClient) => Promise<unknown>, second: (client: PoolClient) => Promise<T>): Promise<T> {
    const a = await getPool().connect()
    const b = await getPool().connect()
    let settled: Promise<unknown> = Promise.resolve()
    try {
      const { rows } = await b.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      await a.query('BEGIN')
      await first(a)
      const answer = second(b)
      // Seen at once: one that fails before it waits is the test's to tell, not an unhandled rejection.
      settled = Promise.allSettled([answer])
      await vi.waitFor(async () => {
        const blocked = await getPool().query(`SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`, [
          rows[0]!.pid,
        ])
        expect(blocked.rowCount).toBe(1)
      })
      await a.query('COMMIT')
      return await answer
    } finally {
      await a.query('ROLLBACK').catch(() => {})
      await settled
      a.release()
      b.release()
    }
  }

  it('swaps the waiting lines alone, and stores each as the app wrote it', async () => {
    const { companyId, scheduleId, invoiceId } = await seed()
    await addLine(scheduleId, 'Hyra', false)
    const billed = (await addLine(scheduleId, 'Fakturerad', true, invoiceId)).rows[0]!.id
    const waiting = (await addLine(scheduleId, 'Nyckel', true)).rows[0]!.id

    expect(await swap(getPool(), { companyId, scheduleId, waiting: [waiting], billed: [billed], lines: [given('Deposition')] })).toBe(true)

    const { rows } = await getPool().query<{ description: string }>(
      `SELECT schedule_id, sort_order, line_type, description, quantity::float8 AS quantity, unit, unit_price::float8 AS unit_price,
              vat_rate, dimensions, article_id, accrue_to_period, one_off, one_off_invoice_id
         FROM public.recurring_invoice_schedule_items WHERE schedule_id = $1 ORDER BY description`,
      [scheduleId],
    )
    expect(rows.map((row) => row.description)).toEqual(['Deposition', 'Fakturerad', 'Hyra'])
    expect(rows[0]).toEqual({ ...given('Deposition'), schedule_id: scheduleId, one_off: true, one_off_invoice_id: null })
  })

  it('an empty list takes the waiting ones off', async () => {
    const { companyId, scheduleId } = await seed()
    const waiting = (await addLine(scheduleId, 'Nyckel', true)).rows[0]!.id
    expect(await swap(getPool(), { companyId, scheduleId, waiting: [waiting], lines: [] })).toBe(true)
    expect(await oneOffLines(scheduleId)).toEqual([])
  })

  it('saves the fields of the schedule with the lines, and those alone', async () => {
    const { companyId, scheduleId } = await seed()
    const before = await header(scheduleId)
    const fields = { name: "Hyra 'ny'", auto_send: true, notes: null, default_dimensions: { '1': 'A' }, next_run_date: '2027-02-01' }
    expect(await swap(getPool(), { companyId, scheduleId, waiting: [], lines: [given('Nyckel')], fields })).toBe(true)
    expect(await header(scheduleId)).toEqual({ ...before, ...fields })
  })

  it('saves the template with them when it is given one, and a line it does not accept saves nothing', async () => {
    const { companyId, scheduleId, invoiceId } = await seed()
    await addLine(scheduleId, 'Hyra', false)
    await addLine(scheduleId, 'Parkering', false)
    const billed = (await addLine(scheduleId, 'Fakturerad', true, invoiceId)).rows[0]!.id
    const edit = { companyId, scheduleId, waiting: [], billed: [billed], lines: [given('Deposition')], fields: { period_start: '2027-01-01' } }
    const lines = async () => {
      const { rows } = await getPool().query<{ description: string; one_off: boolean }>(
        `SELECT description, one_off FROM public.recurring_invoice_schedule_items WHERE schedule_id = $1 ORDER BY one_off, description`,
        [scheduleId],
      )
      return rows.map((row) => [row.description, row.one_off])
    }

    const refused = { ...given('Ny hyra'), quantity: 0 }
    await expect(swap(getPool(), { ...edit, template: [refused] })).rejects.toThrow(/violates check constraint/)
    expect(await lines()).toEqual([['Hyra', false], ['Parkering', false], ['Fakturerad', true]])
    const { rows } = await getPool().query(`SELECT period_start FROM public.recurring_invoice_schedules WHERE id = $1`, [scheduleId])
    expect(rows).toEqual([{ period_start: null }])

    expect(await swap(getPool(), { ...edit, template: [given('Ny hyra')] })).toBe(true)
    expect(await lines()).toEqual([['Ny hyra', false], ['Deposition', true], ['Fakturerad', true]])
  })

  it('a field the schedule does not accept saves nothing, lines included', async () => {
    const { companyId, scheduleId } = await seed()
    for (const fields of [{ day_of_month: 99 }, { no_such_field: 1 }, { 'name = null --': 'x' }]) {
      await expect(swap(getPool(), { companyId, scheduleId, waiting: [], lines: [given('Nyckel')], fields })).rejects.toThrow()
    }
    expect(await oneOffLines(scheduleId)).toEqual([])
  })

  it.each([
    { since: 'a line was added', isBilled: false, knew: 'nothing' },
    { since: 'a run billed the line', isBilled: true, knew: 'waiting' },
    { since: 'a line was added and billed', isBilled: true, knew: 'nothing' },
    { since: 'the invoice of a billed line was removed', isBilled: false, knew: 'billed' },
  ])('swaps nothing when $since after the edit read them', async ({ isBilled, knew }) => {
    const { companyId, scheduleId, invoiceId } = await seed()
    const { id } = (await addLine(scheduleId, 'Nyckel', true, isBilled ? invoiceId : null)).rows[0]!
    const edit = {
      companyId,
      scheduleId,
      waiting: knew === 'waiting' ? [id] : [],
      billed: knew === 'billed' ? [id] : [],
      lines: [given('Deposition')],
      fields: { name: 'Ny hyra' },
    }
    expect(await swap(getPool(), edit)).toBe(false)
    expect(await header(scheduleId)).toMatchObject({ name: 'Hyra' })
    expect((await oneOffLines(scheduleId)).map((row) => row.id)).toEqual([id])
  })

  it.each([
    { read: null, now: null, saved: true },
    { read: '2027-01-01 06:00:00.123456+00', now: '2027-01-01 06:00:00.123456+00', saved: true },
    { read: null, now: '2027-01-01 06:00:00+00', saved: false },
    { read: '2027-01-01 06:00:00+00', now: '2027-02-01 06:00:00+00', saved: false },
  ])('an edit that read the last run as $read, when it is $now: saved $saved', async ({ read, now, saved }) => {
    const { companyId, scheduleId } = await seed()
    await getPool().query(`UPDATE public.recurring_invoice_schedules SET last_run_at = $2 WHERE id = $1`, [scheduleId, now])
    const edit = { companyId, scheduleId, lastRunAt: read, waiting: [], lines: [given('Nyckel')], fields: { name: 'Ny hyra' } }
    expect(await swap(getPool(), edit)).toBe(saved)
    expect(await oneOffLines(scheduleId)).toHaveLength(saved ? 1 : 0)
    expect(await header(scheduleId)).toMatchObject({ name: saved ? 'Ny hyra' : 'Hyra' })
  })

  it('finds no schedule of another company', async () => {
    const { scheduleId } = await seed()
    const { companyId } = await seed()
    const edit = { companyId, scheduleId, waiting: [], lines: [given('Nyckel')], fields: { name: 'Ny hyra' } }
    await expect(swap(getPool(), edit)).rejects.toThrow(/not found/)
    expect(await oneOffLines(scheduleId)).toEqual([])
  })

  it('a member saves their own company\'s lines, and no other\'s', async () => {
    const own = await seed()
    const other = await seed()
    await withUserContext(own.userId, async (client) => {
      expect(await swap(client, { ...own, waiting: [], lines: [given('Nyckel')] })).toBe(true)
      await expect(swap(client, { ...other, waiting: [], lines: [given('Nyckel')] })).rejects.toThrow(/not found/)
    })
  })

  it('of two edits made at the same moment, when no line waited, one is saved', async () => {
    const { companyId, scheduleId } = await seed()
    const edit = (description: string) => (client: PoolClient) =>
      swap(client, { companyId, scheduleId, waiting: [], lines: [given(description)] })
    expect(await meeting(edit('Den ena'), edit('Den andra'))).toBe(false)
    expect((await oneOffLines(scheduleId)).map((row) => row.description)).toEqual(['Den ena'])
  })

  it('an edit that meets the run leaves the line the run took', async () => {
    const { companyId, scheduleId, invoiceId } = await seed()
    const { id } = (await addLine(scheduleId, 'Nyckel', true)).rows[0]!
    const saved = await meeting(
      (run) => take(run, scheduleId, invoiceId, [id]),
      (edit) => swap(edit, { companyId, scheduleId, waiting: [id], lines: [given('Nyckel')] }),
    )
    expect(saved).toBe(false)
    expect(await oneOffLines(scheduleId)).toEqual([{ id, description: 'Nyckel', one_off_invoice_id: invoiceId }])
  })

  it('an edit that meets a run with no waiting line to take is not saved either: that invoice is without its lines', async () => {
    const { companyId, scheduleId, invoiceId } = await seed()
    const saved = await meeting(
      // The run's record (lib/invoices/recurring-schedule-run.ts).
      (run) =>
        run.query(
          `UPDATE public.recurring_invoice_schedules
              SET last_run_at = now(), last_invoice_id = $2, generated_count = generated_count + 1 WHERE id = $1`,
          [scheduleId, invoiceId],
        ),
      (edit) => swap(edit, { companyId, scheduleId, waiting: [], lines: [given('Nyckel')] }),
    )
    expect(saved).toBe(false)
    expect(await oneOffLines(scheduleId)).toEqual([])
  })

  it('a run that meets an edit takes no line the edit removed, so its draft is removed', async () => {
    const { companyId, scheduleId, invoiceId } = await seed()
    const { id } = (await addLine(scheduleId, 'Nyckel', true)).rows[0]!
    const taken = await meeting(
      (edit) => swap(edit, { companyId, scheduleId, waiting: [id], lines: [given('Deposition')] }),
      (run) => take(run, scheduleId, invoiceId, [id]),
    )
    expect(taken.rows).toEqual([])
    expect((await oneOffLines(scheduleId)).map((row) => [row.description, row.one_off_invoice_id])).toEqual([['Deposition', null]])
  })
})
