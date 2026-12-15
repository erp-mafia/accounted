/**
 * A momsredovisning booked before its period is over books, with a warning:
 * on the dry run the approver reads, on the booking, and on the approval card
 * (the staged compliance note).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { VatSettlementProposal } from '@/lib/reports/vat-settlement'

vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  createJournalEntry: vi.fn(),
  findFiscalPeriod: vi.fn(),
}))
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: vi.fn(async () => ({ locked: false })) }))
vi.mock('@/lib/reports/vat-settlement', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/vat-settlement')>()),
  buildVatSettlementProposal: vi.fn(),
}))

const { createJournalEntry, findFiscalPeriod } = await import('@/lib/bookkeeping/engine')
const { buildVatSettlementProposal, settlementBeforePeriodEnd } = await import('@/lib/reports/vat-settlement')
const { bookVatSettlement } = await import('../vat-settlement-booking')
const { vatBookSettlement } = await import('@/lib/operations/vat-settlement')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never

const Q4: VatSettlementProposal = {
  period: { type: 'quarterly', year: 2026, period: 4, start: '2026-10-01', end: '2026-12-31' },
  period_label: 'Kvartal 4 2026',
  entry_date: '2026-12-31',
  entry_date_reason: null,
  description: 'Momsredovisning Kvartal 4 2026',
  lines: [
    { account_number: '2611', debit_amount: 2500, credit_amount: 0 },
    { account_number: '2641', debit_amount: 0, credit_amount: 500 },
    { account_number: '2650', debit_amount: 0, credit_amount: 2000, line_description: 'Moms att betala' },
  ],
  filed_net: 2000,
  rounding_amount: 0,
  is_empty: false,
  partly_settled: false,
  existing_entries: [],
}

/** Swedish noon of `day`, so the Stockholm calendar day is `day` whatever the runner's zone. */
function today(day: string) {
  vi.setSystemTime(new Date(`${day}T11:00:00Z`))
}

function ctx() {
  const { supabase } = createTableMockSupabase({ business_events: { data: null } })
  return { supabase: supabase as never, companyId: COMPANY, userId: USER, log }
}

const INPUT = { period_type: 'quarterly' as const, year: 2026, period: 4 }

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.mocked(findFiscalPeriod).mockResolvedValue('00000000-0000-4000-8000-00000000f001')
  vi.mocked(buildVatSettlementProposal).mockResolvedValue(Q4)
  vi.mocked(createJournalEntry).mockImplementation(async (_sb, _c, _u, input) => ({
    id: 'je-1',
    voucher_series: 'A',
    voucher_number: 7,
    entry_date: input.entry_date,
  }) as never)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('settlementBeforePeriodEnd', () => {
  it('holds through the period\'s last day and lifts the day after', () => {
    expect(settlementBeforePeriodEnd('2026-12-31', '2026-12-14')).toBe(true)
    expect(settlementBeforePeriodEnd('2026-12-31', '2026-12-31')).toBe(true)
    expect(settlementBeforePeriodEnd('2026-12-31', '2027-01-01')).toBe(false)
  })
})

describe('bookVatSettlement before the period has ended', () => {
  it('the dry run books nothing and warns, naming the period and its last day', async () => {
    today('2026-12-14')
    const outcome = await bookVatSettlement(ctx(), INPUT, { dryRun: true })
    expect(outcome.ok && outcome.dryRun).toBe(true)
    const preview = (outcome as { preview: Record<string, unknown> }).preview
    const warnings = preview.warnings as Array<{ code: string; message_sv: string; message_en: string }>
    expect(warnings.map((w) => w.code)).toEqual(['VAT_SETTLEMENT_PERIOD_NOT_ENDED'])
    expect(warnings[0]!.message_sv).toContain('Kvartal 4 2026 är inte slut förrän 2026-12-31')
    expect(warnings[0]!.message_en).toContain('does not end until 2026-12-31')
    expect(createJournalEntry).not.toHaveBeenCalled()
  })

  it('the booking goes through and says the same', async () => {
    today('2026-12-31')
    const outcome = await bookVatSettlement(ctx(), INPUT)
    expect(outcome.ok).toBe(true)
    expect(createJournalEntry).toHaveBeenCalledTimes(1)
    const warnings = (outcome as { warnings?: Array<{ code: string }> }).warnings ?? []
    expect(warnings.map((w) => w.code)).toEqual(['VAT_SETTLEMENT_PERIOD_NOT_ENDED'])
  })

  it('says nothing once the period is over', async () => {
    today('2027-01-01')
    const dry = await bookVatSettlement(ctx(), INPUT, { dryRun: true })
    expect((dry as { preview: Record<string, unknown> }).preview.warnings).toBeUndefined()
    const booked = await bookVatSettlement(ctx(), INPUT)
    expect((booked as { warnings?: unknown }).warnings).toBeUndefined()
  })

  it('the approval card carries the warning as its compliance note', async () => {
    today('2026-12-14')
    const dry = await bookVatSettlement(ctx(), INPUT, { dryRun: true })
    const preview = (dry as { preview: Record<string, unknown> }).preview
    const extras = vatBookSettlement.mcp?.stage?.extras?.(INPUT, preview)
    expect(extras?.complianceNote).toContain('Kvartal 4 2026 är inte slut förrän 2026-12-31')
    expect(vatBookSettlement.mcp?.stage?.extras?.(INPUT, { ...preview, warnings: undefined })).toEqual({})
  })
})
