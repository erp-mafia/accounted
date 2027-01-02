/**
 * The räkenskapsår a person's booking opens: the one right after the latest
 * recorded one, at the doors that used to refuse its first invoice, supplier
 * invoice or salary. findFiscalPeriod and the year's insert are the real ones,
 * over rows that behave like the table; only the posting itself is captured.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRowsMockSupabase, makeInvoice, makeSupplierInvoice } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import type { CommitActor } from '@/lib/bookkeeping/actor-context'
import type { CreateJournalEntryInput, SupplierInvoiceItem } from '@/types'

const post = vi.hoisted(() => vi.fn())
vi.mock('../engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../engine')>()
  return { ...actual, createJournalEntry: post, findFiscalPeriod: vi.fn(actual.findFiscalPeriod) }
})
vi.mock('@/lib/api/v1/check-period-lock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/v1/check-period-lock')>()
  return { ...actual, checkPeriodLock: vi.fn(actual.checkPeriodLock) }
})

import {
  checkBookingPeriod,
  fiscalPeriodForBooking,
  fiscalPeriodForInvoiceIssue,
  fiscalPeriodForInvoicePreview,
  fiscalPeriodForPreview,
  withOpenedFiscalYear,
} from '../booking-period'
import { toEntryPreview } from '../entry-preview'
import { commitBulkBooking, commitCounterpartySetoff, commitExpensePayoutBatch, commitMatchBatchAllocation, findFiscalPeriod } from '../engine'
import { BookkeepingDatabaseError } from '../errors'
import { codeOf } from './unopened-year'
import { openNextFiscalYear } from '../next-fiscal-year'
import { checkPeriodLock } from '@/lib/api/v1/check-period-lock'
import {
  buildInvoiceJournalEntryInput,
  createCreditNoteJournalEntry,
  createInvoiceJournalEntry,
  createInvoicePaymentJournalEntry,
} from '../invoice-entries'
import { planExpenseClaim } from '@/lib/expenses/expense-claims-service'
import { createMigratedDeductionEntry, createRotRutPayoutEntry, createRotRutReclaimEntry } from '../rot-rut-entries'
import { createSupplierInvoicePaymentEntry, createSupplierInvoiceRegistrationEntry } from '../supplier-invoice-entries'

const COMPANY = 'company-1'
const PERSON: CommitActor = { type: 'user', userId: 'user-1' }
/** The recurring invoice run, for the person who set up the schedule. */
const RECURRING: CommitActor = { type: 'cron', label: 'cron.recurring_invoices', opensFiscalYearFor: 'user-1' }
const OPENED = { start: '2027-01-01', end: '2027-12-31' }

type Year = { id: string; period_start: string; period_end: string; is_closed?: boolean; locked_at?: string | null }
const YEAR_2026: Year = { id: 'fy-2026', period_start: '2026-01-01', period_end: '2026-12-31' }

/** The company's books; `onInsert` answers the year's insert in place of storing it. */
function books(
  options: {
    years?: Year[]
    role?: string
    entityType?: string
    lockedThrough?: string
    onInsert?: (years: Record<string, unknown>[]) => unknown
  } = {},
) {
  const years: Record<string, unknown>[] = (options.years ?? [YEAR_2026]).map((year) => ({
    company_id: COMPANY,
    is_closed: false,
    locked_at: null,
    previous_period_id: null,
    ...year,
  }))
  const writes: { table: string; method: string; row: unknown }[] = []
  const { supabase } = createRowsMockSupabase(
    {
      fiscal_periods: years,
      companies: [{ id: COMPANY, entity_type: options.entityType ?? 'aktiebolag' }],
      company_settings: [{ company_id: COMPANY, bookkeeping_locked_through: options.lockedThrough ?? null }],
      company_members: [{ company_id: COMPANY, user_id: 'user-1', role: options.role ?? 'owner' }],
      chart_of_accounts: [],
      invoices: [],
    },
    writes,
    {
      answerWrite: ({ table, method, row }) => {
        if (table !== 'fiscal_periods' || method !== 'insert') return undefined
        if (options.onInsert) return options.onInsert(years) as never
        const added = { id: 'fy-2027', is_closed: false, locked_at: null, ...(row as Record<string, unknown>) }
        years.push(added)
        return { data: added, error: null }
      },
    },
  )
  const created = () => writes.filter((w) => w.table === 'fiscal_periods' && w.method === 'insert').map((w) => w.row)
  return { supabase: supabase as never, created }
}

const book = (db: ReturnType<typeof books>, date: string, actor: CommitActor = PERSON) =>
  runWithActor(actor, () => fiscalPeriodForBooking(db.supabase, COMPANY, date))

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-16T10:00:00Z') })
  post.mockImplementation(async (_db: unknown, _company: string, _user: string, input: CreateJournalEntryInput) => ({ id: 'je-1', ...input }))
})
afterEach(() => {
  vi.useRealTimers()
})

describe('fiscalPeriodForBooking', () => {
  it('opens the year after the latest one, chained to it and named as every door names it', async () => {
    const db = books()
    expect(await book(db, '2027-01-04')).toBe('fy-2027')
    expect(db.created()).toEqual([
      {
        company_id: COMPANY,
        user_id: 'user-1',
        name: 'Räkenskapsår 2027',
        period_start: '2027-01-01',
        period_end: '2027-12-31',
        previous_period_id: 'fy-2026',
      },
    ])
    // The next booking finds it.
    expect(await book(db, '2027-01-05')).toBe('fy-2027')
    expect(db.created()).toHaveLength(1)
  })

  it('follows a brutet räkenskapsår, and a calendar year in an enskild firma', async () => {
    const broken = books({ years: [{ id: 'fy', period_start: '2025-07-01', period_end: '2026-06-30' }] })
    await book(broken, '2026-12-16')
    expect(broken.created()).toMatchObject([{ period_start: '2026-07-01', period_end: '2027-06-30' }])

    const firma = books({ entityType: 'enskild_firma' })
    await book(firma, '2027-01-04')
    expect(firma.created()).toMatchObject([{ period_start: '2027-01-01', period_end: '2027-12-31' }])
  })

  it.each([
    ['more than three months ahead', '2027-04-01', [YEAR_2026]],
    ['two years after the latest one', '2026-12-16', [{ id: 'fy', period_start: '2024-01-01', period_end: '2024-12-31' }]],
    ['before the first one', '2025-06-01', [YEAR_2026]],
    ['in a closed one', '2026-12-16', [{ ...YEAR_2026, is_closed: true }]],
    [
      'in a gap between two',
      '2025-06-01',
      [{ id: 'fy-2024', period_start: '2024-01-01', period_end: '2024-12-31' }, YEAR_2026],
    ],
    ['when none is recorded', '2026-12-16', []],
  ] as [string, string, Year[]][])('opens nothing for a date %s', async (_case, date, years) => {
    const db = books({ years })
    expect(await book(db, date)).toBeNull()
    expect(db.created()).toEqual([])
  })

  it.each([
    ['a scheduled run', { type: 'cron', label: 'cron.other' } as CommitActor, 'owner'],
    ['the recurring invoice run outside the issue of its invoice', RECURRING, 'owner'],
    ['the system booking a payment nobody confirmed', { type: 'system', userId: 'user-1' } as CommitActor, 'owner'],
    ['a viewer', PERSON, 'viewer'],
    ['the invoicing role', PERSON, 'invoicer'],
    ['someone outside the company', { type: 'user', userId: 'user-2' } as CommitActor, 'owner'],
  ])('opens nothing for %s', async (_case, actor, role) => {
    const db = books({ role })
    expect(await book(db, '2027-01-04', actor)).toBeNull()
    expect(db.created()).toEqual([])
  })

  it('opens it for a key that books, as the bank door does', async () => {
    const db = books()
    expect(await book(db, '2027-01-04', { type: 'api_key', label: 'Nyckel', userId: 'user-1' })).toBe('fy-2027')
  })

  it('takes the year a booking at the same moment opened when its own insert is refused', async () => {
    const db = books({
      onInsert: (years) => {
        years.push({ id: 'fy-other', company_id: COMPANY, is_closed: false, locked_at: null, period_start: OPENED.start, period_end: OPENED.end })
        return { data: null, error: { code: '23P01', message: 'conflicting key value violates exclusion constraint' } }
      },
    })
    expect(await book(db, '2027-01-04')).toBe('fy-other')
    expect(db.created()).toHaveLength(1)
  })

  it.each([
    ['aktiebolag', '2026-03-01', null],
    ['ekonomisk_forening', '2026-09-01', null],
    ['enskild_firma', '2026-01-01', 'fy-2027'],
    ['enskild_firma', '2026-06-30', 'fy-2027'],
    ['enskild_firma', '2026-07-01', null],
  ])('after a first year in %s that started %s answers %s', async (entityType, period_start, expected) => {
    const years = [{ id: 'fy-2026', period_start, period_end: '2026-12-31' }]
    const db = books({ years, entityType })
    expect(await book(db, '2027-01-04')).toBe(expected)
    expect(db.created()).toHaveLength(expected ? 1 : 0)
    // The preview answers as the booking does.
    const preview = await runWithActor(PERSON, () => checkBookingPeriod(books({ years, entityType }).supabase, COMPANY, '2027-01-04'))
    expect(preview).toEqual(expected ? { locked: false, opens_fiscal_year: OPENED } : { locked: false, reason: 'no_fiscal_period' })
  })

  it.each(['owner', 'invoicer'])(
    'looks again when another booking opened the year between its two reads (%s)',
    async (role) => {
      const opened = { id: 'fy-other', period_start: OPENED.start, period_end: OPENED.end }
      const db = books({ role, years: [YEAR_2026, opened] })
      await runWithActor(PERSON, async () => {
        // The first look ran before the other booking's year was there.
        vi.mocked(findFiscalPeriod).mockResolvedValueOnce(null)
        expect(await fiscalPeriodForBooking(db.supabase, COMPANY, '2027-01-04')).toBe('fy-other')
        vi.mocked(findFiscalPeriod).mockResolvedValueOnce(null)
        expect(await fiscalPeriodForPreview(db.supabase, COMPANY, '2027-01-04')).toBe('fy-other')
        vi.mocked(checkPeriodLock).mockResolvedValueOnce({ locked: false, reason: 'no_fiscal_period' })
        expect(await checkBookingPeriod(db.supabase, COMPANY, '2027-01-04')).toEqual({ locked: false, fiscal_period_id: 'fy-other' })
      })
      expect(db.created()).toEqual([])
    },
  )

  it('answers no year when the database refuses the new one', async () => {
    const db = books({ onInsert: () => ({ data: null, error: { message: 'sie import holds the company' } }) })
    expect(await book(db, '2027-01-04')).toBeNull()
  })
})

describe('a day behind the lock date, in a year nobody has opened', () => {
  const locked = { lockedThrough: '2027-01-31' }

  it('is refused as the posting is in a year that is there, and opens no year, up to the lock date itself', async () => {
    for (const date of ['2027-01-04', '2027-01-31']) {
      const db = books(locked)
      const refusal = await book(db, date).catch((err: unknown) => err)
      // What the engine throws when enforce_company_lock_date refuses the draft, in the trigger's words
      // (migration 20260401200000): the doors tell refusals apart by the class, the code and the text.
      expect(refusal).toBeInstanceOf(BookkeepingDatabaseError)
      expect(refusal).toMatchObject({
        operation: 'create_draft_entry',
        cause: `Bokföringen är låst t.o.m. 2027-01-31. Kan inte skapa verifikation med datum ${date}.`,
        pgCode: 'P0001',
        code: 'PERIOD_LOCKED',
      })
      expect(db.created()).toEqual([])
    }
    const db = books(locked)
    expect(await book(db, '2027-02-01')).toBe('fy-2027')
    expect(db.created()).toHaveLength(1)
  })

  it('is refused at the issue of an invoice too, for everyone who opens the year there', async () => {
    for (const [actor, role] of [[PERSON, 'invoicer'], [RECURRING, 'owner']] as const) {
      const db = books({ ...locked, role })
      const issue = runWithActor(actor, () => fiscalPeriodForInvoiceIssue(db.supabase, COMPANY, '2027-01-04'))
      expect(await issue.catch(codeOf)).toBe('PERIOD_LOCKED')
      expect(db.created()).toEqual([])
    }
  })

  it('does not stop what opens the year and posts nothing in it', async () => {
    const db = books(locked)
    const delivery = runWithActor(PERSON, () => openNextFiscalYear(db.supabase, COMPANY, '2027-01-04', 'customer_invoice', { posts: false }))
    expect(await delivery).toBe(true)
    expect(db.created()).toHaveLength(1)
  })

  it('keeps the refusal it had where the booking opens no year', async () => {
    expect(await book(books({ ...locked, role: 'viewer' }), '2027-01-04')).toBeNull()
    expect(await book(books(locked), '2026-12-16')).toBe('fy-2026')
    expect(await book(books({ ...locked, years: [{ ...YEAR_2026, is_closed: true }] }), '2026-12-16')).toBeNull()
  })

  it('opens none when the lock date cannot be read, and can be tried again', async () => {
    const db = books()
    const read = (db.supabase as { from: (table: string) => unknown }).from
    Object.assign(db.supabase, {
      from: (table: string) => {
        if (table !== 'company_settings') return read(table)
        const answer = Promise.resolve({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
        const chain = { select: () => chain, eq: () => chain, maybeSingle: () => answer }
        return chain
      },
    })
    expect(await book(db, '2027-01-04').catch(codeOf)).toBe('BOOKKEEPING_DATABASE_ERROR')
    expect(db.created()).toEqual([])
  })
})

describe('fiscalPeriodForInvoiceIssue', () => {
  const issue = (db: ReturnType<typeof books>, actor: CommitActor, date = '2027-01-04') =>
    runWithActor(actor, () => fiscalPeriodForInvoiceIssue(db.supabase, COMPANY, date))

  it.each([
    ['a person who keeps the books', PERSON, 'member'],
    ['the invoicing role', PERSON, 'invoicer'],
    ["the invoicing role's key", { type: 'api_key', label: 'Nyckel', userId: 'user-1' } as CommitActor, 'invoicer'],
    ['the recurring invoice run for the person who set up the schedule', RECURRING, 'owner'],
    ['the recurring invoice run for someone who now has the invoicing role', RECURRING, 'invoicer'],
  ])('opens the year for %s, in their name', async (_case, actor, role) => {
    const db = books({ role })
    expect(await issue(db, actor)).toBe('fy-2027')
    expect(db.created()).toMatchObject([{ user_id: 'user-1', period_start: '2027-01-01', period_end: '2027-12-31' }])
    // A credit's check of its date answers as the issue does.
    const verdict = await runWithActor(actor, () => checkBookingPeriod(books({ role }).supabase, COMPANY, '2027-01-04', 'customer_invoice'))
    expect(verdict).toEqual({ locked: false, opens_fiscal_year: OPENED })
    // So does the preview of the verifikat, which creates nothing.
    const preview = books({ role })
    expect(await runWithActor(actor, () => fiscalPeriodForInvoicePreview(preview.supabase, COMPANY, '2027-01-04'))).toBe('')
    expect(preview.created()).toEqual([])
  })

  it.each([
    ['a viewer', PERSON, 'viewer'],
    ['any other scheduled run', { type: 'cron', label: 'cron.other' } as CommitActor, 'owner'],
    ['the system', { type: 'system', userId: 'user-1', opensFiscalYearFor: 'user-1' } as CommitActor, 'owner'],
    ['a recurring run whose person only reads the books', RECURRING, 'viewer'],
    ['a recurring run whose person has left the company', { ...RECURRING, opensFiscalYearFor: 'user-2' } as CommitActor, 'owner'],
  ])('opens nothing for %s', async (_case, actor, role) => {
    const db = books({ role })
    expect(await issue(db, actor)).toBeNull()
    expect(db.created()).toEqual([])
  })

  it.each([
    ['more than three months ahead', '2027-04-01', [YEAR_2026]],
    ['two years after the latest one', '2028-01-04', [YEAR_2026]],
    ['after a first year that can still be extended', '2027-01-04', [{ ...YEAR_2026, period_start: '2026-03-01' }]],
    ['in a closed year', '2026-12-16', [{ ...YEAR_2026, is_closed: true }]],
    ['in a locked year', '2026-12-16', [{ ...YEAR_2026, locked_at: '2026-12-01T00:00:00Z' }]],
  ] as [string, string, Year[]][])('keeps every other limit for both: %s', async (_case, date, years) => {
    for (const [actor, role] of [[PERSON, 'invoicer'], [RECURRING, 'owner']] as const) {
      const db = books({ role, years })
      await issue(db, actor, date)
      expect(db.created()).toEqual([])
    }
  })
})

describe('a preview opens nothing and says which year the booking opens', () => {
  it('answers the year in the verdict and in the previewed verifikat', async () => {
    const db = books()
    await runWithActor(PERSON, async () => {
      expect(await fiscalPeriodForPreview(db.supabase, COMPANY, '2027-01-04')).toBe('')
      expect(await checkBookingPeriod(db.supabase, COMPANY, '2027-01-04')).toEqual({ locked: false, opens_fiscal_year: OPENED })

      const invoice = makeInvoice({ invoice_date: '2027-01-04' })
      const input = await buildInvoiceJournalEntryInput(db.supabase, COMPANY, invoice, 'aktiebolag', 'Kund', {
        findPeriod: fiscalPeriodForPreview,
      })
      const preview = await withOpenedFiscalYear(db.supabase, COMPANY, toEntryPreview(input!))
      expect(preview).toMatchObject({ entry_date: '2027-01-04', opens_fiscal_year: OPENED })
      expect(preview).not.toHaveProperty('fiscal_period_id')
    })
    expect(db.created()).toEqual([])
  })

  it('keeps every other verdict as it was', async () => {
    const db = books({ years: [{ ...YEAR_2026, locked_at: '2026-12-01T00:00:00Z' }] })
    await runWithActor(PERSON, async () => {
      expect(await checkBookingPeriod(db.supabase, COMPANY, '2026-12-16')).toMatchObject({ locked: true, reason: 'period_locked_at_set' })
      expect(await checkBookingPeriod(db.supabase, COMPANY, '2028-01-04')).toEqual({ locked: false, reason: 'no_fiscal_period' })
      expect(await fiscalPeriodForPreview(db.supabase, COMPANY, '2028-01-04')).toBeNull()
    })
  })
})

describe('the doors that refused the first booking of the year', () => {
  const invoice = makeInvoice({ invoice_date: '2027-01-04' })
  const supplierInvoice = makeSupplierInvoice({ invoice_date: '2027-01-04' })
  const items = [{ description: 'Hyra', line_total: 1000, vat_rate: 0.25, vat_amount: 250, account_number: '5010' }] as SupplierInvoiceItem[]
  type Db = ReturnType<typeof books>['supabase']

  it.each([
    ['a customer invoice', (db: Db) => createInvoiceJournalEntry(db, COMPANY, 'user-1', invoice, 'aktiebolag')],
    [
      'a customer payment',
      (db: Db) =>
        createInvoicePaymentJournalEntry(db, COMPANY, 'user-1', invoice, '2027-01-04', undefined, undefined, undefined, '1930'),
    ],
    [
      'a supplier invoice',
      (db: Db) => createSupplierInvoiceRegistrationEntry(db, COMPANY, 'user-1', supplierInvoice, items, 'swedish_business'),
    ],
    [
      'a supplier payment',
      (db: Db) => createSupplierInvoicePaymentEntry(db, COMPANY, 'user-1', supplierInvoice, 1250, '2027-01-04', undefined, undefined, '1930'),
    ],
  ])('%s is booked in the year it opened', async (_door, act) => {
    const db = books()
    const entry = await runWithActor(PERSON, () => act(db.supabase))
    expect(entry).not.toBeNull()
    expect(post.mock.calls[0][3]).toMatchObject({ fiscal_period_id: 'fy-2027', entry_date: '2027-01-04' })
    expect(db.created()).toHaveLength(1)

    // A scheduled run meets the refusal it always did, with nothing posted.
    const scheduled = books()
    post.mockClear()
    expect(await runWithActor({ type: 'cron' }, () => act(scheduled.supabase))).toBeNull()
    expect(post).not.toHaveBeenCalled()
  })

  it('for the invoicing role and the recurring run, only an invoice and its credit note open the year', async () => {
    const creditNote = makeInvoice({ invoice_date: '2027-01-04', subtotal: -1000, vat_amount: -250, total: -1250, credited_invoice_id: 'inv-0' })
    for (const [actor, role] of [[PERSON, 'invoicer'], [RECURRING, 'owner']] as const) {
      const run = async (act: (db: Db) => Promise<unknown>) => {
        const db = books({ role })
        await runWithActor(actor, () => act(db.supabase))
        return db.created().length
      }
      expect(await run((db) => createInvoiceJournalEntry(db, COMPANY, 'user-1', invoice, 'aktiebolag'))).toBe(1)
      expect(await run((db) => createCreditNoteJournalEntry(db, COMPANY, 'user-1', creditNote, 'aktiebolag'))).toBe(1)
      expect(
        await run((db) => createInvoicePaymentJournalEntry(db, COMPANY, 'user-1', invoice, '2027-01-04', undefined, undefined, undefined, '1930')),
      ).toBe(0)
      expect(
        await run((db) => createSupplierInvoiceRegistrationEntry(db, COMPANY, 'user-1', supplierInvoice, items, 'swedish_business')),
      ).toBe(0)
    }
  })
})

describe('ROT and RUT', () => {
  type Db = ReturnType<typeof books>['supabase']
  const claim = { requestId: 'req-1', requestName: 'ROT 1', deductionType: 'rot' } as const
  const payout = (db: Db, more: Partial<Parameters<typeof createRotRutPayoutEntry>[3]> = {}) =>
    createRotRutPayoutEntry(db, COMPANY, 'user-1', { ...claim, paymentDate: '2027-01-04', amount: 3000, bankAccount: '1930', ...more })

  it.each([
    ['a payout from Skatteverket', (db: Db) => payout(db)],
    [
      'a share it refused',
      (db: Db) =>
        createRotRutReclaimEntry(db, COMPANY, 'user-1', {
          ...claim,
          bookingDate: '2027-01-04',
          legs: [{ invoiceId: 'inv-1', invoiceNumber: '1', amount: 500 }],
        }),
    ],
    [
      "a migrated invoice's deduction",
      (db: Db) =>
        createMigratedDeductionEntry(db, COMPANY, 'user-1', {
          invoiceId: 'inv-1',
          invoiceNumber: '1',
          deductionType: 'rot',
          amount: 3000,
          bookingDate: '2027-01-04',
        }),
    ],
  ])('%s is booked in the year it opened, and opens none behind the lock date', async (_door, act) => {
    const db = books()
    await runWithActor(PERSON, () => act(db.supabase))
    expect(post.mock.calls[0][3]).toMatchObject({ fiscal_period_id: 'fy-2027', entry_date: '2027-01-04' })
    expect(db.created()).toHaveLength(1)

    const scheduled = books()
    post.mockClear()
    await expect(runWithActor({ type: 'cron' }, () => act(scheduled.supabase))).rejects.toThrow('No open fiscal period found')
    expect(post).not.toHaveBeenCalled()

    const locked = books({ lockedThrough: '2027-01-31' })
    expect(await runWithActor(PERSON, () => act(locked.supabase)).catch(codeOf)).toBe('PERIOD_LOCKED')
    expect(locked.created()).toEqual([])
    expect(post).not.toHaveBeenCalled()
  })

  it('a payout whose verifikat cannot be built opens nothing', async () => {
    const db = books()
    const recognition = { amount: 4000, lines: [] }
    await expect(runWithActor(PERSON, () => payout(db.supabase, { recognition }))).rejects.toThrow('Invalid revenue recognition')
    expect(db.created()).toEqual([])
  })
})

describe('an expense claim', () => {
  const claim = {
    claimant_name: 'Anna Andersson',
    description: 'Tågbiljett',
    expense_date: '2027-01-04',
    amount: 106,
    vat_amount: 6,
    currency: 'SEK',
    expense_account: '5810',
  } as Parameters<typeof planExpenseClaim>[2]

  it('is planned in the year it opens, which only the registration opens', async () => {
    const dry = books()
    const preview = await runWithActor(PERSON, () => planExpenseClaim(dry.supabase, COMPANY, claim, { dryRun: true }))
    expect(preview).toMatchObject({ ok: true, plan: { fiscalPeriodId: '' } })
    expect(dry.created()).toEqual([])

    const db = books()
    const planned = await runWithActor(PERSON, () => planExpenseClaim(db.supabase, COMPANY, claim))
    expect(planned).toMatchObject({ ok: true, plan: { fiscalPeriodId: 'fy-2027' } })
    expect(db.created()).toHaveLength(1)
  })
})

describe('the posting RPCs', () => {
  type Db = ReturnType<typeof books>['supabase']
  const bulk = { txIds: ['tx-1'], existingJournalEntryId: null, newEntry: { description: 'Avgifter', lines: [] } } as never

  function withRpc(answers: unknown[], lockedThrough?: string) {
    const db = books({ lockedThrough })
    const rpc = vi.fn(async () => ({ data: answers.shift() ?? null, error: null }))
    Object.assign(db.supabase, { rpc })
    return { ...db, rpc }
  }

  it('are asked once more when the booking opened the year they missed', async () => {
    const db = withRpc([{ ok: false, code: 'BULK_BOOK_NO_FISCAL_PERIOD', details: { tx_date: '2027-01-04' } }, { ok: true, mode: 'link_existing' }])
    const answer = await runWithActor(PERSON, () => commitBulkBooking(db.supabase, COMPANY, 'user-1', bulk))
    expect(answer).toEqual({ data: { ok: true, mode: 'link_existing' }, error: null })
    expect(db.created()).toHaveLength(1)
    expect(db.rpc).toHaveBeenCalledTimes(2)
  })

  it('take the day from the booking when the refusal does not name it', async () => {
    const db = withRpc([{ ok: false, code: 'FISCAL_PERIOD_NOT_FOUND' }, { ok: true }])
    const payout = { claimIds: ['c-1'], payoutDate: '2027-01-04', cashAccount: '1930', notes: null, transactionId: null }
    const answer = await runWithActor(PERSON, () => commitExpensePayoutBatch(db.supabase, COMPANY, 'user-1', payout))
    expect(answer.data).toEqual({ ok: true })
    expect(db.created()).toHaveLength(1)
  })

  it('a kvittning is booked in the year it opened, and not asked again when it is refused for something else', async () => {
    const setoff = (db: ReturnType<typeof withRpc>) =>
      runWithActor(PERSON, () =>
        commitCounterpartySetoff(db.supabase, COMPANY, 'user-1', {
          setoffId: 'so-1',
          invoiceId: 'inv-1',
          supplierInvoiceId: 'si-1',
          amount: 500,
          setoffDate: '2027-01-04',
          note: null,
        }),
      )
    const db = withRpc([{ ok: false, code: 'SETOFF_NO_FISCAL_PERIOD' }, { ok: true }])
    expect((await setoff(db)).data).toEqual({ ok: true })
    expect(db.created()).toHaveLength(1)

    const refused = withRpc([{ ok: false, code: 'SETOFF_LEDGER_MISMATCH' }])
    expect((await setoff(refused)).data).toEqual({ ok: false, code: 'SETOFF_LEDGER_MISMATCH' })
    expect(refused.rpc).toHaveBeenCalledTimes(1)
    expect(refused.created()).toEqual([])
  })

  it.each([
    [
      'a row booked in bulk',
      { ok: false, code: 'BULK_BOOK_NO_FISCAL_PERIOD', details: { tx_date: '2027-01-04' } },
      (db: Db) => commitBulkBooking(db, COMPANY, 'user-1', bulk),
    ],
    [
      'a payment matched with several invoices',
      { ok: false, code: 'BATCH_NO_FISCAL_PERIOD', details: { tx_date: '2027-01-04' } },
      (db: Db) => commitMatchBatchAllocation(db, COMPANY, 'user-1', { transactionId: 'tx-1', allocations: [] }),
    ],
    [
      'utlägg paid back',
      { ok: false, code: 'FISCAL_PERIOD_NOT_FOUND' },
      (db: Db) =>
        commitExpensePayoutBatch(db, COMPANY, 'user-1', { claimIds: ['c-1'], payoutDate: '2027-01-04', cashAccount: '1930', notes: null, transactionId: null }),
    ],
  ])('%s on a day behind the lock date opens no year, and is not asked again', async (_case, refusal, commit) => {
    const db = withRpc([refusal, { ok: true }], '2027-01-31')
    const { data, error } = await runWithActor(PERSON, () => commit(db.supabase))
    // As the RPC's own error when the lock date refuses its verifikat.
    expect(data).toBeNull()
    expect(codeOf(error)).toBe('PERIOD_LOCKED')
    expect(db.created()).toEqual([])
    expect(db.rpc).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['another refusal', { ok: false, code: 'BULK_BOOK_PERIOD_LOCKED', details: { tx_date: '2027-01-04' } }],
    ['a date past the next year', { ok: false, code: 'BULK_BOOK_NO_FISCAL_PERIOD', details: { tx_date: '2028-01-04' } }],
  ])('are not asked again after %s', async (_case, refusal) => {
    const db = withRpc([refusal])
    const answer = await runWithActor(PERSON, () => commitBulkBooking(db.supabase, COMPANY, 'user-1', bulk))
    expect(answer.data).toEqual(refusal)
    expect(db.rpc).toHaveBeenCalledTimes(1)
    expect(db.created()).toEqual([])
  })
})
