/**
 * gnubok_create_voucher dated on a locked date (crm#1923).
 *
 * The tool stages it (the person may unlock first), and used to answer with
 * period_status: locked in the envelope and a message that read like any
 * other: "call approve". The approval is then refused by the lock triggers.
 * The message now says the date is locked, that the proposal cannot be
 * approved as it stands, and the two ways on. Nothing about the lock is
 * stored on the proposal: the approval queue reads it when it lists the row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const mockVoucherGuard = vi.hoisted(() => vi.fn())
vi.mock('@/lib/bookkeeping/voucher-warnings-guard', () => ({
  runVoucherWarningsGuard: (...args: unknown[]) => mockVoucherGuard(...args),
  recordVoucherWarningsAcknowledged: vi.fn(),
}))

const mockFindFiscalPeriod = vi.hoisted(() => vi.fn())
vi.mock('@/lib/bookkeeping/engine', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/engine')>('@/lib/bookkeeping/engine')
  return { ...actual, findFiscalPeriod: (...args: unknown[]) => mockFindFiscalPeriod(...args) }
})

vi.mock('@/lib/vat/voucher-vat-impact', () => ({
  previewVoucherVatDeclaration: vi.fn().mockResolvedValue({
    status: 'ok', vat_period: null, counted: true, excluded_as: null, rutor_change: {},
    summary: 'Påverkar ingen ruta i momsdeklarationen.',
  }),
}))

import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { tools } from '../server'

const createVoucher = tools.find((t) => t.name === 'gnubok_create_voucher')!

const VOUCHER = {
  entry_date: '2026-10-05',
  description: 'Periodisering hyra',
  lines: [
    { account_number: '5010', debit_amount: 1000 },
    { account_number: '1930', credit_amount: 1000 },
  ],
}

type Staged = {
  staged: boolean
  message: string
  period_status?: { status: string; lock_date: string | null }
}

type Enqueue = (result: { data?: unknown; error?: unknown }) => void

/** The tool's reads up to the period check: the account gate over the two lines. */
function enqueueVoucherReads(enqueue: Enqueue) {
  enqueue({
    data: [
      { account_number: '5010', account_name: 'Lokalhyra', is_active: true },
      { account_number: '1930', account_name: 'Företagskonto', is_active: true },
    ],
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockVoucherGuard.mockResolvedValue({ ok: true, acknowledged: [] })
  mockFindFiscalPeriod.mockResolvedValue('fp-2026')
})

describe('gnubok_create_voucher: a date behind the company lock date', () => {
  it('stages, and the message says the date is locked, that approval is refused and what to do', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueueVoucherReads(enqueue)
    enqueue({ data: { bookkeeping_locked_through: '2026-10-31' } }) // period check: company lock date
    enqueue({ data: { id: 'fp-2026' } }) // period check: the year, for context
    enqueue({ data: { id: 'op-locked-1' } }) // pending_operations insert

    const result = (await createVoucher.execute(VOUCHER, 'company-1', 'user-1', supabase as never)) as Staged

    expect(result.staged).toBe(true)
    expect(result.period_status).toMatchObject({ status: 'locked', lock_date: '2026-10-31' })
    // Right after "Staged as ...", before the approval guidance it qualifies.
    expect(result.message).toMatch(
      /^Staged as pending_operation op-locked-1 \(risk: high\)\. PERIOD LOCKED: 2026-10-05 is on or before the company lock date \(bookkeeping is locked through 2026-10-31\)/,
    )
    expect(result.message).toContain('cannot be approved as it stands')
    expect(result.message).toContain('refused with PERIOD_LOCKED and nothing is booked')
    expect(result.message).toContain('stage it again with a date in an open period')
    expect(result.message).toContain('the user moves the lock date back first')

    // The lock is read when the queue lists the proposal, never stored with it:
    // a stored verdict would outlive an unlock.
    const [inserted] = findCall('pending_operations', 'insert') as [{ preview_data: Record<string, unknown>; params: { entry_date: string } }]
    expect(inserted.params.entry_date).toBe('2026-10-05')
    expect(inserted.preview_data).not.toHaveProperty('period_status')
    expect(inserted.preview_data.compliance_warning).not.toMatch(/PERIOD LOCKED/)
  })
})

describe('gnubok_create_voucher: an open date', () => {
  it('stages with the message it always had', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueVoucherReads(enqueue)
    enqueue({ data: { bookkeeping_locked_through: '2026-09-30' } })
    enqueue({ data: { id: 'fp-2026', is_closed: false, locked_at: null } })
    enqueue({ data: { id: 'op-open-1' } })

    const result = (await createVoucher.execute(VOUCHER, 'company-1', 'user-1', supabase as never)) as Staged

    expect(result.staged).toBe(true)
    expect(result.period_status).toMatchObject({ status: 'open' })
    expect(result.message).toMatch(/^Staged as pending_operation op-open-1 \(risk: high\)\. This posts in the books\./)
    expect(result.message).not.toMatch(/PERIOD (LOCKED|CLOSED)/)
  })
})

describe('gnubok_create_voucher: a date in the year after the latest one', () => {
  it('stages, opens nothing, and says which räkenskapsår the approval opens', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-16T10:00:00Z') })
    mockFindFiscalPeriod.mockResolvedValue(null)
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    for (let read = 0; read < 2; read++) {
      enqueue({ data: [{ period_start: '2026-01-01', period_end: '2026-12-31' }] })
      enqueue({ data: { role: 'owner' } })
    }
    enqueueVoucherReads(enqueue)
    enqueue({ data: { bookkeeping_locked_through: null } })
    enqueue({ data: null }) // period check: no year covers the date
    enqueue({ data: { id: 'op-next-1' } })

    const result = (await runWithActor({ type: 'mcp_oauth', userId: 'user-1' }, () =>
      createVoucher.execute({ ...VOUCHER, entry_date: '2027-01-04' }, 'company-1', 'user-1', supabase as never),
    )) as Staged
    vi.useRealTimers()

    expect(result.staged).toBe(true)
    const [inserted] = findCall('pending_operations', 'insert') as [{ preview_data: Record<string, unknown>; params: Record<string, unknown> }]
    expect(inserted.preview_data.opens_fiscal_year).toEqual({ start: '2027-01-01', end: '2027-12-31' })
    // The approval looks the year up by its date.
    expect(inserted.params.fiscal_period_id).toBeUndefined()
    expect(findCall('fiscal_periods', 'insert')).toBeUndefined()
  })

  it('refuses an opening balance there that leaves accounts out, before anybody is asked to approve it (#5524)', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-16T10:00:00Z') })
    mockFindFiscalPeriod.mockResolvedValue(null)
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    for (let read = 0; read < 2; read++) {
      enqueue({ data: [{ period_start: '2026-01-01', period_end: '2026-12-31' }] })
      enqueue({ data: { role: 'owner' } })
    }
    enqueue({ data: [{ account_number: '1510', balance: 250 }] })

    const staged = runWithActor({ type: 'mcp_oauth', userId: 'user-1' }, () =>
      createVoucher.execute(
        {
          entry_date: '2027-01-01',
          description: 'Aktieägartillskott',
          is_opening_balance: true,
          lines: [
            { account_number: '1930', debit_amount: 40000 },
            { account_number: '2093', credit_amount: 40000 },
          ],
        },
        'company-1',
        'user-1',
        supabase as never,
      ),
    )
    await expect(staged).rejects.toMatchObject({ code: 'OB_LEAVES_ACCOUNTS_OUT', message: expect.stringContaining('1510') })
    vi.useRealTimers()

    expect(supabase.rpc).toHaveBeenCalledWith('opening_balance_accounts_left_out', expect.objectContaining({ p_period_start: '2027-01-01' }))
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })
})
