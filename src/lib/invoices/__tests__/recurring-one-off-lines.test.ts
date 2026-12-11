import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeCustomer, type TableMockResult } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import { applyRecurringScheduleUpdate } from '../apply-recurring-schedule-update'
import { splitScheduleLines, withTemplateItems } from '../recurring-schedule-items'
import { executeRecurringSchedule } from '../recurring-schedule-service'

/**
 * A recurring schedule's one-off lines: on its next invoice and no other.
 * The run bills them after the template's lines and names its invoice on
 * them; an edit replaces the template and the one-off lines as two sets. (A
 * draft removed before it was issued frees them in the database:
 * tests/pg/recurring-schedule-one-off-lines.pg.test.ts.)
 */

const SCHEDULES = 'recurring_invoice_schedules'
const ITEMS = 'recurring_invoice_schedule_items'

const line = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  schedule_id: 'sched-1',
  sort_order: 0,
  line_type: 'product',
  description: id,
  quantity: 1,
  unit: 'st',
  unit_price: 1000,
  vat_rate: 25,
  dimensions: {},
  article_id: null,
  one_off: false,
  one_off_invoice_id: null,
  ...overrides,
})

const RENT = line('rent', { unit_price: 8000, vat_rate: 25 })
const KEY = line('key', { unit_price: 400, one_off: true })
const DEPOSIT_TEXT = line('note', { line_type: 'text', quantity: 0, unit: '', unit_price: 0, vat_rate: null, sort_order: 1, one_off: true })
const BILLED = line('billed', { unit_price: 999, one_off: true, one_off_invoice_id: 'inv-0' })

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('splitScheduleLines', () => {
  it('puts each line where the next invoice looks for it, and a billed one nowhere', () => {
    const { template, oneOff } = splitScheduleLines([DEPOSIT_TEXT, BILLED, KEY, RENT])
    expect(template.map((row) => row.id)).toEqual(['rent'])
    expect(oneOff.map((row) => row.id)).toEqual(['key', 'note'])
  })

  it('reads every line as a template line while the columns are not migrated', () => {
    const stored = [{ id: 'b', sort_order: 1 }, { id: 'a', sort_order: 0 }]
    const { template, oneOff } = splitScheduleLines(stored)
    expect(template.map((row) => row.id)).toEqual(['a', 'b'])
    expect(oneOff).toEqual([])
  })

  it('shows the app a schedule whose items are the template its editor saves back', () => {
    const shown = withTemplateItems({ id: 'sched-1', items: [KEY, RENT, BILLED] })
    expect(shown.items).toEqual([RENT])
    expect(shown.one_off_items).toEqual([KEY])
  })
})

describe('executeRecurringSchedule', () => {
  const customer = makeCustomer({ id: 'cust-1', language: 'sv' })

  const schedule = (items: unknown[], periodStart: string | null = null) =>
    ({
      id: 'sched-1',
      company_id: 'company-1',
      user_id: 'user-1',
      customer_id: 'cust-1',
      name: 'Hyra',
      day_of_month: 5,
      interval_months: 1,
      send_hour: 8,
      payment_terms_days: 30,
      currency: 'SEK',
      your_reference: null,
      our_reference: null,
      notes: null,
      period_start: periodStart,
      auto_send: false,
      status: 'active',
      next_run_date: '2026-10-05',
      last_run_at: null,
      last_invoice_id: null,
      last_run_warning: null,
      generated_count: 0,
      items,
    }) as unknown as Parameters<typeof executeRecurringSchedule>[1]

  function db(taken: TableMockResult) {
    return createTableMockSupabase({
      customers: { data: customer },
      company_settings: { data: { vat_registered: true, accounting_method: 'accrual' } },
      invoices: (calls) => {
        const removal = calls.some((c) => c.method === 'delete')
        if (removal) return { data: [{ id: 'inv-1' }] }
        return { data: { id: 'inv-1', invoice_number: null, document_type: 'invoice', customer, items: [] } }
      },
      invoice_items: { data: null },
      [ITEMS]: taken,
    })
  }

  const run = (mock: ReturnType<typeof db>, items: unknown[], periodStart?: string) =>
    executeRecurringSchedule(mock.supabase as unknown as SupabaseClient, schedule(items, periodStart), new Date('2026-10-05T06:30:00Z'), {
      suppressAutoSend: true,
    })

  it('bills the one-off lines after the template, in the totals, and names the invoice on them', async () => {
    const mock = db({ data: [{ id: 'key' }, { id: 'note' }] })

    const result = await run(mock, [KEY, DEPOSIT_TEXT, BILLED, RENT])

    expect(result.invoiceId).toBe('inv-1')
    const [rows] = mock.payloads('invoice_items', 'insert') as Array<Array<Record<string, unknown>>>
    expect(rows.map((row) => [row.description, row.sort_order])).toEqual([['rent', 0], ['key', 1], ['note', 2]])
    const [header] = mock.payloads('invoices', 'insert') as Array<Record<string, unknown>>
    expect(header).toMatchObject({ subtotal: 8400, vat_amount: 2100, total: 10500 })
    // Only the waiting ones, and each only while no other invoice has it.
    expect(mock.payloads(ITEMS, 'update')).toEqual([{ one_off_invoice_id: 'inv-1' }])
    expect(mock.findCalls(ITEMS, 'in')).toEqual([['id', ['key', 'note']]])
    expect(mock.findCalls(ITEMS, 'is')).toEqual([['one_off_invoice_id', null]])
  })

  it('periodiserar a one-off line that asks for it to the period its invoice covers', async () => {
    const mock = db({ data: [{ id: 'key' }] })

    await run(mock, [RENT, { ...KEY, accrue_to_period: true }], '2026-11-01')

    const [rows] = mock.payloads('invoice_items', 'insert') as Array<Array<Record<string, unknown>>>
    expect(rows.map((row) => [row.description, row.accrual_period_start, row.accrual_period_end])).toEqual([
      ['rent', null, null],
      ['key', '2026-11-01', '2026-11-30'],
    ])
  })

  it('touches no schedule line when none is one-off, so a run needs no new column', async () => {
    const mock = db({ data: [] })
    await run(mock, [RENT])
    expect(mock.calls.some((c) => c.table === ITEMS)).toBe(false)
  })

  it('bills nothing when the template has no line to bill: the one-off lines alone are not the invoice', async () => {
    const mock = db({ data: [] })
    await expect(run(mock, [KEY])).rejects.toThrow(/no billable items/)
    expect(mock.payloads('invoices', 'insert')).toEqual([])
  })

  it.each([
    ['one was removed or billed by another run meanwhile', { data: [{ id: 'key' }] }],
    ['the write fails', { data: null, error: { message: 'connection reset' } }],
  ])('creates no invoice when the lines cannot be taken: %s', async (_case, taken) => {
    const mock = db(taken as TableMockResult)

    await expect(run(mock, [RENT, KEY, DEPOSIT_TEXT])).rejects.toThrow(/one-off lines/)

    expect(mock.payloads('invoice_items', 'insert')).toEqual([])
    expect(mock.calls).toContainEqual(expect.objectContaining({ table: 'invoices', method: 'delete' }))
  })
})

describe('applyRecurringScheduleUpdate: the template and the one-off lines are two sets', () => {
  const item = (description: string) => ({ description, quantity: 1, unit: 'st', unit_price: 500 })

  /**
   * A schedule whose DELETE answers each of `removals` in turn, and whose
   * INSERT each of `answers`; `waiting` are the lines read after the insert.
   */
  function db(removals: TableMockResult[], answers: TableMockResult[] = [], waiting: TableMockResult = { data: [] }) {
    const [removed, inserted] = [[...removals], [...answers]]
    return createTableMockSupabase({
      [SCHEDULES]: { data: { id: 'sched-1', company_id: 'company-1' } },
      [ITEMS]: (calls) => {
        if (calls.some((c) => c.method === 'insert')) return inserted.shift() ?? { data: null }
        if (!calls.some((c) => c.method === 'delete')) return waiting
        return removed.shift() ?? { data: [] }
      },
    })
  }

  const apply = (
    mock: ReturnType<typeof db>,
    { oneOff, ...sets }: { items?: ReturnType<typeof item>[]; oneOff?: { items: ReturnType<typeof item>[]; replaces: string[]; billed?: string[] } },
  ) =>
    applyRecurringScheduleUpdate(mock.supabase as unknown as SupabaseClient, {
      scheduleId: 'sched-1',
      companyId: 'company-1',
      fields: {},
      log: { error: vi.fn() },
      ...sets,
      ...(oneOff ? { oneOff: { billed: [], ...oneOff } } : {}),
    })

  /** The filters the DELETEs carried before the insert, besides the schedule itself. */
  const removedWhere = (mock: ReturnType<typeof db>) => {
    const insert = mock.calls.findIndex((c) => c.method === 'insert')
    const filters = mock.calls.slice(0, insert).filter((c) => c.table === ITEMS && c.args[0] !== 'schedule_id')
    return ['is', 'eq'].flatMap((method) => filters.filter((c) => c.method === method).map((c) => c.args))
  }
  const NOT_BILLED = ['one_off_invoice_id', null]
  const inserts = (mock: ReturnType<typeof db>) => mock.payloads(ITEMS, 'insert') as Array<Array<Record<string, unknown>>>

  it('a first one-off line is added beside the template', async () => {
    const mock = db([{ data: [] }])
    expect(await apply(mock, { oneOff: { items: [item('Nyckel')], replaces: [] } })).toEqual({ ok: true })
    expect(removedWhere(mock)).toEqual([NOT_BILLED, ['one_off', true]])
    expect(inserts(mock)).toEqual([[expect.objectContaining({ description: 'Nyckel', one_off: true })]])
  })

  it('a template edit removes template lines alone, so a one-off line added while it is saved stays', async () => {
    const mock = db([{ data: [RENT] }])
    expect(await apply(mock, { items: [item('Ny hyra')] })).toEqual({ ok: true })
    expect(removedWhere(mock)).toEqual([NOT_BILLED, ['one_off', false]])
    // Named on no row: a template saves before the column exists.
    expect(inserts(mock)[0].map((row) => [row.description, 'one_off' in row])).toEqual([['Ny hyra', false]])
  })

  it('a template edit is saved before the columns exist', async () => {
    const mock = db([{ data: null, error: { code: '42703', message: 'column one_off_invoice_id does not exist' } }, { data: [RENT] }])
    expect(await apply(mock, { items: [item('Ny hyra')] })).toEqual({ ok: true })
    expect(mock.findCalls(ITEMS, 'delete')).toHaveLength(2)
    // Only the first attempt filtered on them.
    expect(removedWhere(mock)).toEqual([NOT_BILLED, ['one_off', false]])
  })

  it('an edit of one-off lines before the columns exist removes nothing', async () => {
    const error = { code: '42703', message: 'column one_off_invoice_id does not exist' }
    const mock = db([{ data: null, error }])
    expect(await apply(mock, { oneOff: { items: [item('Nyckel')], replaces: [] } })).toMatchObject({ ok: false, stage: 'items_delete', error })
    expect(mock.findCalls(ITEMS, 'delete')).toHaveLength(1)
    expect(inserts(mock)).toEqual([])
  })

  it('both sets at once name one_off on every row, and keep a line an invoice has billed', async () => {
    const mock = db([{ data: [RENT, KEY] }])
    expect(await apply(mock, { items: [item('Ny hyra')], oneOff: { items: [item('Nyckel')], replaces: ['key'] } })).toEqual({ ok: true })
    expect(removedWhere(mock)).toEqual([NOT_BILLED])
    expect(inserts(mock)[0].map((row) => [row.description, row.one_off])).toEqual([['Ny hyra', false], ['Nyckel', true]])
  })

  it('an empty list takes the waiting ones off and inserts nothing', async () => {
    const mock = db([{ data: [KEY] }])
    expect(await apply(mock, { oneOff: { items: [], replaces: ['key'] } })).toEqual({ ok: true })
    expect(inserts(mock)).toEqual([])
  })

  it.each([
    ['an invoice billed one after the edit read them', [KEY], ['key', 'note']],
    ['an invoice billed the only one', [], ['key']],
    ['another edit put one in its place', [DEPOSIT_TEXT], ['key']],
    ['another edit added one', [KEY, DEPOSIT_TEXT], ['key']],
  ])('saves nothing, and puts back what it removed, when %s', async (_case, removed, replaces) => {
    const mock = db([{ data: [RENT, ...removed] }])
    const result = await apply(mock, { items: [item('Ny hyra')], oneOff: { items: [item('Nyckel')], replaces } })
    expect(result).toMatchObject({ ok: false, stage: 'one_off_changed', itemsRestored: true, headerRestored: true })
    // The removed rows alone: a line that was billed is not a waiting line again.
    expect(inserts(mock).map((rows) => rows.map((row) => row.description))).toEqual([['rent', ...removed.map((row) => row.id)]])
  })

  it.each([
    ['another edit, made at the same moment, saved its own', { data: [{ id: 'other', one_off_invoice_id: null }] }, 'one_off_changed'],
    ['a run has billed what another edit saved', { data: [{ id: 'other', one_off_invoice_id: 'inv-9' }] }, 'one_off_changed'],
    ['the lines waiting cannot be read', { data: null, error: { message: 'boom', code: '57014' } }, 'items_insert'],
  ])('takes its lines back when %s: no line waited for either edit, so both would be billed', async (_case, waiting, stage) => {
    const mock = db([{ data: [] }], [], waiting as TableMockResult)
    const result = await apply(mock, { oneOff: { items: [item('Nyckel')], replaces: [] } })
    expect(result).toMatchObject({ ok: false, stage, itemsRestored: true })
    // The DELETE's filter alone: the read after the insert sees billed lines too.
    expect(mock.findCalls(ITEMS, 'is')).toEqual([NOT_BILLED])
    expect(mock.findCalls(ITEMS, 'in')).toEqual([['id', inserts(mock)[0].map((row) => row.id)]])
    expect(inserts(mock)).toHaveLength(1)
  })

  it('is saved beside a line billed before it was made, until that line waits again', async () => {
    const edit = { oneOff: { items: [item('Nyckel')], replaces: [], billed: ['billed'] } }
    const other = (invoice: string | null) => ({ data: [{ id: 'billed', one_off_invoice_id: invoice }] })
    expect(await apply(db([{ data: [] }], [], other('inv-0')), edit)).toEqual({ ok: true })
    expect(await apply(db([{ data: [] }], [], other(null)), edit)).toMatchObject({ ok: false, stage: 'one_off_changed' })
  })

  it('reports lines it could not put back', async () => {
    const mock = db([{ data: [RENT, KEY] }], [{ data: null, error: { message: 'boom' } }])
    const result = await apply(mock, { items: [item('Ny hyra')], oneOff: { items: [], replaces: [] } })
    expect(result).toMatchObject({ ok: false, stage: 'one_off_changed', itemsRestored: false })
  })

  it('puts back exactly the lines it removed when the new ones cannot be saved', async () => {
    const mock = db([{ data: [KEY] }], [{ data: null, error: { message: 'boom', code: '23514' } }, { data: null }])
    const result = await apply(mock, { oneOff: { items: [item('Nyckel')], replaces: ['key'] } })
    expect(result).toMatchObject({ ok: false, stage: 'items_insert', itemsRestored: true })
    expect(inserts(mock)[1].map((row) => [row.description, row.one_off_invoice_id, 'id' in row])).toEqual([['key', null, false]])
  })
})
