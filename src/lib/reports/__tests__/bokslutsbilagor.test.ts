import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const listAccountsMock = vi.fn()
const snapshotMock = vi.fn()
const specMock = vi.fn()
const latestSignoffsMock = vi.fn()
const attachmentsMock = vi.fn()
const checklistMock = vi.fn()

vi.mock('@/lib/reconciliation/service', () => ({
  listReconciliationAccounts: (...args: unknown[]) => listAccountsMock(...args),
}))
vi.mock('@/lib/reconciliation/manual-reconciliation', async () => {
  const actual = await vi.importActual<typeof import('@/lib/reconciliation/manual-reconciliation')>('@/lib/reconciliation/manual-reconciliation')
  return {
    ...actual,
    loadBalanceSheetSnapshot: (...args: unknown[]) => snapshotMock(...args),
    loadSpecificationAmounts: (...args: unknown[]) => specMock(...args),
  }
})
vi.mock('@/lib/reconciliation/signoff-store', async () => {
  const actual = await vi.importActual<typeof import('@/lib/reconciliation/signoff-store')>('@/lib/reconciliation/signoff-store')
  return { ...actual, getLatestSignoffs: (...args: unknown[]) => latestSignoffsMock(...args) }
})
vi.mock('@/lib/reconciliation/attachments-store', () => ({
  listAttachmentRowsInRange: (...args: unknown[]) => attachmentsMock(...args),
}))
vi.mock('@/lib/bokslut/checklist', () => ({
  buildBokslutChecklist: (...args: unknown[]) => checklistMock(...args),
}))

import { generateBokslutsbilagor } from '../bokslutsbilagor'

const COMPANY = 'company-1'
const PERIOD = { id: 'fy-2026', name: 'Räkenskapsår 2026', period_start: '2026-01-01', period_end: '2026-12-31' }

function account(overrides: Record<string, unknown>) {
  return {
    account_key: 'manual:2350',
    kind: 'manual',
    account_number: '2350',
    name: 'Banklån',
    currency: 'SEK',
    logo_url: null,
    source: { type: 'manual', synced_at: null, stale: false },
    status: null,
    superseded_by: null,
    signed_off_through: null,
    ...overrides,
  }
}

function signoffRow(overrides: Record<string, unknown>) {
  return {
    id: 's1',
    account_key: 'manual:2350',
    through_date: '2026-12-31',
    external_balance: -250000,
    ledger_balance: -250000,
    unexplained_difference: 0,
    note: 'Enligt engagemangsbesked',
    signed_by: 'u1',
    signed_at: '2027-01-10T08:00:00Z',
    reopened_at: null,
    reopened_by: null,
    reopen_reason: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const m of [listAccountsMock, snapshotMock, specMock, latestSignoffsMock, attachmentsMock, checklistMock]) m.mockReset()
  listAccountsMock.mockResolvedValue([
    account({ account_key: 'bank:11111111-1111-4111-8111-111111111111', kind: 'bank', account_number: '1930', name: 'Företagskonto' }),
    account({ account_key: 'manual:1510', account_number: '1510', name: 'Kundfordringar' }),
    account({}),
  ])
  snapshotMock.mockResolvedValue({
    period: PERIOD,
    as_of: '2026-12-31',
    rows: new Map([
      ['1930', { account_number: '1930', account_name: 'Företagskonto', opening_balance: 50000, movement: 12000, closing_balance: 62000 }],
      ['1510', { account_number: '1510', account_name: 'Kundfordringar', opening_balance: 8000, movement: 4000, closing_balance: 12000 }],
      ['2350', { account_number: '2350', account_name: 'Banklån', opening_balance: -260000, movement: 10000, closing_balance: -250000 }],
    ]),
  })
  specMock.mockResolvedValue(new Map([['1510', { amount: 11500, unconverted_fx_count: 0 }]]))
  latestSignoffsMock.mockResolvedValue(new Map([['bank:11111111-1111-4111-8111-111111111111', signoffRow({ id: 's-bank', account_key: 'bank:11111111-1111-4111-8111-111111111111', through_date: '2026-11-30', external_balance: 61000, ledger_balance: 61000, note: null, signed_by: 'u2' })]]))
  attachmentsMock.mockResolvedValue([
    { id: 'a1', account_key: 'manual:2350', through_date: '2026-12-31', file_name: 'engagemangsbesked.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_bucket: 'documents', storage_path: 'x', sha256: 'ab'.repeat(32), note: null, uploaded_by: 'u1', uploaded_at: '2027-01-09T08:00:00Z', removed_at: null, removed_by: null, removed_reason: null },
    { id: 'a2', account_key: 'manual:2350', through_date: '2026-12-31', file_name: 'fel.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_bucket: 'documents', storage_path: 'y', sha256: 'cd'.repeat(32), note: null, uploaded_by: 'u1', uploaded_at: '2027-01-09T08:00:00Z', removed_at: '2027-01-09T09:00:00Z', removed_by: 'u1', removed_reason: 'fel fil' },
  ])
  checklistMock.mockResolvedValue({
    period: PERIOD,
    items: [{ key: 'inventory_valued', group: 'vardering', label_sv: 'Varulager', label_en: 'Inventory', auto: false, auto_state: null, stored_state: 'done', effective_state: 'done', note: null, done_by: 'u1', done_at: '2027-01-06T08:00:00Z' }],
    summary: { total: 1, done: 1, not_applicable: 0, open: 0 },
  })
})

describe('generateBokslutsbilagor', () => {
  it('builds one bilaga per account from the snapshot, the sign-offs, the specification and the files', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD }) // fiscal period
    enqueue({ data: { name: 'Exempel Redovisning AB', org_number: '5577889909' } }) // company
    enqueue({ data: [signoffRow({})] }) // sign-offs on the balansdag

    const report = await generateBokslutsbilagor(supabase as never, COMPANY, 'fy-2026', {
      userId: 'u1',
      appVersion: '1.2.3',
      resolveUserLabels: async (ids) => new Map(ids.map((id) => [id, `${id}@example.se`])),
    })
    expect(report).not.toBeNull()
    expect(report!.company).toEqual({ name: 'Exempel Redovisning AB', org_number: '5577889909' })
    expect(report!.accounts.map((a) => a.account_number)).toEqual(['1930', '1510', '2350'])

    const [bank, ar, loan] = report!.accounts
    // Bank: latest sign-off is not the balansdag, so it is flagged; the outside balance is unknown for the balansdag.
    expect(bank).toMatchObject({ closing_balance: 62000, external_balance: null, difference: null })
    expect(bank.signoff).toMatchObject({ on_balansdag: false, through_date: '2026-11-30', signed_by_label: 'u2@example.se' })
    // AR: system specification, difference against the booked balance.
    expect(ar).toMatchObject({ external_balance: 11500, closing_balance: 12000, difference: 500, external_label_sv: 'Kundreskontra, öppna fakturor' })
    expect(ar.signoff).toBeNull()
    // Loan: stated balance from the balansdag sign-off, one active file, one removed.
    expect(loan).toMatchObject({ opening_balance: -260000, movement: 10000, closing_balance: -250000, external_balance: -250000, difference: 0 })
    expect(loan.signoff).toMatchObject({ on_balansdag: true, note: 'Enligt engagemangsbesked', signed_by_label: 'u1@example.se' })
    expect(loan.attachments.map((a) => [a.file_name, a.removed_at != null])).toEqual([['engagemangsbesked.pdf', false], ['fel.pdf', true]])

    expect(report!.summary).toEqual({ accounts: 3, signed_on_balansdag: 1, signed_other_date: 1, unsigned: 1, attachments: 1 })
    expect(report!.checklist.items[0]).toMatchObject({ key: 'inventory_valued', state: 'done', done_by_label: 'u1@example.se' })
    expect(report!.app_version).toBe('1.2.3')
    // The checklist gets the pärm's own account list instead of reading it again.
    expect(checklistMock).toHaveBeenCalledWith(supabase, COMPANY, 'u1', 'fy-2026', { accounts: expect.any(Promise) })
    expect(await checklistMock.mock.calls[0][4].accounts).toBe(await listAccountsMock.mock.results[0].value)
    expect(listAccountsMock).toHaveBeenCalledWith(supabase, COMPANY, {
      today: '2026-12-31',
      windowFrom: '2026-01-01',
      windowTo: '2026-12-31',
      balanceSheet: expect.any(Promise),
    })
  })

  it('reads the reconciliation for the year: each read once, with the balansdag and the provider accounts', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD })
    enqueue({ data: { name: 'X', org_number: null } })
    enqueue({ data: [] })
    await generateBokslutsbilagor(supabase as never, COMPANY, 'fy-2026', { userId: 'u1' })

    expect(listAccountsMock).toHaveBeenCalledExactlyOnceWith(supabase, COMPANY, {
      today: '2026-12-31',
      windowFrom: '2026-01-01',
      windowTo: '2026-12-31',
      balanceSheet: expect.any(Promise),
    })
    // The list's manual accounts are computed on the pärm's own snapshot.
    expect(await listAccountsMock.mock.calls[0][2].balanceSheet).toBe(await snapshotMock.mock.results[0].value)
    expect(snapshotMock).toHaveBeenCalledExactlyOnceWith(supabase, COMPANY, '2026-12-31')
    expect(latestSignoffsMock).toHaveBeenCalledExactlyOnceWith(supabase, COMPANY)
    expect(attachmentsMock).toHaveBeenCalledExactlyOnceWith(supabase, COMPANY, '2026-01-01', '2026-12-31', { includeRemoved: true })
    // Only the manual accounts with a system specification: 1510, not the bank's 1930 or the loan.
    expect(specMock).toHaveBeenCalledExactlyOnceWith(supabase, COMPANY, await snapshotMock.mock.results[0].value, new Set(['1510']))
  })

  it('skips the readiness-derived checklist items without a user, and returns null for a foreign period', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD })
    enqueue({ data: { name: 'X', org_number: null } })
    enqueue({ data: [] })
    await generateBokslutsbilagor(supabase as never, COMPANY, 'fy-2026')
    expect(checklistMock).toHaveBeenCalledWith(supabase, COMPANY, '', 'fy-2026', { readiness: null, accounts: expect.any(Promise) })

    enqueue({ data: null })
    enqueue({ data: null })
    expect(await generateBokslutsbilagor(supabase as never, COMPANY, 'nope')).toBeNull()
  })

  // It used to come out without the balances, the sign-offs or the files, and
  // so said that a signed account was not signed and had no underlag.
  it.each([
    ['the balances', () => snapshotMock.mockRejectedValue(new Error('tb down')), 'tb down'],
    ['the latest sign-offs', () => latestSignoffsMock.mockRejectedValue(new Error('signoffs down')), 'signoffs down'],
    ['the files', () => attachmentsMock.mockRejectedValue(new Error('files down')), 'files down'],
    ['the account list', () => listAccountsMock.mockRejectedValue(new Error('list down')), 'list down'],
    ['a specification', () => specMock.mockResolvedValue(new Map([['1510', new Error('ar ledger down')]])), 'ar ledger down'],
  ])('fails when %s could not be read', async (_what, fail, message) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD })
    enqueue({ data: { name: 'X', org_number: null } })
    enqueue({ data: [signoffRow({})] })
    fail()
    await expect(generateBokslutsbilagor(supabase as never, COMPANY, 'fy-2026', { userId: 'u1' })).rejects.toThrow(message)
  })

  it('fails when the sign-offs on the balansdag, the company or the year could not be read', async () => {
    const failed = { data: null, error: { message: 'boom' } }
    const reads = [{ data: PERIOD }, { data: { name: 'X', org_number: null } }, { data: [] }]
    for (const broken of [0, 1, 2]) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      reads.forEach((read, i) => enqueue(i === broken ? failed : read))
      await expect(generateBokslutsbilagor(supabase as never, COMPANY, 'fy-2026', { userId: 'u1' })).rejects.toThrow('boom')
    }
  })
})
