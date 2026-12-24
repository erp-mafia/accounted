/**
 * A credit of the invoice, or Ångra, that stops half way: a storno the books
 * refuse, a run that is killed, a database that does not answer. What a
 * schedule says must follow the books after every press, nothing may be
 * booked twice, and a later press must be able to finish. The real service
 * over an in-memory copy of its tables, against an engine that refuses the
 * storno of a verifikat in a locked year. The same walk against real
 * Postgres: tests/pg/accrual-unfinished-undo.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { createDraftEntry, findFiscalPeriod, reverseEntry } from '@/lib/bookkeeping/engine'
import { EntryAlreadyReversedError, TargetPeriodLockedError } from '@/lib/bookkeeping/errors'
import { ACCRUAL_NOTHING_TO_DISSOLVE } from '../errors'
import { cancelManualSchedule } from '../manual'
import { cancelSchedulesForSource, dissolveScheduleNow, postDueInstallments } from '../service'
import { hasUnfinishedUndo } from '../unfinished-undo'
import type { AccrualScheduleStatus } from '@/types'

vi.mock('@/lib/bookkeeping/engine', () => ({
  cancelDraftEntry: vi.fn(),
  commitAccrualDissolution: vi.fn(),
  commitAccrualInstallment: vi.fn(),
  commitEntry: vi.fn(),
  createDraftEntry: vi.fn(),
  createJournalEntry: vi.fn(),
  findFiscalPeriod: vi.fn(),
  reverseEntry: vi.fn(),
}))

const COMPANY = 'company-1'
const USER = 'user-1'

type Source = 'supplier' | 'customer' | 'manual'
type Plan = { status?: 'active' | 'completed'; posted: string[]; pending?: string[] }
type Month = {
  id: string
  company_id: string
  schedule_id: string
  period_month: string
  amount: number
  status: string
  journal_entry_id: string | null
  last_error: string | null
}
type Row = Record<string, unknown>
type Chain = Array<{ method: string; args: unknown[] }>

const RUNNING: Plan = { posted: ['2026-01', '2026-02'], pending: ['2026-03'] }
const COMPLETED: Plan = { status: 'completed', posted: ['2026-01', '2026-02'] }

function matches(row: Row, chain: Chain): boolean {
  return chain.every(({ method, args: [column, value] }) => {
    if (method === 'eq') return row[column as string] === value
    if (method === 'neq') return row[column as string] !== value
    if (method === 'in') return (value as unknown[]).includes(row[column as string])
    return true
  })
}

/**
 * One invoice, or a verifikat, with its periodiseringar of 3 000 kr a month:
 * the posted months with a verifikat each (je-1-2026-01 of the first plan),
 * then the pending ones. `locked` holds the verifikat whose year takes no
 * write now, `stornos` the ones reversed, in order, and `refuse` the next
 * writes the database does not answer. `disturb` hooks into the calls of a
 * run, counted from 0: `cut` loses that one and every later one, `miss`
 * that one alone (still carried out when only its answer is lost), and
 * `meanwhile` lets another run in right before it.
 */
function periodiseringar(source: Source, ...plans: Plan[]) {
  const invoice = { status: 'registered' }
  const schedules = plans.map((plan, index) => ({
    id: `plan-${index + 1}`,
    company_id: COMPANY,
    user_id: USER,
    direction: source === 'customer' ? 'revenue' : 'expense',
    source_kind: source === 'manual' ? 'manual' : 'invoice',
    supplier_invoice_id: source === 'supplier' ? 'invoice-1' : null,
    invoice_id: source === 'customer' ? 'invoice-1' : null,
    origin_journal_entry_id: 'je-origin',
    balance_account: source === 'customer' ? '2990' : '1710',
    target_account: source === 'customer' ? '3001' : '6310',
    total_amount: 3000 * (plan.posted.length + (plan.pending?.length ?? 0)),
    posting_floor_date: '2025-11-15',
    status: (plan.status ?? 'active') as AccrualScheduleStatus,
    description: 'Serviceavtal',
  }))
  const months: Month[] = plans.flatMap((plan, index) =>
    [...plan.posted, ...(plan.pending ?? [])].map((yearMonth) => {
      const posted = plan.posted.includes(yearMonth)
      return {
        id: `month-${index + 1}-${yearMonth}`,
        company_id: COMPANY,
        schedule_id: `plan-${index + 1}`,
        period_month: `${yearMonth}-01`,
        amount: 3000,
        status: posted ? 'posted' : 'pending',
        journal_entry_id: posted ? `je-${index + 1}-${yearMonth}` : null,
        last_error: null,
      }
    }),
  )
  const locked = new Set<string>()
  const stornos: string[] = []
  const refuse: Array<{ table: string; values: Row }> = []

  let calls = 0
  let disturb: { at: number; answerLost?: boolean; cut?: boolean; meanwhile?: () => void } | null = null
  const call = () => {
    const index = calls++
    if (disturb?.meanwhile && index === disturb.at) disturb.meanwhile()
    const lost = !!disturb && !disturb.meanwhile && (index === disturb.at || (!!disturb.cut && index > disturb.at))
    return { arrives: !lost || (index === disturb!.at && !!disturb!.answerLost), answered: !lost }
  }

  vi.mocked(reverseEntry).mockImplementation(async (_supabase, _companyId, _userId, entryId) => {
    const { arrives, answered } = call()
    const refusal = stornos.includes(entryId)
      ? new EntryAlreadyReversedError()
      : locked.has(entryId) ? new TargetPeriodLockedError('2025-12-01', null) : null
    if (arrives && !refusal) stornos.push(entryId)
    if (!answered) throw new Error('fetch failed')
    if (refusal) throw refusal
    return { id: `storno-${entryId}` } as never
  })

  const monthsOf = (scheduleId: unknown) => months.filter((month) => month.schedule_id === scheduleId)
  /** A schedule as a read answers it: with what its select names beside the columns, and no more. */
  const embedded = (schedule: Row, columns: string): Row => ({
    ...schedule,
    ...(columns.includes('installments:accrual_schedule_installments(') ? { installments: monthsOf(schedule.id).map((month) => ({ ...month })) } : {}),
    ...(columns.includes('supplier_invoice:supplier_invoices!supplier_invoice_id(status)')
      ? { supplier_invoice: schedule.supplier_invoice_id ? { ...invoice } : null }
      : {}),
    ...(columns.includes('invoice:invoices!invoice_id(status)') ? { invoice: schedule.invoice_id ? { ...invoice } : null } : {}),
  })
  const answerOf = (name: string, rows: Row[], chain: Chain) => {
    const held = rows.filter((row) => matches(row, chain))
    const update = chain.find((step) => step.method === 'update')
    if (update) {
      const values = update.args[0] as Row
      const refused = refuse.findIndex((write) => write.table === name && Object.entries(write.values).every(([key, value]) => values[key] === value))
      if (refused >= 0) {
        refuse.splice(refused, 1)
        return { error: { message: 'fetch failed' } }
      }
      for (const row of held) Object.assign(row, values)
      return { data: held }
    }
    const [names, options] = chain.find((step) => step.method === 'select')?.args ?? []
    const columns = String(names ?? '')
    const answer = held.map((row) =>
      name === 'accrual_schedules'
        ? embedded(row, columns)
        : { ...row, ...(columns.includes('schedule:accrual_schedules(') ? { schedule: embedded(schedules.find((s) => s.id === row.schedule_id)!, columns) } : {}) },
    )
    return {
      data: chain.some((step) => step.method === 'maybeSingle') ? (answer[0] ?? null) : answer,
      count: (options as { count?: string } | undefined)?.count ? held.length : null,
    }
  }
  const table = (name: string, rows: Row[]) => (chain: Chain) => {
    const { arrives, answered } = call()
    const answer = arrives ? answerOf(name, rows, chain) : {}
    return answered ? answer : { error: { message: 'fetch failed' } }
  }
  const { supabase } = createTableMockSupabase({
    accrual_schedules: table('accrual_schedules', schedules),
    accrual_schedule_installments: table('accrual_schedule_installments', months),
    company_settings: () => ({ data: { bookkeeping_locked_through: null } }),
    // liveEntryOf: a stornoed verifikat with no rättelse in its place.
    journal_entries: (chain) => {
      const id = chain.find((step) => step.method === 'eq' && step.args[0] === 'id')?.args[1] as string | undefined
      return { data: id ? { id, status: stornos.includes(id) ? 'reversed' : 'posted' } : [] }
    },
  })
  const client = supabase as unknown as SupabaseClient

  const undo = (scheduleId = 'plan-1', options = { dryRun: false }) =>
    cancelManualSchedule({ supabase: client, companyId: COMPANY, userId: USER, log: createLogger('test') }, scheduleId, options)
  return {
    invoice,
    schedules,
    schedule: schedules[0],
    months,
    monthsOf,
    locked,
    stornos,
    refuse,
    disturb: (next: typeof disturb) => {
      calls = 0
      disturb = next
    },
    /** True once a run has come as far as the call it was to be disturbed at. */
    disturbed: () => !!disturb && calls > disturb.at,
    /** creditSupplierInvoice marks the invoice credited first, issueCreditNote last, when every storno is through. */
    credit: async () => {
      if (source === 'supplier') invoice.status = 'credited'
      const result = await cancelSchedulesForSource(
        client, COMPANY, USER, source === 'supplier' ? { supplierInvoiceId: 'invoice-1' } : { invoiceId: 'invoice-1' },
      )
      if (source === 'customer' && result.failedReversals === 0) invoice.status = 'credited'
      return result
    },
    dissolveNow: (scheduleId = 'plan-1') => dissolveScheduleNow(client, COMPANY, USER, scheduleId),
    postDue: () => postDueInstallments(client, COMPANY, { userId: USER, today: '2026-12-31' }),
    undo,
    /** The verifikat the dry run says a press would storno. */
    preview: async (scheduleId = 'plan-1') => {
      const outcome = await undo(scheduleId, { dryRun: true })
      if (!outcome.ok || !outcome.dryRun) throw new Error('no preview')
      return (outcome.preview as { reverse_months: Array<{ journal_entry_id: string }> }).reverse_months.map((month) => month.journal_entry_id)
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  // The year is there, so a month nothing holds back would be booked.
  vi.mocked(findFiscalPeriod).mockResolvedValue('fiscal-year')
})

describe('a credit whose storno did not go through', () => {
  const half = () => {
    const plan = periodiseringar('supplier', { posted: ['2025-12', '2026-01'], pending: ['2026-02', '2026-03'] })
    plan.locked.add('je-1-2025-12')
    return plan
  }

  it('is still active after Lös upp nu, which finds nothing to book', async () => {
    const plan = half()
    expect(await plan.credit()).toEqual({ cancelledSchedules: 0, reversedEntries: 1, failedReversals: 1 })
    expect(plan.months.map((m) => m.status)).toEqual(['posted', 'posted', 'cancelled', 'cancelled'])

    await expect(plan.dissolveNow()).rejects.toMatchObject({ code: ACCRUAL_NOTHING_TO_DISSOLVE })

    expect(createDraftEntry).not.toHaveBeenCalled()
    expect(plan.schedule.status).toBe('active')
  })

  it('is finished by Ångra once the year is open again, each month stornoed once', async () => {
    const plan = half()
    await plan.credit()

    // Still locked: the press changes nothing, and the month says why.
    expect(await plan.undo()).toMatchObject({ ok: true, data: { status: 'active', reversed_entries: 0, failed_reversals: 1 } })
    expect(plan.months.map((m) => m.last_error)).toEqual([expect.stringMatching(/är låst.*Lås upp/), null, null, null])

    plan.locked.clear()
    // The preview an agent's proposal shows: December alone, January is done.
    expect(await plan.undo('plan-1', { dryRun: true })).toMatchObject({
      ok: true,
      preview: { cancel_months: [], reverse_months: [{ period_month: '2025-12-01', amount: 3000 }], reversed_amount: 3000 },
    })
    expect(await plan.undo()).toMatchObject({ ok: true, data: { status: 'cancelled', reversed_entries: 1, failed_reversals: 0 } })
    expect(plan.schedule.status).toBe('cancelled')
    expect(plan.stornos).toEqual(['je-1-2026-01', 'je-1-2025-12'])
    expect(plan.months.map((m) => m.last_error)).toEqual([null, null, null, null])

    expect(await plan.undo()).toMatchObject({ ok: false, code: 'ACCRUAL_NOT_ACTIVE' })
    expect(plan.stornos).toHaveLength(2)
  })

  // The invoice is live again, its plan half reversed with nothing waiting:
  // the only way on is to finish the undo.
  it('is finished by Ångra also after the credit itself was undone', async () => {
    const plan = half()
    await plan.credit()
    plan.invoice.status = 'registered'
    plan.locked.clear()

    await expect(plan.dissolveNow()).rejects.toMatchObject({ code: ACCRUAL_NOTHING_TO_DISSOLVE })
    expect(await plan.undo()).toMatchObject({ ok: true, data: { status: 'cancelled', reversed_entries: 1 } })
    expect(plan.stornos).toEqual(['je-1-2026-01', 'je-1-2025-12'])
  })

  // As a run of the version before this one left it when it was killed:
  // months struck, nothing written on the one it never came to.
  it('names a month left standing in its dry run, with or without an error on it', async () => {
    const plan = periodiseringar('supplier', RUNNING)
    plan.invoice.status = 'credited'
    plan.months[2].status = 'cancelled'
    plan.stornos.push('je-1-2026-01')

    expect(await plan.preview()).toEqual(['je-1-2026-02'])
    expect(await plan.undo()).toMatchObject({ ok: true, data: { status: 'cancelled', reversed_entries: 1 } })
    expect(plan.stornos).toEqual(['je-1-2026-01', 'je-1-2026-02'])
  })

  it('leaves the plan of an invoice nobody has credited to the credit', async () => {
    const plan = periodiseringar('supplier', RUNNING)
    expect(await plan.undo()).toMatchObject({ ok: false, code: 'ACCRUAL_CANCEL_NOT_MANUAL' })
    expect(plan.stornos).toEqual([])
  })
})

describe('an undo of a schedule whose months were all posted', () => {
  it.each(['supplier', 'manual'] as const)('does not leave it completed while a month stands (%s)', async (source) => {
    const plan = periodiseringar(source, COMPLETED)
    plan.locked.add('je-1-2026-01')

    await (source === 'supplier' ? plan.credit() : plan.undo())
    expect(plan.schedule.status).toBe('active')

    // A press on a page opened before the credit.
    await expect(plan.dissolveNow()).rejects.toMatchObject({ code: ACCRUAL_NOTHING_TO_DISSOLVE })
    expect(plan.schedule.status).toBe('active')

    plan.locked.clear()
    expect(await plan.undo()).toMatchObject({ ok: true, data: { status: 'cancelled' } })
    expect(plan.schedule.status).toBe('cancelled')
    expect(plan.stornos).toEqual(['je-1-2026-02', 'je-1-2026-01'])
  })

  // "Lös upp nu" found every month booked before the undo was written down,
  // and its write lands before each call of the undo in turn.
  it('does not leave it completed when another run completes it meanwhile', async () => {
    let landed = 0
    for (let at = 0; ; at++) {
      const plan = periodiseringar('supplier', { posted: ['2026-01', '2026-02'] })
      plan.locked.add('je-1-2026-01')
      plan.disturb({
        at,
        meanwhile: () => {
          if (plan.stornos.length > 0) return
          landed++
          plan.schedule.status = 'completed'
        },
      })
      expect(await plan.credit()).toMatchObject({ failedReversals: 1 })
      if (!plan.disturbed()) break
      expect(plan.schedule.status).toBe('active')
    }
    expect(landed).toBeGreaterThan(4)
  })
})

// The storno of the origin ends its plans by itself (cancel-accruals-on-origin-
// reversal). When that never ran, the amount is off the account all the same.
describe('a manual plan whose verifikat was reversed, and nothing undid it', () => {
  it('books no more of it by Lös upp nu, and Ångra finishes it', async () => {
    const plan = periodiseringar('manual', RUNNING)
    plan.stornos.push('je-origin')

    await expect(plan.dissolveNow()).rejects.toThrow(/är makulerat utan rättelse.*Ångra periodiseringen/)
    expect(createDraftEntry).not.toHaveBeenCalled()
    expect(plan.schedule.status).toBe('active')

    expect(await plan.undo()).toMatchObject({ ok: true, data: { status: 'cancelled', reversed_entries: 2 } })
  })
})

describe('an undo the database stops answering', () => {
  it('is not answered as finished when the schedule could not be marked cancelled', async () => {
    const plan = periodiseringar('supplier', COMPLETED)
    plan.refuse.push({ table: 'accrual_schedules', values: { status: 'cancelled' } })

    expect(await plan.credit()).toEqual({ cancelledSchedules: 0, reversedEntries: 2, failedReversals: 1 })
    expect(plan.schedule.status).toBe('active')

    // The next press finds every storno booked and closes it.
    expect(await plan.undo()).toMatchObject({ ok: true, data: { status: 'cancelled', reversed_entries: 0 } })
    expect(plan.stornos).toEqual(['je-1-2026-01', 'je-1-2026-02'])
  })

  // Nothing is stornoed before the undo is written down, so one lost write
  // there would leave a credited invoice's months as they were.
  it.each([
    ['accrual_schedule_installments', { last_error: 'Månaden är inte vänd än' }],
    ['accrual_schedule_installments', { status: 'cancelled' }],
    ['accrual_schedules', { status: 'active' }],
  ])('goes through when one write before the first storno is lost (%s %o)', async (table, values) => {
    const plan = periodiseringar('supplier', COMPLETED)
    plan.refuse.push({ table, values })

    expect(await plan.credit()).toEqual({ cancelledSchedules: 1, reversedEntries: 2, failedReversals: 0 })
    expect(plan.refuse).toEqual([])
  })

  const WAYS = [
    { cut: true, answerLost: false },
    { cut: true, answerLost: true },
    { cut: false, answerLost: false },
    { cut: false, answerLost: true },
  ]

  // Every call of the run in turn is lost, alone or with all after it, before
  // or after the database carried it out.
  it.each([
    ['the credit of a supplier invoice', 'supplier', [RUNNING, COMPLETED]],
    ['the credit of a customer invoice', 'customer', [RUNNING, COMPLETED]],
    ['Ångra on a running plan', 'manual', [RUNNING]],
    ['Ångra on a completed plan', 'manual', [COMPLETED]],
  ] as Array<[string, Source, Plan[]]>)('can be finished wherever it stopped, and books nothing once it has begun (%s)', async (_run, source, plans) => {
    for (const way of WAYS) {
      let finishedLater = 0
      for (let at = 0; ; at++) {
        const plan = periodiseringar(source, ...plans)
        const posted = plan.months.filter((month) => month.status === 'posted').map((month) => month.journal_entry_id)
        const run = () => (source === 'manual' ? plan.undo() : plan.credit())
        plan.disturb({ at, ...way })
        await run().catch(() => null)
        if (!plan.disturbed()) break
        plan.disturb(null)

        for (const schedule of plan.schedules) {
          const months = plan.monthsOf(schedule.id)
          const stornoed = months.filter((month) => plan.stornos.includes(month.journal_entry_id ?? ''))
          // What the register says of it before anyone presses again.
          if (schedule.status === 'cancelled') expect(stornoed).toEqual(months.filter((month) => month.status === 'posted'))
          else if (schedule.status === 'completed') expect(stornoed).toEqual([])
        }

        // The wrong buttons, on every plan whose undo has begun.
        const begun = plan.schedules.filter(
          (schedule) =>
            schedule.status !== 'cancelled' &&
            hasUnfinishedUndo({
              status: schedule.status,
              supplier_invoice: source === 'supplier' ? plan.invoice : null,
              invoice: source === 'customer' ? plan.invoice : null,
              installments: plan.monthsOf(schedule.id),
            }),
        )
        for (const schedule of begun) await expect(plan.dissolveNow(schedule.id)).rejects.toBeInstanceOf(Error)
        const open = plan.schedules.filter((schedule) => schedule.status !== 'cancelled')
        if (begun.length === open.length) await plan.postDue()
        // The supplier invoice is credited, so its plans are always being undone.
        if (source === 'supplier') expect(begun).toEqual(open)

        if (source === 'customer') {
          if (plan.invoice.status !== 'credited') expect(await run()).toMatchObject({ failedReversals: 0 })
        } else {
          for (const schedule of open) {
            const before = plan.stornos.length
            const shown = await plan.preview(schedule.id)
            expect(await plan.undo(schedule.id)).toMatchObject({ ok: true, data: { status: 'cancelled', failed_reversals: 0 } })
            // The proposal named the stornos the press then booked, no other.
            expect(shown).toEqual(plan.stornos.slice(before))
          }
        }
        if (open.length > 0) finishedLater++
        expect(plan.schedules.map((schedule) => schedule.status)).toEqual(plans.map(() => 'cancelled'))
        expect([...plan.stornos].sort()).toEqual(posted)
      }
      expect(finishedLater).toBeGreaterThan(3)
    }
    expect(createDraftEntry).not.toHaveBeenCalled()
  })
})

describe('a month booked while the credit runs', () => {
  // A posting run that read its months before the credit, or "Lös upp nu" on
  // a page opened before it, commits right before each call in turn.
  it.each([
    ['the posting run', ['2026-02'], 'active'],
    ['Lös upp nu', ['2026-02', '2026-03'], 'completed'],
  ])('is reversed with the others, and the schedule never left completed (%s)', async (_door, booked, status) => {
    let landed = 0
    for (let at = 0; ; at++) {
      const plan = periodiseringar('supplier', { posted: ['2025-12', '2026-01'], pending: ['2026-02', '2026-03'] })
      plan.locked.add('je-1-2025-12')
      plan.disturb({
        at,
        meanwhile: () => {
          const taken = plan.months.filter((month) => booked.includes(month.period_month.slice(0, 7)))
          // The database function takes the months only while each is pending.
          if (taken.some((month) => month.status !== 'pending')) return
          landed++
          for (const month of taken) Object.assign(month, { status: 'posted', journal_entry_id: 'je-meanwhile', last_error: null })
          plan.schedule.status = status as 'active' | 'completed'
        },
      })
      expect(await plan.credit()).toMatchObject({ failedReversals: 1 })
      if (!plan.disturbed()) break
      plan.disturb(null)
      expect(plan.schedule.status).toBe('active')

      plan.locked.clear()
      expect(await plan.undo()).toMatchObject({ ok: true, data: { status: 'cancelled' } })
      const all = [...new Set(plan.months.flatMap((month) => month.journal_entry_id ?? []))]
      expect([...plan.stornos].sort()).toEqual(all.sort())
    }
    expect(landed).toBeGreaterThan(1)
  })
})

describe('hasUnfinishedUndo', () => {
  const posted = { status: 'posted', last_error: null }
  const standing = { status: 'posted', last_error: 'Räkenskapsåret är låst' }
  const struck = { status: 'cancelled', last_error: null }
  const waiting = { status: 'pending', last_error: null }
  const refused = { status: 'pending', last_error: 'Ingen öppen räkenskapsperiod' }
  const byHand = { supplier_invoice: null, invoice: null }

  it.each([
    ['a running schedule', 'active', [posted, waiting], false],
    ['a month the posting run could not book', 'active', [posted, refused], false],
    ['every month posted', 'completed', [posted, posted], false],
    ['struck months and one still standing', 'active', [standing, posted, struck], true],
    ['one of the posted months still standing', 'active', [standing, posted], true],
    ['struck months only', 'active', [struck, struck], true],
    ['a finished undo', 'cancelled', [posted, struck], false],
  ])('%s', (_case, status, installments, unfinished) => {
    expect(hasUnfinishedUndo({ ...byHand, status, installments })).toBe(unfinished)
  })

  it.each([
    ['supplier invoice', (status: string) => ({ supplier_invoice: { status }, invoice: null })],
    ['customer invoice', (status: string) => ({ supplier_invoice: null, invoice: { status } })],
  ])('a schedule of a credited %s, whatever its months say', (_kind, of) => {
    expect(hasUnfinishedUndo({ ...of('credited'), status: 'active', installments: [posted, waiting] })).toBe(true)
    expect(hasUnfinishedUndo({ ...of('credited'), status: 'completed', installments: [posted] })).toBe(true)
    expect(hasUnfinishedUndo({ ...of('credited'), status: 'cancelled', installments: [posted, struck] })).toBe(false)
    expect(hasUnfinishedUndo({ ...of('paid'), status: 'active', installments: [posted, waiting] })).toBe(false)
  })
})
