import { describe, it, expect, vi, beforeEach } from 'vitest'
import { BY_THE_PERSON, codeOf, lockedThroughJanuary, lookupsOver, opened, PERSON, TODAY, unopenedBooks } from '@/lib/bookkeeping/__tests__/unopened-year'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'

const requireAdminMock = vi.fn()
vi.mock('@/lib/operations/access', () => ({
  requireCompanyAdmin: (...args: unknown[]) => requireAdminMock(...args),
}))

const activateMock = vi.fn()
const createAccountMock = vi.fn()
vi.mock('@/lib/bookkeeping/chart-of-accounts-service', () => ({
  activateAccounts: (...args: unknown[]) => activateMock(...args),
  createAccount: (...args: unknown[]) => createAccountMock(...args),
}))

const createDraftMock = vi.fn()
const findPeriodMock = vi.fn()
vi.mock('@/lib/bookkeeping/engine', () => ({
  createDraftEntry: (...args: unknown[]) => createDraftMock(...args),
  findFiscalPeriod: (...args: unknown[]) => findPeriodMock(...args),
}))

// Balance per account through the date, from the IB on: the huvudbok figure.
const balances = new Map<string, number | null>()
vi.mock('@/lib/bookkeeping/ledger-balance', () => ({
  findOpeningBalanceFloor: vi.fn(async () => null),
  sumAccountBalance: vi.fn(async (_s: unknown, _c: unknown, account: string) =>
    balances.has(account) ? balances.get(account) : 0,
  ),
}))

const resolveMock = vi.fn()
const deriveMock = vi.fn()
vi.mock('../skattekonto-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../skattekonto-account')>()),
  resolveSkattekontoAccount: (...args: unknown[]) => resolveMock(...args),
  deriveSkattekontoAccountFromBooks: (...args: unknown[]) => deriveMock(...args),
}))

// Whether the books run the skattekonto: the reader is tested in
// skattekonto-in-books.test.ts; here it answers what each test says.
const inBooksMock = vi.fn()
vi.mock('@/lib/company/skattekonto-in-books', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/skattekonto-in-books')>()),
  readSkattekontoInBooks: (...args: unknown[]) => inBooksMock(...args),
}))

import {
  createSkattekontoTransferDraft,
  getSkattekontoAccountState,
  setSkattekontoAccount,
  setSkattekontoInBooks,
} from '../skattekonto-account-service'

const COMPANY = 'company-1'
const USER = 'user-1'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger

function ctxWith(supabase: unknown) {
  return { supabase: supabase as never, companyId: COMPANY, userId: USER, log }
}

beforeEach(() => {
  vi.clearAllMocks()
  balances.clear()
  requireAdminMock.mockResolvedValue(null)
  activateMock.mockResolvedValue({ ok: true, data: { accounts: [], activated: 0, reactivated: 0, skipped: 1, unknown: [] } })
  createAccountMock.mockResolvedValue({ ok: true, data: {} })
  resolveMock.mockResolvedValue('1630')
  deriveMock.mockResolvedValue(null)
  findPeriodMock.mockResolvedValue('fp-2026')
  createDraftMock.mockResolvedValue({ id: 'je-draft' })
  inBooksMock.mockResolvedValue(true)
})

describe('getSkattekontoAccountState', () => {
  it('shows an enskild firma both accounts, what the books say and what sits on each', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: null } })
    deriveMock.mockResolvedValue('2012')
    balances.set('1630', 0)
    balances.set('2012', 1234.5)

    const outcome = await getSkattekontoAccountState(ctxWith(supabase), { asOf: '2026-10-14' })

    expect(outcome).toEqual({
      ok: true,
      data: {
        entity_type: 'enskild_firma',
        account: '1630',
        chosen: null,
        choices: ['1630', '2012'],
        books_suggest: '2012',
        as_of: '2026-10-14',
        balances: [
          { account: '1630', balance: 0 },
          { account: '2012', balance: 1234.5 },
        ],
        in_books: true,
        may_stay_outside_books: true,
      },
    })
  })

  it('offers an aktiebolag 1630 only, and no way to keep the skattekonto outside the books', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'aktiebolag', skattekonto_account: null } })
    const outcome = await getSkattekontoAccountState(ctxWith(supabase))
    expect(outcome.ok && !outcome.dryRun && outcome.data.choices).toEqual(['1630'])
    expect(outcome.ok && !outcome.dryRun && outcome.data.may_stay_outside_books).toBe(false)
  })

  it('says when an enskild firma keeps its skattekonto outside the books', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: null } })
    inBooksMock.mockResolvedValue(false)
    const outcome = await getSkattekontoAccountState(ctxWith(supabase))
    expect(outcome).toMatchObject({ ok: true, data: { in_books: false, may_stay_outside_books: true } })
  })

  it('fails rather than show a balance it could not read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: null } })
    balances.set('2012', null)
    const outcome = await getSkattekontoAccountState(ctxWith(supabase))
    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
  })
})

describe('setSkattekontoAccount', () => {
  it('stores 2012 for an enskild firma, adds 2012 to the chart with the K1 name, and says what stays on 1630', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: null } }) // before
    enqueue({ data: { company_id: COMPANY } }) // update
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: '2012' } }) // after
    balances.set('1630', 500)
    activateMock.mockResolvedValue({ ok: true, data: { accounts: [], activated: 0, reactivated: 0, skipped: 0, unknown: ['2012'] } })
    resolveMock.mockResolvedValueOnce('1630').mockResolvedValueOnce('2012')

    const outcome = await setSkattekontoAccount(ctxWith(supabase), '2012')

    expect(outcome.ok).toBe(true)
    if (!outcome.ok || outcome.dryRun) throw new Error('expected data')
    expect(outcome.data).toMatchObject({ previous_account: '1630', left_on_previous: 500 })
    expect(outcome.data.state).toMatchObject({ account: '2012', chosen: '2012' })
    expect(findCalls('company_settings', 'update')).toEqual([[{ skattekonto_account: '2012' }]])
    expect(createAccountMock).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: COMPANY }),
      expect.objectContaining({
        account_number: '2012',
        account_name: 'Avräkning för skatter och avgifter (skattekonto)',
        account_type: 'equity',
        plan_type: 'k1',
      }),
    )
    // Nothing in the ledger moves: no verifikat of any kind.
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('refuses 2012 for an aktiebolag, with the accounts it allows', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'aktiebolag', skattekonto_account: null } })
    const outcome = await setSkattekontoAccount(ctxWith(supabase), '2012')
    expect(outcome).toMatchObject({
      ok: false,
      code: 'SKATTEKONTO_ACCOUNT_NOT_ALLOWED',
      details: { allowed: ['1630'], entity_type: 'aktiebolag' },
    })
    expect(findCalls('company_settings', 'update')).toEqual([])
  })

  it('refuses any other account before reading anything', async () => {
    const { supabase } = createQueuedMockSupabase()
    const outcome = await setSkattekontoAccount(ctxWith(supabase), '1930')
    expect(outcome).toMatchObject({ ok: false, code: 'SKATTEKONTO_ACCOUNT_NOT_ALLOWED' })
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('is for owners and admins only', async () => {
    const { supabase } = createQueuedMockSupabase()
    requireAdminMock.mockResolvedValue({ ok: false, code: 'FORBIDDEN', messageSv: 'Bara ägare' })
    const outcome = await setSkattekontoAccount(ctxWith(supabase), '2012')
    expect(outcome).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('a dry run writes nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: null } })
    const outcome = await setSkattekontoAccount(ctxWith(supabase), '2012', { dryRun: true })
    expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { account: '2012', previous_account: '1630' } })
    expect(findCalls('company_settings', 'update')).toEqual([])
    expect(activateMock).not.toHaveBeenCalled()
  })
})

describe('createSkattekontoTransferDraft', () => {
  it('drafts, never posts, one verifikat moving what is left on 1630 to 2012', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: '2012' } })
    resolveMock.mockResolvedValue('2012')
    balances.set('1630', 1234.5)

    const outcome = await createSkattekontoTransferDraft(ctxWith(supabase), { entry_date: '2026-10-14' })

    expect(outcome).toEqual({
      ok: true,
      created: true,
      data: { journal_entry_id: 'je-draft', entry_date: '2026-10-14', from_account: '1630', to_account: '2012', amount: 1234.5 },
    })
    const [, , , input] = createDraftMock.mock.calls[0]
    expect(input).toMatchObject({ fiscal_period_id: 'fp-2026', entry_date: '2026-10-14', source_type: 'manual' })
    expect(input.lines).toEqual([
      expect.objectContaining({ account_number: '2012', debit_amount: 1234.5, credit_amount: 0 }),
      expect.objectContaining({ account_number: '1630', debit_amount: 0, credit_amount: 1234.5 }),
    ])
  })

  it('moves a credit balance the other way round', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: '1630' } })
    balances.set('2012', -800)
    await createSkattekontoTransferDraft(ctxWith(supabase), { entry_date: '2026-10-14' })
    const [, , , input] = createDraftMock.mock.calls[0]
    expect(input.lines).toEqual([
      expect.objectContaining({ account_number: '2012', debit_amount: 800, credit_amount: 0 }),
      expect.objectContaining({ account_number: '1630', debit_amount: 0, credit_amount: 800 }),
    ])
  })

  it('refuses when nothing is left on the old account, or no open period covers the date', async () => {
    const empty = createQueuedMockSupabase()
    empty.enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: '2012' } })
    resolveMock.mockResolvedValue('2012')
    expect(await createSkattekontoTransferDraft(ctxWith(empty.supabase))).toMatchObject({
      ok: false,
      code: 'SKATTEKONTO_TRANSFER_NOTHING_TO_MOVE',
    })

    // No open period covers the date, e.g. early January before the company
    // has created the new räkenskapsår: the user is told the year is missing,
    // never that the books are locked.
    const noYear = createQueuedMockSupabase()
    noYear.enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: '2012' } })
    balances.set('1630', 10)
    findPeriodMock.mockResolvedValue(null)
    expect(await createSkattekontoTransferDraft(ctxWith(noYear.supabase), { entry_date: '2027-01-05' })).toEqual({
      ok: false,
      code: 'NO_OPEN_PERIOD_FOR_DATE',
      details: { entry_date: '2027-01-05' },
    })
    expect(createDraftMock).not.toHaveBeenCalled()
  })

  it('opens the räkenskapsår a person dates the transfer in, once nothing else refuses it', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: TODAY })
    try {
      resolveMock.mockResolvedValue('2012')
      balances.set('1630', 10)
      const draft = async (entry_date: string, lock = {}) => {
        const db = unopenedBooks(COMPANY, {
          company_settings: [{ company_id: COMPANY, entity_type: 'enskild_firma', skattekonto_account: '2012', ...lock }],
        })
        findPeriodMock.mockImplementation(lookupsOver(db.years).findFiscalPeriod)
        const outcome = await runWithActor(PERSON, () => createSkattekontoTransferDraft(ctxWith(db.supabase), { entry_date })).catch(codeOf)
        return { outcome, years: opened(db.years()) }
      }
      expect(await draft('2027-01-04')).toMatchObject({ outcome: { ok: true, data: { journal_entry_id: 'je-draft' } }, years: BY_THE_PERSON })
      expect(createDraftMock.mock.calls[0][3]).toMatchObject({ fiscal_period_id: 'fy-2027', entry_date: '2027-01-04' })

      createDraftMock.mockClear()
      expect(await draft('2028-01-04')).toMatchObject({ outcome: { ok: false, code: 'NO_OPEN_PERIOD_FOR_DATE' }, years: [] })
      expect(await draft('2027-01-04', lockedThroughJanuary(COMPANY)[0])).toEqual({ outcome: 'PERIOD_LOCKED', years: [] })
      activateMock.mockResolvedValue({ ok: false, code: 'ACCOUNT_ACTIVATION_FAILED' })
      expect(await draft('2027-01-04')).toEqual({ outcome: { ok: false, code: 'ACCOUNT_ACTIVATION_FAILED' }, years: [] })
      expect(createDraftMock).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('has nothing to move for an aktiebolag, whose skattekonto only ever runs 1630', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'aktiebolag', skattekonto_account: null } })
    expect(await createSkattekontoTransferDraft(ctxWith(supabase))).toMatchObject({
      ok: false,
      code: 'SKATTEKONTO_TRANSFER_NOTHING_TO_MOVE',
    })
  })
})

describe('setSkattekontoInBooks', () => {
  it('keeps an enskild firma\'s skattekonto outside the books, and moves nothing in the ledger', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: null } }) // before
    enqueue({ data: { company_id: COMPANY } }) // update
    enqueue({ data: { entity_type: 'enskild_firma', skattekonto_account: null } }) // after
    inBooksMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

    const outcome = await setSkattekontoInBooks(ctxWith(supabase), false)

    expect(outcome).toMatchObject({ ok: true, data: { previous_in_books: true, state: { in_books: false } } })
    expect(findCalls('company_settings', 'update')).toEqual([[{ skattekonto_in_books: false }]])
    expect(createDraftMock).not.toHaveBeenCalled()
    expect(activateMock).not.toHaveBeenCalled()
  })

  it('refuses to keep an aktiebolag\'s skattekonto outside the books, and writes nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'aktiebolag', skattekonto_account: null } })
    const outcome = await setSkattekontoInBooks(ctxWith(supabase), false)
    expect(outcome).toMatchObject({
      ok: false,
      code: 'SKATTEKONTO_IN_BOOKS_REQUIRED',
      details: { entity_type: 'aktiebolag' },
    })
    expect(findCalls('company_settings', 'update')).toEqual([])
  })

  it('lets any company run the skattekonto in the books', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { entity_type: 'aktiebolag', skattekonto_account: null } })
    enqueue({ data: { company_id: COMPANY } })
    enqueue({ data: { entity_type: 'aktiebolag', skattekonto_account: null } })
    const outcome = await setSkattekontoInBooks(ctxWith(supabase), true)
    expect(outcome).toMatchObject({ ok: true, data: { previous_in_books: true, state: { in_books: true } } })
    expect(findCalls('company_settings', 'update')).toEqual([[{ skattekonto_in_books: true }]])
  })

  it('is for owners and admins only', async () => {
    const { supabase } = createQueuedMockSupabase()
    requireAdminMock.mockResolvedValue({ ok: false, code: 'FORBIDDEN', messageSv: 'Bara ägare' })
    const outcome = await setSkattekontoInBooks(ctxWith(supabase), false)
    expect(outcome).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(supabase.from).not.toHaveBeenCalled()
  })
})
