import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeCustomer, type TableMockResult } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import { createLogger } from '@/lib/logger'
import { applyRecurringScheduleUpdate } from '../apply-recurring-schedule-update'
import { splitScheduleLines, withTemplateItems } from '../recurring-schedule-items'
import { runRecurringSchedule } from '../recurring-schedule-run'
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

describe('runRecurringSchedule', () => {
  const customer = makeCustomer({ id: 'cust-1', language: 'sv' })

  /** A run that read the schedule with `read`, and finds `stored` once it has claimed it. */
  async function run(read: unknown[], stored: TableMockResult) {
    const mock = createTableMockSupabase({
      [SCHEDULES]: { data: [{ id: 'sched-1' }] },
      [ITEMS]: (calls) => (calls.some((c) => c.method === 'update') ? { data: [{ id: 'key' }] } : stored),
      customers: { data: customer },
      company_settings: { data: { vat_registered: true, accounting_method: 'accrual' } },
      invoices: { data: { id: 'inv-1', invoice_number: null, document_type: 'invoice', customer, items: [] } },
      invoice_items: { data: null },
    })
    const { supabase } = mock
    const schedule = {
      id: 'sched-1',
      company_id: 'company-1',
      user_id: 'user-1',
      customer_id: 'cust-1',
      name: 'Hyra',
      day_of_month: 5,
      interval_months: 1,
      payment_terms_days: 30,
      currency: 'SEK',
      notes: null,
      period_start: null,
      end_date: null,
      auto_send: false,
      status: 'active',
      next_run_date: '2026-10-05',
      last_run_at: null,
      last_run_warning: null,
      generated_count: 0,
      items: read,
    } as unknown as Parameters<typeof runRecurringSchedule>[1]
    const outcome = await runRecurringSchedule(supabase as unknown as SupabaseClient, schedule, {
      now: new Date('2026-10-05T06:30:00Z'),
      suppressAutoSend: true,
      givenBackWarning: (reason) => `Misslyckades: ${reason}`,
      log: createLogger('test'),
    }).catch((err: Error) => err)
    return { mock, outcome }
  }

  it.each([
    ['one was added', [RENT], [RENT, KEY]],
    ['one was replaced', [RENT, KEY], [RENT, line('key-2', { unit_price: 400, one_off: true })]],
    ['the only one was removed', [RENT, KEY], [RENT]],
  ])('bills nothing, and gives the run back, when %s after the schedule was read', async (_case, read, stored) => {
    const { mock, outcome } = await run(read, { data: stored })
    expect(outcome).toMatchObject({ message: 'schemats engångsrader ändrades när körningen startade' })
    expect(mock.tables()).not.toContain('invoices')
    expect(mock.payloads(SCHEDULES, 'update').at(-1)).toEqual({
      last_run_at: null,
      last_run_warning: 'Misslyckades: schemats engångsrader ändrades när körningen startade',
    })
  })

  it('so it does when the lines cannot be read', async () => {
    const { mock, outcome } = await run([RENT], { data: null, error: { message: 'timeout' } })
    expect(outcome).toMatchObject({ message: expect.stringMatching(/lines: timeout/) })
    expect(mock.tables()).not.toContain('invoices')
  })

  it.each([
    ['the same ones wait', [RENT, KEY, BILLED], [BILLED, KEY, RENT]],
    ['none does, and the columns do not exist yet', [{ ...RENT, one_off: undefined }], [{ id: 'rent', sort_order: 0 }]],
  ])('bills as ever when %s', async (_case, read, stored) => {
    const { mock, outcome } = await run(read, { data: stored })
    expect(outcome).toMatchObject({ claimed: true, result: { invoiceId: 'inv-1' } })
    expect(mock.payloads('invoices', 'insert')).toHaveLength(1)
  })
})

describe('applyRecurringScheduleUpdate: the template and the one-off lines are two sets', () => {
  const SWAP = 'rpc:replace_recurring_one_off_lines'
  const item = (description: string) => ({ description, quantity: 1, unit: 'st', unit_price: 500 })

  /**
   * A schedule whose template DELETE answers each of `removals` in turn, and
   * its INSERT each of `saved`, and whose swap answers `swap`.
   */
  function db({
    removals = [],
    saved = [],
    swap = { data: true },
  }: {
    removals?: TableMockResult[]
    saved?: TableMockResult[]
    swap?: TableMockResult
  }) {
    const [removes, saves] = [[...removals], [...saved]]
    return createTableMockSupabase({
      [SCHEDULES]: (calls) => ({
        data: calls.some((c) => c.method === 'update')
          ? [{ id: 'sched-1' }]
          : { id: 'sched-1', company_id: 'company-1', name: 'Hyra' },
      }),
      [ITEMS]: (calls) =>
        calls.some((c) => c.method === 'insert') ? (saves.shift() ?? { data: null }) : (removes.shift() ?? { data: [] }),
      [SWAP]: swap,
    })
  }

  const apply = (
    mock: ReturnType<typeof db>,
    sets: {
      fields?: Record<string, unknown>
      items?: ReturnType<typeof item>[]
      oneOff?: { items: ReturnType<typeof item>[]; replaces: string[]; billed: string[]; lastRunAt: string | null }
    },
  ) =>
    applyRecurringScheduleUpdate(mock.supabase as unknown as SupabaseClient, {
      scheduleId: 'sched-1',
      companyId: 'company-1',
      fields: {},
      log: { error: vi.fn() },
      ...sets,
    })

  const inserts = (mock: ReturnType<typeof db>) => mock.payloads(ITEMS, 'insert') as Array<Array<Record<string, unknown>>>
  const LAST_RUN_AT = '2026-11-25T07:00:01.123+00:00'
  const KEY_EDIT = { items: [item('Nyckel')], replaces: ['key'], billed: ['billed'], lastRunAt: LAST_RUN_AT }

  it('the database swaps one-off lines, from the lines and the run the edit was made from, and saves the header with them', async () => {
    const mock = db({})
    expect(await apply(mock, { fields: { name: 'Ny hyra' }, oneOff: KEY_EDIT })).toEqual({ ok: true })
    expect(mock.payloads(SWAP, 'rpc')).toEqual([
      {
        p_company_id: 'company-1',
        p_schedule_id: 'sched-1',
        p_last_run_at: LAST_RUN_AT,
        p_waiting: ['key'],
        p_billed: ['billed'],
        p_lines: [expect.objectContaining({ description: 'Nyckel', unit_price: 500 })],
        p_template: null,
        p_fields: { name: 'Ny hyra' },
      },
    ])
    expect(mock.tables()).not.toContain(ITEMS)
    expect(mock.payloads(SCHEDULES, 'update')).toEqual([])
  })

  it('a template edit removes template lines alone, and swaps nothing', async () => {
    const mock = db({ removals: [{ data: [RENT] }] })
    expect(await apply(mock, { items: [item('Ny hyra')] })).toEqual({ ok: true })
    expect(mock.findCalls(ITEMS, 'eq')).toEqual([['schedule_id', 'sched-1'], ['one_off', false]])
    // Named on no row: a template saves before the column exists.
    expect(inserts(mock)[0].map((row) => [row.description, 'one_off' in row])).toEqual([['Ny hyra', false]])
    expect(mock.payloads(SWAP, 'rpc')).toEqual([])
  })

  it('a template edit is saved before the columns exist', async () => {
    const error = { code: '42703', message: 'column one_off does not exist' }
    const mock = db({ removals: [{ data: null, error }, { data: [RENT] }] })
    expect(await apply(mock, { items: [item('Ny hyra')] })).toEqual({ ok: true })
    expect(mock.findCalls(ITEMS, 'delete')).toHaveLength(2)
    // Only the first attempt filtered on it.
    expect(mock.findCalls(ITEMS, 'eq').filter(([column]) => column === 'one_off')).toHaveLength(1)
  })

  it('both sets and the header at once are one write, so no half of them is ever saved', async () => {
    const mock = db({})
    const edit = { fields: { period_start: '2027-01-01' }, items: [item('Ny hyra')], oneOff: KEY_EDIT }
    expect(await apply(mock, edit)).toEqual({ ok: true })
    expect(mock.payloads(SWAP, 'rpc')).toEqual([
      expect.objectContaining({
        p_lines: [expect.objectContaining({ description: 'Nyckel' })],
        p_template: [expect.objectContaining({ description: 'Ny hyra', sort_order: 0 })],
        p_fields: { period_start: '2027-01-01' },
      }),
    ])
    expect(mock.calls.filter((c) => ['rpc', 'update', 'delete', 'insert'].includes(c.method))).toHaveLength(1)
  })

  it('writes nothing when other one-off lines wait than the edit was made from, so there is nothing to undo', async () => {
    const mock = db({ swap: { data: false } })
    const result = await apply(mock, { fields: { name: 'Ny hyra' }, items: [item('Ny hyra')], oneOff: KEY_EDIT })
    expect(result).toMatchObject({ ok: false, stage: 'one_off_changed', itemsRestored: true, headerRestored: true })
    expect(mock.tables()).not.toContain(ITEMS)
    expect(mock.payloads(SCHEDULES, 'update')).toEqual([])
  })

  it.each([
    ['refused by the database', '23514', true],
    ['not found before the migration', 'PGRST202', true],
    ['whose answer was lost', '', false],
    ['whose answer was lost at COMMIT', 'PGRST001', false],
  ])('a swap %s is reported, as partly saved only when it may have landed', async (_case, code, itemsRestored) => {
    const error = { code, message: 'boom' }
    const mock = db({ swap: { data: null, error } })
    const edit = { fields: { name: 'Ny hyra' }, items: [item('Ny hyra')], oneOff: KEY_EDIT }
    expect(await apply(mock, edit)).toEqual({ ok: false, stage: 'one_off_swap', error, itemsRestored, headerRestored: itemsRestored })
    expect(mock.tables()).not.toContain(ITEMS)
    expect(mock.payloads(SCHEDULES, 'update')).toEqual([])
  })
})
