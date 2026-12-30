/**
 * deadlines.list and deadlines.complete (crm#1848): an agent could only close
 * a moms or AGI deadline, by recording the filing; every other deadline was a
 * tick in the dashboard, and no read listed them. The rule itself is tested
 * in lib/deadlines/__tests__/completion.test.ts; here the contract of the two
 * doors and what they hand an agent, and the moms deadline rule
 * completeDeadline hands in for every door.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { completeDeadline, deadlinesComplete, deadlinesCreate, deadlinesDelete, deadlinesList } from '../deadlines'
import type { OperationContext } from '../types'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const DEADLINE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const OPEN_ROW = {
  id: DEADLINE_ID,
  company_id: COMPANY_ID,
  title: 'Skicka underlag till revisorn',
  due_date: '2026-11-20',
  due_time: null,
  deadline_type: 'other',
  priority: 'normal',
  is_completed: false,
  completed_at: null,
  notes: null,
  tax_deadline_type: null,
  tax_period: null,
  source: 'user',
  status: 'upcoming',
  dismissed_at: null,
}

function setup() {
  const mock = createQueuedMockSupabase()
  const ctx: OperationContext = {
    supabase: mock.supabase as never,
    companyId: COMPANY_ID,
    userId: 'user-1',
    log: createLogger('test'),
  }
  return { ...mock, ctx }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-13T10:00:00Z'))
})

describe('deadlines.complete: contract', () => {
  it('is a low-risk bookkeeping:write that stages over MCP as complete_deadline, behind search, with a v1 door', () => {
    expect(deadlinesComplete.kind).toBe('write')
    expect(deadlinesComplete.scope).toBe('bookkeeping:write')
    expect(deadlinesComplete.risk).toBe('low')
    expect(deadlinesComplete.http).toEqual({
      method: 'POST',
      path: '/api/v1/companies/:companyId/deadlines/:id/complete',
      pathParams: { id: 'deadline_id' },
    })
    expect(deadlinesComplete.mcp?.name).toBe('gnubok_complete_deadline')
    expect(deadlinesComplete.mcp?.visibility ?? 'search').toBe('search')
    expect(deadlinesComplete.mcp?.stage?.pendingType).toBe('complete_deadline')
  })

  it('titles the approval by direction and by the deadline the preview names', () => {
    const title = deadlinesComplete.mcp!.stage!.title
    const preview = { title: 'Skicka underlag till revisorn' }
    expect(title({ deadline_id: DEADLINE_ID, is_completed: true }, preview).text).toBe(
      'Klarmarkera deadline: Skicka underlag till revisorn',
    )
    expect(title({ deadline_id: DEADLINE_ID, is_completed: false }, preview).text).toBe(
      'Sätt tillbaka deadline: Skicka underlag till revisorn',
    )
    expect(title({ deadline_id: DEADLINE_ID, is_completed: true }).text).toBe('Klarmarkera deadline')
  })

  it('needs a uuid and an explicit boolean state, and no other field (validation, 400)', () => {
    const parse = (value: unknown) => deadlinesComplete.input.safeParse(value).success
    expect(parse({ deadline_id: DEADLINE_ID, is_completed: true })).toBe(true)
    expect(parse({ deadline_id: DEADLINE_ID, is_completed: false })).toBe(true)
    // No toggle on a machine door: a retried toggle would undo its own tick.
    expect(parse({ deadline_id: DEADLINE_ID })).toBe(false)
    expect(parse({ deadline_id: DEADLINE_ID, is_completed: 'false' })).toBe(false)
    expect(parse({ deadline_id: 'deadline-1', is_completed: true })).toBe(false)
    expect(parse({ deadline_id: DEADLINE_ID, is_completed: true, status: 'confirmed' })).toBe(false)
  })
})

describe('deadlines.complete: run', () => {
  const input = { deadline_id: DEADLINE_ID, is_completed: true }

  it('dry run answers what would change and writes nothing', async () => {
    const { ctx, enqueue, findCall } = setup()
    enqueue({ data: OPEN_ROW })

    const outcome = await deadlinesComplete.run(ctx, input, { dryRun: true })

    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { deadline_id: DEADLINE_ID, title: OPEN_ROW.title, is_completed: true, effect: 'mark_completed' },
    })
    expect(findCall('deadlines', 'update')).toBeUndefined()
  })

  it('ticks the deadline off and answers it in the output shape, without the stored status', async () => {
    const { ctx, enqueueMany, findCall } = setup()
    enqueueMany([
      { data: OPEN_ROW },
      { data: { ...OPEN_ROW, is_completed: true, completed_at: '2026-11-13T10:00:00.000Z' } },
    ])

    const outcome = await deadlinesComplete.run(ctx, input, { dryRun: false })

    expect(findCall('deadlines', 'update')).toEqual([{ is_completed: true, completed_at: '2026-11-13T10:00:00.000Z' }])
    expect(outcome.ok && !outcome.dryRun).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data.changed).toBe(true)
    expect(outcome.data.deadline).toMatchObject({ deadline_id: DEADLINE_ID, is_completed: true, overdue: false })
    expect(outcome.data.deadline).not.toHaveProperty('status')
    expect(deadlinesComplete.output.safeParse(outcome.data).success).toBe(true)
  })

  it('an already completed deadline is answered unchanged, with no write', async () => {
    const { ctx, enqueue, findCall } = setup()
    enqueue({ data: { ...OPEN_ROW, is_completed: true, completed_at: '2026-11-10T09:00:00.000Z' } })

    const outcome = await deadlinesComplete.run(ctx, input, { dryRun: false })

    expect(outcome).toMatchObject({
      ok: true,
      data: { changed: false, deadline: { is_completed: true, completed_at: '2026-11-10T09:00:00.000Z' } },
    })
    expect(findCall('deadlines', 'update')).toBeUndefined()
  })

  it('answers DEADLINE_NOT_FOUND for another company\'s or an unknown deadline', async () => {
    const { ctx, enqueue, findCalls } = setup()
    enqueue({ data: null })

    const outcome = await deadlinesComplete.run(ctx, input, { dryRun: false })

    expect(outcome).toMatchObject({ ok: false, code: 'DEADLINE_NOT_FOUND', details: { deadline_id: DEADLINE_ID } })
    expect(findCalls('deadlines', 'eq')).toContainEqual(['company_id', COMPANY_ID])
  })

  it('refuses to put back a deadline Skatteverket confirmed', async () => {
    const { ctx, enqueue, findCall } = setup()
    enqueue({ data: { ...OPEN_ROW, is_completed: true, completed_at: '2026-11-10T09:00:00.000Z', status: 'confirmed' } })

    const outcome = await deadlinesComplete.run(ctx, { deadline_id: DEADLINE_ID, is_completed: false }, { dryRun: false })

    expect(outcome).toMatchObject({ ok: false, code: 'DEADLINE_CONFIRMED_BY_SKATTEVERKET' })
    expect(findCall('deadlines', 'update')).toBeUndefined()
  })
})

// A ticked moms deadline is the period's filing record, dated the day of the
// tick (lib/vat/filing-record-store.ts listVatFilings). Ticking one off before
// its period ended recorded a declaration filed before the period was over,
// and every verifikat dated in the period then warned that it changed a filed
// declaration.
describe('completeDeadline: a moms deadline, the filing record once ticked off', () => {
  const settings = {
    entity_type: 'aktiebolag',
    fiscal_year_start_month: 1,
    vat_taxable_base_over_40m: false,
    vat_has_eu_trade: false,
    vat_filing_method: null,
    moms_period: 'quarterly',
  }
  const moms = (overrides: Record<string, unknown> = {}) => ({
    ...OPEN_ROW,
    title: 'Momsdeklaration Q4 2026',
    due_date: '2027-02-12',
    deadline_type: 'tax',
    tax_deadline_type: 'moms_quarterly',
    tax_period: '2026-Q4',
    source: 'system',
    ...overrides,
  })

  it('is refused before its period has ended, on the dry run too, and nothing is written', async () => {
    // Today is 2026-11-13: Q4 2026 runs to 2026-12-31.
    for (const dryRun of [true, false]) {
      const { ctx, enqueueMany, findCall } = setup()
      enqueueMany([{ data: moms() }, { data: settings }, { data: [] }])

      const outcome = await completeDeadline(ctx, { deadlineId: DEADLINE_ID, isCompleted: true }, { dryRun })

      expect(outcome).toEqual({
        ok: false,
        code: 'VAT_FILING_PERIOD_NOT_ENDED',
        details: { deadline_id: DEADLINE_ID, tax_period: '2026-Q4' },
      })
      expect(findCall('deadlines', 'update')).toBeUndefined()
    }
  })

  it('is refused through the agent tool too', async () => {
    const { ctx, enqueueMany, findCall } = setup()
    enqueueMany([{ data: moms() }, { data: settings }, { data: [] }])

    const outcome = await deadlinesComplete.run(ctx, { deadline_id: DEADLINE_ID, is_completed: true }, { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'VAT_FILING_PERIOD_NOT_ENDED' })
    expect(deadlinesComplete.errorCodes).toContain('VAT_FILING_PERIOD_NOT_ENDED')
    expect(findCall('deadlines', 'update')).toBeUndefined()
  })

  it("is refused on the period's last day, and ticked off the day after", async () => {
    for (const [now, ok] of [
      ['2026-12-31T12:00:00Z', false],
      ['2027-01-01T12:00:00Z', true],
    ] as const) {
      vi.setSystemTime(new Date(now))
      const { ctx, enqueueMany } = setup()
      enqueueMany([
        { data: moms() },
        { data: settings },
        { data: [] },
        { data: moms({ is_completed: true, completed_at: now }) },
      ])

      const outcome = await completeDeadline(ctx, { deadlineId: DEADLINE_ID, isCompleted: true }, { dryRun: false })

      expect(outcome.ok).toBe(ok)
    }
  })

  it('is ticked off once its period has ended', async () => {
    const q3 = moms({ title: 'Momsdeklaration Q3 2026', due_date: '2026-11-12', tax_period: '2026-Q3' })
    const { ctx, enqueueMany, findCall } = setup()
    enqueueMany([
      { data: q3 },
      { data: settings },
      { data: [] },
      { data: { ...q3, is_completed: true, completed_at: '2026-11-13T10:00:00.000Z' } },
    ])

    const outcome = await completeDeadline(ctx, { deadlineId: DEADLINE_ID, isCompleted: true }, { dryRun: false })

    expect(outcome).toMatchObject({ ok: true, data: { changed: true } })
    expect(findCall('deadlines', 'update')).toEqual([{ is_completed: true, completed_at: '2026-11-13T10:00:00.000Z' }])
  })

  it('is recorded as filed on the day Skatteverket booked it, and never on a day inside its period', async () => {
    const q3 = moms({ title: 'Momsdeklaration Q3 2026', due_date: '2026-11-12', tax_period: '2026-Q3' })
    const booked = setup()
    booked.enqueueMany([{ data: q3 }, { data: settings }, { data: [] }, { data: { ...q3, is_completed: true } }])
    const outcome = await completeDeadline(booked.ctx, { deadlineId: DEADLINE_ID, isCompleted: true, doneOn: '2026-11-12' }, { dryRun: false })
    expect(outcome.ok).toBe(true)
    expect(booked.findCall('deadlines', 'update')).toEqual([
      { is_completed: true, completed_at: '2026-11-12T12:00:00.000Z', status_changed_at: '2026-11-13T10:00:00.000Z' },
    ])

    const inside = setup()
    inside.enqueueMany([{ data: q3 }, { data: settings }, { data: [] }])
    const refused = await completeDeadline(inside.ctx, { deadlineId: DEADLINE_ID, isCompleted: true, doneOn: '2026-09-30' }, { dryRun: false })
    expect(refused).toMatchObject({ ok: false, code: 'VAT_FILING_DATE_BEFORE_PERIOD_END' })
    expect(inside.findCall('deadlines', 'update')).toBeUndefined()
  })

  it("places a helårsmoms period on the company's own räkenskapsår", async () => {
    // Räkenskapsår July-June: 2025/2026 ended 2026-06-30, 2026/2027 runs to 2027-06-30.
    const broken = { ...settings, fiscal_year_start_month: 7, moms_period: 'yearly' }
    for (const [label, ok] of [
      ['2025/2026', true],
      ['2026/2027', false],
    ] as const) {
      const yearly = moms({ title: `Momsdeklaration ${label}`, tax_deadline_type: 'moms_yearly', tax_period: label })
      const { ctx, enqueueMany } = setup()
      enqueueMany([{ data: yearly }, { data: broken }, { data: [] }, { data: { ...yearly, is_completed: true } }])

      const outcome = await completeDeadline(ctx, { deadlineId: DEADLINE_ID, isCompleted: true }, { dryRun: false })

      expect(outcome.ok).toBe(ok)
    }
  })

  it('places a broken-year helårsmoms label on its own räkenskapsår when an omläggning ends another in December', async () => {
    // Räkenskapsår 2025-07-01..2026-06-30, then the calendar year from 2026-07-01.
    vi.setSystemTime(new Date('2026-07-01T10:00:00Z'))
    const years = [
      { name: '2025/2026', period_start: '2025-07-01', period_end: '2026-06-30' },
      { name: '2026', period_start: '2026-07-01', period_end: '2026-12-31' },
    ]
    const calendar = { ...settings, moms_period: 'yearly' }
    for (const [label, ok] of [
      ['2025/2026', true],
      ['2026', false],
    ] as const) {
      const yearly = moms({ title: `Momsdeklaration ${label}`, tax_deadline_type: 'moms_yearly', tax_period: label })
      const { ctx, enqueueMany } = setup()
      enqueueMany([{ data: yearly }, { data: calendar }, { data: years }, { data: { ...yearly, is_completed: true } }])

      const outcome = await completeDeadline(ctx, { deadlineId: DEADLINE_ID, isCompleted: true }, { dryRun: false })

      expect(outcome.ok).toBe(ok)
    }
  })

  it('is put back whatever its period, without reading the VAT settings', async () => {
    const { ctx, enqueueMany, findCall, findCalls } = setup()
    enqueueMany([{ data: moms({ is_completed: true, completed_at: '2026-10-29T18:01:00.000Z' }) }, { data: moms() }])

    const outcome = await completeDeadline(ctx, { deadlineId: DEADLINE_ID, isCompleted: false }, { dryRun: false })

    expect(outcome).toMatchObject({ ok: true, data: { changed: true } })
    expect(findCall('deadlines', 'update')).toEqual([{ is_completed: false, completed_at: null }])
    expect(findCalls('company_settings', 'select')).toEqual([])
  })

  it('never refuses a deadline that is not a moms period', async () => {
    const agi = { ...OPEN_ROW, deadline_type: 'tax', tax_deadline_type: 'agi_monthly', tax_period: '2026-12' }
    const { ctx, enqueueMany, findCalls } = setup()
    enqueueMany([{ data: agi }, { data: { ...agi, is_completed: true } }])

    const outcome = await completeDeadline(ctx, { deadlineId: DEADLINE_ID, isCompleted: true }, { dryRun: false })

    expect(outcome).toMatchObject({ ok: true, data: { changed: true } })
    expect(findCalls('company_settings', 'select')).toEqual([])
  })
})

describe('deadlines.list', () => {
  it('is a reports:read tool behind search that lists open deadlines by default', () => {
    expect(deadlinesList.kind).toBe('read')
    expect(deadlinesList.scope).toBe('reports:read')
    expect(deadlinesList.mcp?.name).toBe('gnubok_list_deadlines')
    expect(deadlinesList.mcp?.visibility ?? 'search').toBe('search')
    expect(deadlinesList.mcp?.stage).toBeUndefined()
    expect(deadlinesList.input.parse({})).toEqual({ status: 'open', limit: 100 })
  })

  it('refuses an unknown status, a malformed date, a limit out of range and unknown fields', () => {
    const parse = (value: unknown) => deadlinesList.input.safeParse(value).success
    expect(parse({ status: 'overdue' })).toBe(false)
    expect(parse({ due_from: '2026-02-30' })).toBe(false)
    expect(parse({ limit: 0 })).toBe(false)
    expect(parse({ limit: 501 })).toBe(false)
    expect(parse({ company: 'x' })).toBe(false)
  })

  it('answers the open deadlines in the output shape', async () => {
    const { ctx, enqueue, findCalls } = setup()
    enqueue({ data: [{ ...OPEN_ROW, due_date: '2026-11-12', status: 'overdue' }] })

    const outcome = await deadlinesList.run(ctx, deadlinesList.input.parse({}), { dryRun: false })

    expect(findCalls('deadlines', 'eq')).toEqual([
      ['company_id', COMPANY_ID],
      ['is_completed', false],
    ])
    expect(outcome.ok && !outcome.dryRun).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data).toMatchObject({ has_more: false, deadlines: [{ deadline_id: DEADLINE_ID, overdue: true }] })
    expect(deadlinesList.output.safeParse(outcome.data).success).toBe(true)
  })
})

describe('deadlines.delete: contract', () => {
  it('is a low-risk bookkeeping:write, the scope of the tick, that stages over MCP as delete_deadline, behind search', () => {
    expect(deadlinesDelete.kind).toBe('write')
    expect(deadlinesDelete.scope).toBe(deadlinesComplete.scope)
    expect(deadlinesDelete.risk).toBe('low')
    expect(deadlinesDelete.reversible).toBe(false)
    expect(deadlinesDelete.http).toBeUndefined()
    expect(deadlinesDelete.mcp?.name).toBe('gnubok_delete_deadline')
    expect(deadlinesDelete.mcp?.visibility ?? 'search').toBe('search')
    expect(deadlinesDelete.mcp?.stage?.pendingType).toBe('delete_deadline')
    expect(deadlinesDelete.errorCodes).toEqual(['DEADLINE_NOT_FOUND'])
  })

  it('titles the approval by the deadline the preview names', () => {
    const title = deadlinesDelete.mcp!.stage!.title
    expect(title({ deadline_id: DEADLINE_ID }, { title: 'Betala preliminärskatt december 2026' }).text).toBe(
      'Ta bort deadline: Betala preliminärskatt december 2026',
    )
    expect(title({ deadline_id: DEADLINE_ID }).text).toBe('Ta bort deadline')
  })

  it('needs a uuid and no other field (validation, 400)', () => {
    const parse = (value: unknown) => deadlinesDelete.input.safeParse(value).success
    expect(parse({ deadline_id: DEADLINE_ID })).toBe(true)
    expect(parse({})).toBe(false)
    expect(parse({ deadline_id: 'deadline-1' })).toBe(false)
    expect(parse({ deadline_id: DEADLINE_ID, hard: true })).toBe(false)
  })
})

describe('deadlines.delete: run', () => {
  const GENERATED = {
    ...OPEN_ROW,
    title: 'Betala preliminärskatt december 2026',
    due_date: '2026-12-14',
    source: 'system',
    tax_deadline_type: 'f_skatt',
    tax_period: '2026-12',
  }

  it('dry run says a generated deadline is dismissed, and writes nothing', async () => {
    const { ctx, enqueue, findCall } = setup()
    enqueue({ data: GENERATED })

    const outcome = await deadlinesDelete.run(ctx, { deadline_id: DEADLINE_ID }, { dryRun: true })

    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { deadline_id: DEADLINE_ID, title: GENERATED.title, source: 'system', effect: 'dismissed' },
    })
    expect(findCall('deadlines', 'update')).toBeUndefined()
  })

  it('dismisses a generated deadline and answers in the output shape', async () => {
    const { ctx, enqueueMany, findCall } = setup()
    enqueueMany([{ data: GENERATED }, { data: [{ id: DEADLINE_ID }] }])

    const outcome = await deadlinesDelete.run(ctx, { deadline_id: DEADLINE_ID }, { dryRun: false })

    expect(findCall('deadlines', 'update')).toEqual([{ dismissed_at: '2026-11-13T10:00:00.000Z' }])
    expect(outcome.ok && !outcome.dryRun).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data).toEqual({ deadline_id: DEADLINE_ID, title: GENERATED.title, source: 'system', effect: 'dismissed' })
    expect(deadlinesDelete.output.safeParse(outcome.data).success).toBe(true)
  })

  it('deletes a deadline added by hand', async () => {
    const { ctx, enqueueMany, findCall } = setup()
    enqueueMany([{ data: OPEN_ROW }, { count: 1 }])

    const outcome = await deadlinesDelete.run(ctx, { deadline_id: DEADLINE_ID }, { dryRun: false })

    expect(outcome).toMatchObject({ ok: true, data: { effect: 'deleted', source: 'user' } })
    expect(findCall('deadlines', 'delete')).toEqual([{ count: 'exact' }])
  })

  it("answers DEADLINE_NOT_FOUND for another company's, an unknown or an already removed deadline", async () => {
    const { ctx, enqueue, findCalls } = setup()
    enqueue({ data: null })

    const outcome = await deadlinesDelete.run(ctx, { deadline_id: DEADLINE_ID }, { dryRun: false })

    expect(outcome).toMatchObject({ ok: false, code: 'DEADLINE_NOT_FOUND', details: { deadline_id: DEADLINE_ID } })
    expect(findCalls('deadlines', 'eq')).toContainEqual(['company_id', COMPANY_ID])
  })
})

describe('deadlines.create: contract', () => {
  it('is a low-risk bookkeeping:write, the scope of the tick, that stages over MCP as create_deadline, behind search', () => {
    expect(deadlinesCreate.kind).toBe('write')
    expect(deadlinesCreate.scope).toBe(deadlinesComplete.scope)
    expect(deadlinesCreate.risk).toBe('low')
    expect(deadlinesCreate.reversible).toBe(true)
    expect(deadlinesCreate.http).toBeUndefined()
    expect(deadlinesCreate.mcp?.name).toBe('gnubok_create_deadline')
    expect(deadlinesCreate.mcp?.visibility ?? 'search').toBe('search')
    expect(deadlinesCreate.mcp?.stage?.pendingType).toBe('create_deadline')
  })

  it('titles the approval by the deadline it adds', () => {
    const title = deadlinesCreate.mcp!.stage!.title
    expect(title({ title: 'Säg upp lokalhyresavtalet', due_date: '2026-12-31' }).text).toBe('Ny deadline: Säg upp lokalhyresavtalet')
  })

  it('needs a title and a real date; type, priority and notes are optional; no other field (validation, 400)', () => {
    const parse = (value: unknown) => deadlinesCreate.input.safeParse(value).success
    expect(parse({ title: 'Säg upp avtalet', due_date: '2026-12-31' })).toBe(true)
    expect(parse({ title: 'Säg upp avtalet', due_date: '2026-12-31', deadline_type: 'delivery', priority: 'important', notes: 'x' })).toBe(true)
    expect(parse({ due_date: '2026-12-31' })).toBe(false)
    expect(parse({ title: '   ', due_date: '2026-12-31' })).toBe(false)
    expect(parse({ title: 'Säg upp avtalet', due_date: '2026-02-30' })).toBe(false)
    expect(parse({ title: 'Säg upp avtalet', due_date: '2026-12-31', deadline_type: 'birthday' })).toBe(false)
    // A generated deadline's fields are the tax settings', never an agent's.
    expect(parse({ title: 'Moms', due_date: '2026-12-31', source: 'system' })).toBe(false)
    expect(parse({ title: 'Moms', due_date: '2026-12-31', tax_deadline_type: 'moms_monthly' })).toBe(false)
  })
})

describe('deadlines.create: run', () => {
  const input = { title: 'Säg upp lokalhyresavtalet', due_date: '2026-12-31' }

  it('dry run answers the deadline as it would be added, with the defaults of the form, and writes nothing', async () => {
    const { ctx, findCall } = setup()

    const outcome = await deadlinesCreate.run(ctx, input, { dryRun: true })

    expect(outcome).toEqual({
      ok: true,
      dryRun: true,
      preview: {
        title: input.title,
        due_date: input.due_date,
        due_time: null,
        deadline_type: 'other',
        priority: 'normal',
        customer_id: null,
        notes: null,
      },
    })
    expect(findCall('deadlines', 'insert')).toBeUndefined()
  })

  it("adds the company's own deadline and answers it in the output shape", async () => {
    const { ctx, enqueue, findCall } = setup()
    enqueue({ data: { ...OPEN_ROW, title: input.title, due_date: input.due_date } })

    const outcome = await deadlinesCreate.run(ctx, { ...input, notes: 'Nio månaders uppsägningstid.' }, { dryRun: false })

    expect(findCall('deadlines', 'insert')).toEqual([
      {
        title: input.title,
        due_date: input.due_date,
        due_time: null,
        deadline_type: 'other',
        priority: 'normal',
        customer_id: null,
        notes: 'Nio månaders uppsägningstid.',
        source: 'user',
        user_id: 'user-1',
        company_id: COMPANY_ID,
      },
    ])
    expect(outcome.ok && !outcome.dryRun).toBe(true)
    if (!outcome.ok || outcome.dryRun) return
    expect(outcome.data).toMatchObject({ deadline_id: DEADLINE_ID, title: input.title, source: 'user', overdue: false })
    expect(outcome.data).not.toHaveProperty('status')
    expect(deadlinesCreate.output.safeParse(outcome.data).success).toBe(true)
  })

  it('answers UNKNOWN_ERROR with the database error when the insert fails', async () => {
    const { ctx, enqueue } = setup()
    const error = { code: '23514', message: 'check violation' }
    enqueue({ error })

    const outcome = await deadlinesCreate.run(ctx, input, { dryRun: false })

    expect(outcome).toEqual({ ok: false, code: 'UNKNOWN_ERROR', error })
  })
})
