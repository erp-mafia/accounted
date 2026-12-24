/**
 * A credit of the invoice, or Ångra, whose storno the books refuse: the month
 * lies in a year that is locked. Real booking doors, real Postgres.
 *
 * The rest of a periodisering is dissolved by posting its waiting months; an
 * undo strikes those and stornoes the posted ones instead. When one storno is
 * refused nothing is waiting any more, and the schedule was marked completed
 * by the next press on "Lös upp nu" while that month still stood in the books
 * (a schedule whose months were all posted never left completed at all). No
 * door could then finish it.
 *
 * The other half is a commit the database made whose answer never came back:
 * it was reported as a failure, and the schedule was left active with every
 * month booked.
 *
 * A month corrected after its year was locked is the same promise: its storno
 * and its rättelse stand in the first open year, and the undo takes back the
 * rättelse, which is what the books carry.
 *
 * The judge is the balance account, added up from the posted lines, never the
 * schedule: origin, credit, months and stornos on 1710 net to zero once the
 * credit is through, and hold the whole amount again once a manual plan is
 * undone. The schedule may only say so when they do.
 *
 * What is not real: the HTTP hop to PostgREST, replaced by
 * tests/pg/postgrest-over-pg.ts as in posting-parity-accruals.pg.test.ts.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { ACCRUAL_NOTHING_TO_DISSOLVE, ACCRUAL_SCHEDULE_NOT_ACTIVE } from '@/lib/bookkeeping/accruals/errors'
import { cancelManualSchedule } from '@/lib/bookkeeping/accruals/manual'
import {
  cancelSchedulesForSource,
  createAccrualSchedule,
  dissolveScheduleNow,
  postDueInstallments,
} from '@/lib/bookkeeping/accruals/service'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { createLogger } from '@/lib/logger'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({
  rest: null as PgRest | null,
  /** The function whose next answer is lost after the database has run it. */
  loseAnswerOf: null as string | null,
}))

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  const rest = (shim.rest ??= createPgRest({ role: 'service_role' }))
  const overPg: typeof fetch = async (input, init) => {
    const answer = await rest.fetch(input, init)
    if (shim.loseAnswerOf && String(input).endsWith(`/rpc/${shim.loseAnswerOf}`)) {
      shim.loseAnswerOf = null
      throw new TypeError('fetch failed')
    }
    return answer
  }
  return {
    ...actual,
    createServiceRoleClient: (_url: string, _key: string, options?: Parameters<typeof actual.createServiceRoleClient>[2]) =>
      actual.createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
        ...options,
        global: { ...options?.global, fetch: overPg },
        realtime: { transport: UnusedRealtimeTransport as never },
      }),
  }
})
vi.mock('@/lib/supabase/server', async (importOriginal) => {
  const serviceClient = await import('@/lib/supabase/service-client')
  return {
    ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
    createServiceClient: () => serviceClient.createServiceRoleClient('', ''),
    createClient: async () => {
      throw new Error('pg-real: no request scope (cookie session) in this test')
    },
  }
})

afterEach(() => {
  const unsupported = shim.rest?.unsupported.splice(0) ?? []
  expect(unsupported).toEqual([])
})

type Line = [account: string, debit: number, credit: number]

/** An aktiebolag with 2025 and 2026 open, and what the walks read back from the database. */
async function seedCompany() {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId, name: 'Test AB', entityType: 'aktiebolag' })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const y2025 = await insertFiscalPeriod({ userId, companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31' })
  const y2026 = await insertFiscalPeriod({ userId, companyId, name: '2026', periodStart: '2026-01-01', periodEnd: '2026-12-31' })
  const supabase = createServiceClientNoCookies()

  return {
    userId,
    companyId,
    supabase,
    ctx: { supabase, companyId, userId, log: createLogger('pg-real') },
    post: async (fiscalPeriodId: string, date: string, description: string, lines: Line[]): Promise<string> => {
      const entry = await createJournalEntry(supabase, companyId, userId, {
        fiscal_period_id: fiscalPeriodId,
        entry_date: date,
        description,
        source_type: 'manual',
        lines: lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
      })
      return entry.id
    },
    y2025,
    y2026,
    lock2025: (locked: boolean) =>
      getPool().query(`UPDATE public.fiscal_periods SET locked_at = CASE WHEN $2 THEN now() END WHERE id = $1`, [y2025, locked]),
    /** Debit less credit on an account, over every verifikat in the books. */
    balance: async (account: string): Promise<number> => {
      const { rows } = await getPool().query(
        `SELECT coalesce(sum(l.debit_amount - l.credit_amount), 0)::float8 AS balance
           FROM public.journal_entry_lines l
           JOIN public.journal_entries e ON e.id = l.journal_entry_id
          WHERE e.company_id = $1 AND e.status IN ('posted', 'reversed') AND l.account_number = $2`,
        [companyId, account],
      )
      return rows[0].balance
    },
    /** Every verifikat of the company, drafts and cancelled ones included. */
    entryCount: async (): Promise<number> => {
      const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1`, [companyId])
      return rows[0].n
    },
    /** The schedule, its months, and how many posted stornos each month's verifikat has. */
    schedule: async (scheduleId: string) => {
      const { rows } = await getPool().query(
        `SELECT s.status AS schedule_status, i.period_month::text AS month, i.status, i.last_error,
                (SELECT count(*)::int FROM public.journal_entries r
                  WHERE r.reverses_id = i.journal_entry_id AND r.status = 'posted') AS stornos
           FROM public.accrual_schedules s
           JOIN public.accrual_schedule_installments i ON i.schedule_id = s.id
          WHERE s.id = $1
          ORDER BY i.period_month`,
        [scheduleId],
      )
      return {
        status: rows[0].schedule_status as string,
        months: rows.map((row) => [row.month, row.status, row.stornos] as [string, string, number]),
        errors: rows.map((row) => row.last_error as string | null),
      }
    },
  }
}

type Books = Awaited<ReturnType<typeof seedCompany>>

const asUser = <T>(run: () => Promise<T>): Promise<T> => runWithActor({ type: 'user' }, run)

/** "Lös upp nu", and the daily posting run, on a schedule with nothing waiting: neither writes anything. */
async function expectNothingToDissolve(books: Books, scheduleId: string) {
  const before = await books.entryCount()
  await expect(
    asUser(() => dissolveScheduleNow(books.supabase, books.companyId, books.userId, scheduleId, { today: '2026-01-21' })),
  ).rejects.toMatchObject({ code: ACCRUAL_NOTHING_TO_DISSOLVE })
  await runWithActor({ type: 'cron' }, () => postDueInstallments(books.supabase, books.companyId, { today: '2026-03-02' }))
  expect(await books.entryCount()).toBe(before)
}

/** A supplier invoice of 12 000 kr of service, December to March: December and January are posted. */
async function serviceInvoice(books: Books) {
  const { supabase, companyId, userId } = books
  const supplierId = randomUUID()
  await getPool().query(`INSERT INTO public.suppliers (id, user_id, company_id, name) VALUES ($1, $2, $3, 'Service AB')`, [supplierId, userId, companyId])
  const invoiceId = randomUUID()
  await getPool().query(
    `INSERT INTO public.supplier_invoices (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date,
                                           due_date, status, currency, subtotal, vat_amount, total, remaining_amount)
     VALUES ($1, $2, $3, $4, 1, 'S-1', '2025-11-15', '2025-12-15', 'registered', 'SEK', 12000, 3000, 15000, 15000)`,
    [invoiceId, userId, companyId, supplierId],
  )
  const schedule = await asUser(async () => {
    const origin = await books.post(books.y2025, '2025-11-15', 'Leverantörsfaktura S-1', [['1710', 12000, 0], ['2641', 3000, 0], ['2440', 0, 15000]])
    return createAccrualSchedule(
      supabase,
      companyId,
      userId,
      {
        direction: 'expense',
        supplierInvoiceId: invoiceId,
        balanceAccount: '1710',
        targetAccount: '6310',
        totalAmountSek: 12000,
        periodStart: '2025-12-01',
        periodEnd: '2026-03-31',
        description: 'Serviceavtal',
      },
      { originJournalEntryId: origin, postingFloorDate: '2025-11-15', today: '2026-01-10' },
    )
  })
  expect(await books.balance('1710')).toBe(6000)
  return { invoiceId, schedule }
}

/** What creditSupplierInvoice writes before it reaches the schedules: the credit's verifikat and the invoice's status. */
async function creditInvoice(books: Books, invoiceId: string) {
  await books.post(books.y2026, '2026-01-20', 'Kreditfaktura S-1', [['1710', 0, 12000], ['2641', 0, 3000], ['2440', 15000, 0]])
  const { error } = await books.supabase
    .from('supplier_invoices')
    .update({ status: 'credited', remaining_amount: 0 })
    .eq('id', invoiceId)
    .eq('company_id', books.companyId)
  expect(error).toBeNull()
}

describe('an undo whose storno falls in a locked year', () => {
  it('the credit of an invoice: active until the last month is stornoed, and finished by a later press', async () => {
    const books = await seedCompany()
    const { supabase, companyId, userId, ctx } = books
    const { invoiceId, schedule } = await serviceInvoice(books)

    // 2025 is locked when the invoice is credited: December cannot be stornoed.
    await books.lock2025(true)
    const credited = await asUser(async () => {
      await creditInvoice(books, invoiceId)
      return cancelSchedulesForSource(supabase, companyId, userId, { supplierInvoiceId: invoiceId }, { reversalDate: '2026-01-20' })
    })
    expect(credited).toEqual({ cancelledSchedules: 0, reversedEntries: 1, failedReversals: 1 })
    expect(await books.balance('1710')).toBe(-3000)

    await expectNothingToDissolve(books, schedule.id)
    expect(await books.schedule(schedule.id)).toMatchObject({
      status: 'active',
      months: [['2025-12-01', 'posted', 0], ['2026-01-01', 'posted', 1], ['2026-02-01', 'cancelled', 0], ['2026-03-01', 'cancelled', 0]],
    })

    // Pressed again while the year is still locked: the same answer, nothing booked.
    const before = await books.entryCount()
    expect(await asUser(() => cancelManualSchedule(ctx, schedule.id, { dryRun: false, today: '2026-01-21' }))).toMatchObject({
      ok: true,
      data: { status: 'active', reversed_entries: 0, failed_reversals: 1 },
    })
    expect(await books.entryCount()).toBe(before)
    expect((await books.schedule(schedule.id)).errors).toEqual([expect.stringContaining('är låst'), null, null, null])

    // The year is unlocked: the press finishes, and only December is stornoed.
    await books.lock2025(false)
    expect(await asUser(() => cancelManualSchedule(ctx, schedule.id, { dryRun: false, today: '2026-01-22' }))).toMatchObject({
      ok: true,
      data: { status: 'cancelled', reversed_entries: 1, failed_reversals: 0 },
    })
    expect(await books.balance('1710')).toBe(0)
    expect(await books.balance('6310')).toBe(0)
    expect(await books.schedule(schedule.id)).toEqual({
      status: 'cancelled',
      months: [['2025-12-01', 'posted', 1], ['2026-01-01', 'posted', 1], ['2026-02-01', 'cancelled', 0], ['2026-03-01', 'cancelled', 0]],
      errors: [null, null, null, null],
    })

    const finished = await books.entryCount()
    expect(await asUser(() => cancelManualSchedule(ctx, schedule.id, { dryRun: false, today: '2026-01-23' }))).toMatchObject({
      ok: false,
      code: 'ACCRUAL_NOT_ACTIVE',
    })
    expect(await books.entryCount()).toBe(finished)
  })

  it('a manual plan whose months were all posted: no longer completed while one of them stands', async () => {
    const books = await seedCompany()
    const { supabase, companyId, userId, ctx } = books
    const schedule = await asUser(async () => {
      const origin = await books.post(books.y2025, '2025-11-15', 'Serviceavtal betalt', [['1710', 6000, 0], ['1930', 0, 6000]])
      return createAccrualSchedule(
        supabase,
        companyId,
        userId,
        {
          direction: 'expense',
          sourceKind: 'manual',
          balanceAccount: '1710',
          targetAccount: '6310',
          totalAmountSek: 6000,
          periodStart: '2025-12-01',
          periodEnd: '2026-01-31',
          description: 'Serviceavtal',
        },
        { originJournalEntryId: origin, postingFloorDate: '2025-11-15', today: '2026-01-10' },
      )
    })
    expect(await books.balance('1710')).toBe(0)
    expect((await books.schedule(schedule.id)).status).toBe('completed')

    await books.lock2025(true)
    expect(await asUser(() => cancelManualSchedule(ctx, schedule.id, { dryRun: false, today: '2026-01-20' }))).toMatchObject({
      ok: true,
      data: { status: 'active', reversed_entries: 1, failed_reversals: 1 },
    })
    // January is back on the account, December is not: neither finished nor undone.
    expect(await books.balance('1710')).toBe(3000)
    expect((await books.schedule(schedule.id)).status).toBe('active')
    await expectNothingToDissolve(books, schedule.id)
    expect((await books.schedule(schedule.id)).status).toBe('active')

    await books.lock2025(false)
    expect(await asUser(() => cancelManualSchedule(ctx, schedule.id, { dryRun: false, today: '2026-01-22' }))).toMatchObject({
      ok: true,
      data: { status: 'cancelled', reversed_entries: 1, failed_reversals: 0 },
    })
    expect(await books.balance('1710')).toBe(6000)
    expect(await books.schedule(schedule.id)).toEqual({
      status: 'cancelled',
      months: [['2025-12-01', 'posted', 1], ['2026-01-01', 'posted', 1]],
      errors: [null, null],
    })
  })
})

describe('a credit that stopped before it reached the schedule', () => {
  it('books no further month of the credited invoice, and is finished by Ångra', async () => {
    const books = await seedCompany()
    const { invoiceId, schedule } = await serviceInvoice(books)
    await asUser(() => creditInvoice(books, invoiceId))
    expect(await books.balance('1710')).toBe(-6000)

    // February and March are due by then, on an invoice that is no longer there.
    await expectNothingToDissolve(books, schedule.id)
    expect(await books.schedule(schedule.id)).toEqual({
      status: 'active',
      months: [['2025-12-01', 'posted', 0], ['2026-01-01', 'posted', 0], ['2026-02-01', 'pending', 0], ['2026-03-01', 'pending', 0]],
      errors: [null, null, expect.stringContaining('inte färdigt ångrad'), expect.stringContaining('inte färdigt ångrad')],
    })

    expect(await asUser(() => cancelManualSchedule(books.ctx, schedule.id, { dryRun: true, today: '2026-01-22' }))).toMatchObject({
      ok: true,
      preview: { cancel_months: ['2026-02-01', '2026-03-01'], reversed_amount: 6000 },
    })
    expect(await asUser(() => cancelManualSchedule(books.ctx, schedule.id, { dryRun: false, today: '2026-01-22' }))).toMatchObject({
      ok: true,
      data: { status: 'cancelled', reversed_entries: 2, failed_reversals: 0 },
    })
    expect(await books.balance('1710')).toBe(0)
    expect(await books.balance('6310')).toBe(0)
    expect(await books.schedule(schedule.id)).toMatchObject({
      status: 'cancelled',
      months: [['2025-12-01', 'posted', 1], ['2026-01-01', 'posted', 1], ['2026-02-01', 'cancelled', 0], ['2026-03-01', 'cancelled', 0]],
    })
  })
})

describe('a commit the database made whose answer never came back', () => {
  it('a month, then the rest: what was booked is the answer, and a second press books nothing', async () => {
    const books = await seedCompany()
    const { supabase, companyId, userId } = books
    const schedule = await asUser(async () => {
      const origin = await books.post(books.y2026, '2026-01-10', 'Serviceavtal betalt', [['1710', 3000, 0], ['1930', 0, 3000]])
      return createAccrualSchedule(
        supabase,
        companyId,
        userId,
        {
          direction: 'expense',
          sourceKind: 'manual',
          balanceAccount: '1710',
          targetAccount: '6310',
          totalAmountSek: 3000,
          periodStart: '2026-02-01',
          periodEnd: '2026-04-30',
          description: 'Serviceavtal',
        },
        { originJournalEntryId: origin, postingFloorDate: '2026-01-10', today: '2026-01-10' },
      )
    })

    shim.loseAnswerOf = 'commit_accrual_installment'
    expect(await runWithActor({ type: 'cron' }, () => postDueInstallments(supabase, companyId, { today: '2026-02-02' }))).toEqual({
      posted: 1,
      failed: 0,
      skipped: 0,
      errors: [],
    })
    expect(await books.balance('1710')).toBe(2000)

    const dissolve = () => asUser(() => dissolveScheduleNow(supabase, companyId, userId, schedule.id, { today: '2026-02-20' }))
    shim.loseAnswerOf = 'commit_accrual_dissolution'
    expect(await dissolve()).toEqual({ journalEntryId: expect.any(String), amount: 2000 })
    expect(shim.loseAnswerOf).toBeNull()
    expect(await books.balance('1710')).toBe(0)
    expect(await books.balance('6310')).toBe(3000)
    expect(await books.schedule(schedule.id)).toEqual({
      status: 'completed',
      months: [['2026-02-01', 'posted', 0], ['2026-03-01', 'posted', 0], ['2026-04-01', 'posted', 0]],
      errors: [null, null, null],
    })

    const booked = await books.entryCount()
    await expect(dissolve()).rejects.toMatchObject({ code: ACCRUAL_SCHEDULE_NOT_ACTIVE })
    expect(await books.entryCount()).toBe(booked)
  })
})

describe('an undo of a month corrected after its year was locked', () => {
  it('takes back the rättelse in the open year, not only the months never corrected', async () => {
    const books = await seedCompany()
    const { supabase, companyId, userId, ctx } = books
    const schedule = await asUser(async () => {
      const origin = await books.post(books.y2025, '2025-11-15', 'Serviceavtal betalt', [['1710', 6000, 0], ['1930', 0, 6000]])
      return createAccrualSchedule(
        supabase,
        companyId,
        userId,
        {
          direction: 'expense',
          sourceKind: 'manual',
          balanceAccount: '1710',
          targetAccount: '6310',
          totalAmountSek: 6000,
          periodStart: '2025-12-01',
          periodEnd: '2026-01-31',
          description: 'Serviceavtal',
        },
        { originJournalEntryId: origin, postingFloorDate: '2025-11-15', today: '2026-01-10' },
      )
    })
    const { rows } = await getPool().query(
      `SELECT journal_entry_id::text AS id FROM public.accrual_schedule_installments WHERE schedule_id = $1 AND period_month = '2025-12-01'`,
      [schedule.id],
    )

    // December belonged on 6320: corrected with Rätta rader once 2025 is locked.
    await books.lock2025(true)
    await asUser(() =>
      correctEntry(
        supabase,
        companyId,
        userId,
        rows[0].id,
        [
          { account_number: '6320', debit_amount: 3000, credit_amount: 0 },
          { account_number: '1710', debit_amount: 0, credit_amount: 3000 },
        ],
        { inFirstOpenPeriodWhenLocked: true },
      ),
    )
    expect(await books.balance('1710')).toBe(0)
    expect(await books.balance('6320')).toBe(3000)

    expect(await asUser(() => cancelManualSchedule(ctx, schedule.id, { dryRun: false, today: '2026-12-31' }))).toMatchObject({
      ok: true,
      data: { status: 'cancelled', reversed_entries: 2, failed_reversals: 0 },
    })
    // The whole amount is back on the balance account, and no cost is left.
    expect(await books.balance('1710')).toBe(6000)
    expect(await books.balance('6320')).toBe(0)
    expect(await books.balance('6310')).toBe(0)
  })
})
