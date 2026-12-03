import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  assessSarskildLoneskatt,
  calculateSarskildLoneskatt,
  SLP_RATE,
} from '../tax-provision/sarskild-loneskatt-calculator'
import type { ProposedDisposition } from '../types'

type LineFixture = { account_number: string; debit_amount: number; credit_amount: number }
type EntryFixture = {
  id: string
  status: 'posted' | 'reversed' | 'draft' | 'cancelled'
  company_id?: string
  fiscal_period_id?: string
  source_type?: string
  description?: string
  reverses_id?: string
  correction_of_id?: string
  lines: LineFixture[]
}

function makeSupabaseWithEntries(entries: EntryFixture[], period: { closingEntryId?: string } = {}) {
  const tables: Record<string, Record<string, unknown>[]> = {
    fiscal_periods: [{ id: 'fp', company_id: 'co', closing_entry_id: period.closingEntryId ?? null }],
    journal_entries: entries.map(({ lines: _lines, ...entry }) => ({
      company_id: 'co', fiscal_period_id: 'fp', ...entry,
    })),
    journal_entry_lines: entries.flatMap((entry) => entry.lines.map((line, index) => ({
      id: `${entry.id}-${index}`, journal_entry_id: entry.id, ...line,
    }))),
  }
  // Apply the real query's filters to fixtures. Returning canned line rows
  // hid the bug by including reversed originals even when the query did not.
  const from = vi.fn((table: string) => {
    if (!(table in tables)) throw new Error(`Unexpected table: ${table}`)
    let rows = [...tables[table]]
    const builder = {
      select: vi.fn(() => builder),
      eq: vi.fn((column: string, value: unknown) => {
        rows = rows.filter((row) => row[column] === value)
        return builder
      }),
      in: vi.fn((column: string, values: unknown[]) => {
        rows = rows.filter((row) => values.includes(row[column]))
        return builder
      }),
      order: vi.fn((column: string) => {
        rows.sort((a, b) => String(a[column]).localeCompare(String(b[column])))
        return builder
      }),
      range: vi.fn((start: number, end: number) => {
        rows = rows.slice(start, end + 1)
        return builder
      }),
      maybeSingle: vi.fn(async () => ({ data: rows[0] ?? null, error: null })),
      then: (resolve: (value: { data: typeof rows; error: null }) => void) =>
        resolve({ data: rows, error: null }),
    }
    return builder
  })
  return { from } as unknown as Parameters<
    typeof calculateSarskildLoneskatt
  >[0]
}

function makeSupabaseWithPensionLines(
  rows: Array<{ account_number?: string; debit_amount: number; credit_amount: number }>,
) {
  return makeSupabaseWithEntries([{
    id: 'entry-1',
    status: 'posted',
    lines: rows.map((row) => ({ account_number: '7410', ...row })),
  }])
}

/** Balanced vouchers, with negative amounts representing storno credits. */
function pensionEntry(
  id: string,
  status: EntryFixture['status'],
  pension: number,
  slp = 0,
  scope: Pick<EntryFixture, 'company_id' | 'fiscal_period_id'> = {},
): EntryFixture {
  return {
    id, status, ...scope,
    lines: ([['7412', pension], ['1930', -pension], ['7533', slp], ['2514', -slp]] as const)
      .filter(([, amount]) => amount !== 0)
      .map(([account_number, amount]) => ({
        account_number, debit_amount: Math.max(amount, 0), credit_amount: Math.max(-amount, 0),
      })),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('calculateSarskildLoneskatt', () => {
  it('applies 24.26% to pension costs and posts 7533/2514', async () => {
    const supabase = makeSupabaseWithPensionLines([
      { debit_amount: 50_000, credit_amount: 0 },
      { debit_amount: 30_000, credit_amount: 0 },
    ])

    const result = await calculateSarskildLoneskatt(supabase, 'co', 'fp')

    expect(result).not.toBeNull()
    // base = 80_000, × 0.2426 = 19_408
    expect(result!.amount).toBe(19_408)
    expect(result!.lines[0].account_number).toBe('7533')
    expect(result!.lines[1].account_number).toBe('2514')
  })

  it('returns null when there are no pension costs', async () => {
    const supabase = makeSupabaseWithPensionLines([])
    const result = await calculateSarskildLoneskatt(supabase, 'co', 'fp')
    expect(result).toBeNull()
  })

  it('honors manual adjustment for pensionsavsättning on 2210', async () => {
    const supabase = makeSupabaseWithPensionLines([])
    const result = await calculateSarskildLoneskatt(supabase, 'co', 'fp', {
      manualAdjustment: 100_000,
    })
    expect(result).not.toBeNull()
    // 100_000 × 0.2426 = 24_260
    expect(result!.amount).toBe(24_260)
  })

  it('nets debits against credits (refund of pension premium reduces base)', async () => {
    const supabase = makeSupabaseWithPensionLines([
      { debit_amount: 50_000, credit_amount: 0 },
      { debit_amount: 0, credit_amount: 10_000 },
    ])
    const result = await calculateSarskildLoneskatt(supabase, 'co', 'fp')
    expect(result).not.toBeNull()
    // base = 40_000, × 0.2426 = 9_704
    expect(result!.amount).toBe(9_704)
  })

  it('subtracts SLP already posted to 7533 during the year (apply_slp on supplier invoices)', async () => {
    // 100 000 kr premies booked during the year: 40 000 kr of them were
    // flagged apply_slp, so 40 000 × 0.2426 = 9 704 kr already sits on 7533.
    // The year-end proposal must cover ONLY the remaining 60 000 kr.
    const supabase = makeSupabaseWithPensionLines([
      { account_number: '7412', debit_amount: 100_000, credit_amount: 0 },
      { account_number: '7533', debit_amount: 9_704, credit_amount: 0 },
    ])
    const result = await calculateSarskildLoneskatt(supabase, 'co', 'fp')
    expect(result).not.toBeNull()
    // 100_000 × 0.2426 − 9_704 = 24_260 − 9_704 = 14_556
    expect(result!.amount).toBe(14_556)
    const computation = result!.computation as { slpAlreadyPosted: number; base: number }
    expect(computation.slpAlreadyPosted).toBe(9_704)
    // Posted 7533 never shrinks the SLP BASE, only the proposal.
    expect(computation.base).toBe(100_000)
  })

  it('returns null when the year is already fully provisioned', async () => {
    const supabase = makeSupabaseWithPensionLines([
      { account_number: '7412', debit_amount: 10_000, credit_amount: 0 },
      { account_number: '7533', debit_amount: 2_426, credit_amount: 0 },
    ])
    const result = await calculateSarskildLoneskatt(supabase, 'co', 'fp')
    expect(result).toBeNull()
  })

  it('floors at zero when 7533 exceeds the computed SLP (never a negative disposition)', async () => {
    const supabase = makeSupabaseWithPensionLines([
      { account_number: '7412', debit_amount: 10_000, credit_amount: 0 },
      { account_number: '7533', debit_amount: 5_000, credit_amount: 0 },
    ])
    const result = await calculateSarskildLoneskatt(supabase, 'co', 'fp')
    expect(result).toBeNull()
  })

  it('nets 7533 credits (a stornoed SLP pair does not count as provisioned)', async () => {
    const supabase = makeSupabaseWithPensionLines([
      { account_number: '7412', debit_amount: 10_000, credit_amount: 0 },
      { account_number: '7533', debit_amount: 2_426, credit_amount: 0 },
      { account_number: '7533', debit_amount: 0, credit_amount: 2_426 },
    ])
    const result = await calculateSarskildLoneskatt(supabase, 'co', 'fp')
    expect(result).not.toBeNull()
    expect(result!.amount).toBe(2_426)
  })

  it('exposes the SLP rate constant', () => {
    expect(SLP_RATE).toBe(0.2426)
  })

  it.each([
    {
      name: 'a reversal does not erase a separate pension expense',
      entries: [
        pensionEntry('valid', 'posted', 10_000),
        pensionEntry('original', 'reversed', 20_000),
        pensionEntry('storno', 'posted', -20_000),
      ],
      expected: 2_426,
      pensionCostsBooked: 10_000,
    },
    {
      name: 'a correction uses the replacement pension expense',
      entries: [
        pensionEntry('original', 'reversed', 10_000),
        pensionEntry('storno', 'posted', -10_000),
        pensionEntry('replacement', 'posted', 15_000),
      ],
      expected: 3_639,
      pensionCostsBooked: 15_000,
    },
    {
      name: 'reversing an SLP provision does not double the next proposal',
      entries: [
        pensionEntry('expense', 'posted', 10_000),
        pensionEntry('provision', 'reversed', 0, 2_426),
        pensionEntry('storno', 'posted', 0, -2_426),
      ],
      expected: 2_426,
      pensionCostsBooked: 10_000,
    },
    {
      name: 'an imported pair with both entries posted still nets to zero',
      entries: [
        pensionEntry('valid', 'posted', 10_000),
        pensionEntry('original', 'posted', 20_000),
        pensionEntry('reversal', 'posted', -20_000),
      ],
      expected: 2_426,
      pensionCostsBooked: 10_000,
    },
    {
      name: 'a full reversal with no remaining pension costs proposes nothing',
      entries: [
        pensionEntry('original', 'reversed', 10_000),
        pensionEntry('storno', 'posted', -10_000),
      ],
      expected: 0,
    },
    {
      name: 'a corrected and fully provisioned expense proposes nothing',
      entries: [
        pensionEntry('original', 'reversed', 10_000, 2_426),
        pensionEntry('storno', 'posted', -10_000, -2_426),
        pensionEntry('replacement', 'posted', 15_000, 3_639),
      ],
      expected: 0,
    },
    {
      name: 'company, fiscal period, draft and cancelled exclusions remain intact',
      entries: [
        pensionEntry('valid', 'posted', 10_000),
        pensionEntry('other-company', 'posted', 20_000, 0, { company_id: 'other' }),
        pensionEntry('other-company-reversed', 'reversed', 30_000, 0, { company_id: 'other' }),
        pensionEntry('other-period', 'posted', 40_000, 0, { fiscal_period_id: 'other' }),
        pensionEntry('other-period-reversed', 'reversed', 50_000, 0, { fiscal_period_id: 'other' }),
        pensionEntry('draft', 'draft', 60_000),
        pensionEntry('cancelled', 'cancelled', 70_000),
      ],
      expected: 2_426,
      pensionCostsBooked: 10_000,
    },
  ])('$name', async ({ entries, expected, pensionCostsBooked }) => {
    const result = await calculateSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')

    if (expected === 0) {
      expect(result).toBeNull()
    } else {
      expect(result).toMatchObject({
        amount: expected,
        computation: { pensionCostsBooked, slpAlreadyPosted: 0 },
        lines: [
          { account_number: '7533', debit_amount: expected, credit_amount: 0 },
          { account_number: '2514', debit_amount: 0, credit_amount: expected },
        ],
      })
    }
  })
})

/**
 * A month's tjänstepension premium with its särskild löneskatt booked the
 * same month, the cost on `slpAccount` against the accrual on 2943: books
 * kept by someone who books the tax monthly, not at year end.
 */
function premiumWithMonthlySlp(id: string, slpAccount: string, slp: number): EntryFixture {
  return {
    id,
    status: 'posted',
    lines: [
      { account_number: '7412', debit_amount: 2_000, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 2_000 },
      { account_number: slpAccount, debit_amount: slp, credit_amount: 0 },
      { account_number: '2943', debit_amount: 0, credit_amount: slp },
    ],
  }
}

/** 24,26 % of 2 000 kr is 485,20 kr; booked in whole kronor it is 485 or 486. */
const twelveMonthsOfSlp = (slpAccount: string, slp = 485.2) =>
  Array.from({ length: 12 }, (_, i) => premiumWithMonthlySlp(`month-${i + 1}`, slpAccount, slp))

const twelvePremiums = () =>
  Array.from({ length: 12 }, (_, i) => pensionEntry(`premium-${i + 1}`, 'posted', 2_000))

/** Särskild löneskatt booked on its own: the cost on `account` against 2943, a credit when negative. */
function slpEntry(id: string, account: string, amount: number): EntryFixture {
  const debit = Math.max(amount, 0)
  const credit = Math.max(-amount, 0)
  return {
    id,
    status: 'posted',
    lines: [
      { account_number: account, debit_amount: debit, credit_amount: credit },
      { account_number: '2943', debit_amount: credit, credit_amount: debit },
    ],
  }
}

// Twelve premiums of 2 000 kr: 24 000 kr, and 24,26 % of it is 5 822,40 kr.
describe('särskild löneskatt booked during the year', () => {
  it.each(['7530', '7532', '7533'])(
    'counts the tax booked each month on %s and proposes nothing more',
    async (account) => {
      const result = await calculateSarskildLoneskatt(
        makeSupabaseWithEntries(twelveMonthsOfSlp(account)),
        'co',
        'fp',
      )
      expect(result).toBeNull()
    },
  )

  it('proposes only the difference to what 7530, 7532 and 7533 hold, and says what it counted', async () => {
    const entries = [
      ...twelvePremiums(),
      slpEntry('slp-7530', '7530', 2_000),
      slpEntry('slp-7532', '7532', 1_000),
      slpEntry('slp-7533', '7533', 500),
    ]
    const result = await calculateSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')

    // 5 822,40 - 3 500 = 2 322,40, proposed in whole kronor as before.
    expect(result).toMatchObject({
      amount: 2_322,
      computation: { base: 24_000, slpAlreadyPosted: 3_500 },
      lines: [
        { account_number: '7533', debit_amount: 2_322, credit_amount: 0 },
        { account_number: '2514', debit_amount: 0, credit_amount: 2_322 },
      ],
    })
    // formatCurrency spaces are non-breaking: \s matches them.
    const description = result!.description
    expect(description).toMatch(/24\s000\skr/)
    expect(description).toMatch(/5\s822,40\skr/)
    expect(description).toMatch(/3\s500\skr/)
    expect(description).toMatch(/7530: 2\s000\skr/)
    expect(description).toMatch(/7532: 1\s000\skr/)
    expect(description).toMatch(/7533: 500\skr/)
    expect(description).not.toMatch(/[–—]/)
  })

  it('does not count 7531, the tax on vissa förvärvsinkomster (lag 1990:659)', async () => {
    const entries = [...twelvePremiums(), slpEntry('vinstandel', '7531', 1_000)]
    const result = await calculateSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')
    expect(result).toMatchObject({ amount: 5_822, computation: { slpAlreadyPosted: 0 } })
  })

  it('shows a fully booked year as booked, with what it counted', async () => {
    const { proposal, completed } = await assessSarskildLoneskatt(
      makeSupabaseWithEntries(twelveMonthsOfSlp('7530')),
      'co',
      'fp',
    )
    expect(proposal).toBeNull()
    expect(completed).toMatchObject({
      kind: 'sarskild_loneskatt',
      status: 'booked',
      amount: 5_822.4,
      warnings: [],
    })
    expect(completed!.description).toMatch(/24\s000\skr/)
    expect(completed!.description).toContain('konto 7530')
  })

  it('says so, and proposes nothing, when more is booked than 24,26 % of the premiums', async () => {
    const entries = [pensionEntry('premium', 'posted', 10_000), slpEntry('slp', '7530', 3_000)]
    const { proposal, completed } = await assessSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')
    expect(proposal).toBeNull()
    expect(completed).toMatchObject({ kind: 'sarskild_loneskatt', status: 'booked', amount: 3_000 })
    // 24,26 % of 10 000 kr is 2 426 kr: 574 kr more is booked.
    expect(completed!.warnings).toHaveLength(1)
    expect(completed!.warnings[0]).toMatch(/574\skr mer/)
    expect(completed!.warnings[0]).not.toMatch(/[–—]/)
  })

  it('shows no booked card while some of the tax is left to book', async () => {
    const entries = [pensionEntry('premium', 'posted', 10_000), slpEntry('slp', '7530', 1_000)]
    const { proposal, completed } = await assessSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')
    expect(proposal?.amount).toBe(1_426)
    expect(completed).toBeNull()
  })

  it('stays silent with neither premiums nor booked tax', async () => {
    expect(await assessSarskildLoneskatt(makeSupabaseWithEntries([]), 'co', 'fp')).toEqual({
      proposal: null,
      completed: null,
    })
  })

  it.each([
    // 12 x 485 = 5 820: 2,40 kr short of 5 822,40.
    { slp: 485, gap: /2,40\skr/ },
    // 12 x 486 = 5 832: 9,60 kr over.
    { slp: 486, gap: /9,60\skr/ },
  ])('takes the tax booked monthly in whole kronor ($slp kr) as the year\'s tax, rounding and all', async ({ slp, gap }) => {
    const { proposal, completed } = await assessSarskildLoneskatt(
      makeSupabaseWithEntries(twelveMonthsOfSlp('7530', slp)),
      'co',
      'fp',
    )
    expect(proposal).toBeNull()
    expect(completed).toMatchObject({ status: 'booked', amount: slp * 12, warnings: [] })
    expect(completed!.description).toMatch(gap)
    expect(completed!.description).toContain('avrundning')
  })

  it('proposes a remainder beyond rounding', async () => {
    // 5 822,40 - 5 800 = 22,40: more than months of rounding can explain.
    const entries = [...twelvePremiums(), slpEntry('slp', '7530', 5_800)]
    const result = await calculateSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')
    expect(result?.amount).toBe(22)
  })

  it('never lets a net credit on the tax accounts raise the proposal, and says so', async () => {
    // A correction of last year's tax booked this year: 7530 ends the year in credit.
    const entries = [...twelvePremiums(), slpEntry('correction', '7530', -1_000)]
    const result = await calculateSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')
    // The year's tax, not the year's tax plus the credit.
    expect(result).toMatchObject({ amount: 5_822, description: 'Debet 7533, kredit 2514.' })
    expect(result!.warnings).toHaveLength(1)
    expect(result!.warnings[0]).toContain('kreditsaldo')
    expect(result!.warnings[0]).toContain('konto 7530')
    expect(result!.lines[0].line_description).not.toContain('minus')
  })

  it('proposes nothing from a net credit alone', async () => {
    const entries = [slpEntry('correction', '7530', -1_000)]
    expect(await assessSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')).toEqual({
      proposal: null,
      completed: null,
    })
  })
})

/**
 * The verifikat the year-end step books for `proposal`, as the
 * bokslutsdispositioner POST books it: source_type year_end, the proposal's
 * own lines.
 */
function postedByTheStep(id: string, proposal: ProposedDisposition): EntryFixture {
  return {
    id,
    status: 'posted',
    source_type: 'year_end',
    description: `Bokslutsdisposition: ${proposal.label}`,
    lines: proposal.lines.map(({ account_number, debit_amount, credit_amount }) => ({
      account_number, debit_amount, credit_amount,
    })),
  }
}

/** The storno of `original`: its lines with the sides swapped, linked by reverses_id. */
function stornoOf(original: EntryFixture, id: string): EntryFixture {
  return {
    id,
    status: 'posted',
    source_type: 'storno',
    reverses_id: original.id,
    lines: original.lines.map((line) => ({
      account_number: line.account_number, debit_amount: line.credit_amount, credit_amount: line.debit_amount,
    })),
  }
}

/** The year-end close's resultatavslut: every result account of `entries` back to zero against 2099. */
function resultatavslut(id: string, entries: EntryFixture[]): EntryFixture {
  const net = new Map<string, number>()
  for (const line of entries.flatMap((entry) => entry.lines)) {
    if (line.account_number < '3' || line.account_number >= '9') continue
    net.set(line.account_number, (net.get(line.account_number) ?? 0) + line.debit_amount - line.credit_amount)
  }
  const lines: LineFixture[] = [...net]
    .filter(([, amount]) => amount !== 0)
    .map(([account_number, amount]) => ({
      account_number, debit_amount: Math.max(-amount, 0), credit_amount: Math.max(amount, 0),
    }))
  const result = lines.reduce((sum, line) => sum + line.credit_amount - line.debit_amount, 0)
  lines.push({ account_number: '2099', debit_amount: Math.max(-result, 0), credit_amount: Math.max(result, 0) })
  return { id, status: 'posted', source_type: 'year_end', description: 'Årsbokslut 2025', lines }
}

describe('after the year-end step has posted its own proposal', () => {
  it('proposes 2 426 kr beside a 1 000 kr credit, and nothing once that is posted', async () => {
    // 10 000 kr of premiums and a 1 000 kr credit on 7530 the same year.
    const before = [pensionEntry('premium', 'posted', 10_000), slpEntry('correction', '7530', -1_000)]
    const first = await assessSarskildLoneskatt(makeSupabaseWithEntries(before), 'co', 'fp')
    // 24,26 % of 10 000 kr; the credit counts as nothing.
    expect(first.proposal?.amount).toBe(2_426)

    const after = [...before, postedByTheStep('disposition', first.proposal!)]
    const second = await assessSarskildLoneskatt(makeSupabaseWithEntries(after), 'co', 'fp')

    // Not the 1 000 kr the credit would leave if it ate the step's posting.
    expect(second.proposal).toBeNull()
    expect(await calculateSarskildLoneskatt(makeSupabaseWithEntries(after), 'co', 'fp')).toBeNull()
    expect(second.completed).toMatchObject({ kind: 'sarskild_loneskatt', status: 'booked', amount: 2_426 })
    // sv-SE writes the minus as U+2212.
    expect(second.completed!.description).toMatch(/Bokfört under året: [-−]1\s000\skr på konto 7530\./)
    expect(second.completed!.description).toMatch(/Bokfört i bokslutet: 2\s426\skr på konto 7533\./)
    // The credit is still said, and still not counted.
    expect(second.completed!.warnings).toHaveLength(1)
    expect(second.completed!.warnings[0]).toContain('kreditsaldo')
    expect(second.completed!.warnings[0]).toContain('Det räknas inte av.')
    expect(second.completed!.warnings[0]).not.toMatch(/[–—]/)
  })

  it('proposes only what the monthly tax on 7530 leaves, and nothing once that is posted', async () => {
    // January to June carry their tax (485,20 kr a month), July to December do not.
    const months = Array.from({ length: 12 }, (_, i) =>
      i < 6 ? premiumWithMonthlySlp(`month-${i + 1}`, '7530', 485.2) : pensionEntry(`month-${i + 1}`, 'posted', 2_000))
    const first = await assessSarskildLoneskatt(makeSupabaseWithEntries(months), 'co', 'fp')
    // 5 822,40 for the year less 2 911,20 booked: 2 911,20, in whole kronor.
    expect(first.proposal).toMatchObject({
      amount: 2_911,
      computation: { slpAlreadyPosted: 2_911.2, slpPostedAtYearEnd: 0 },
    })

    const after = [...months, postedByTheStep('disposition', first.proposal!)]
    const second = await assessSarskildLoneskatt(makeSupabaseWithEntries(after), 'co', 'fp')

    expect(second.proposal).toBeNull()
    // 2 911,20 + 2 911 is 0,20 kr short of the year's tax: rounding.
    expect(second.completed).toMatchObject({ status: 'booked', amount: 5_822.2, warnings: [] })
    expect(second.completed!.description).toContain('konto 7530')
    expect(second.completed!.description).toContain('avrundning')
  })

  it('takes a correction pair within the year as nothing booked', async () => {
    // 1 000 kr booked on 7530 by mistake and taken back the same year.
    const entries = [...twelvePremiums(), slpEntry('mistake', '7530', 1_000), slpEntry('taken-back', '7530', -1_000)]
    const first = await assessSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')
    expect(first.proposal).toMatchObject({ amount: 5_822, warnings: [], description: 'Debet 7533, kredit 2514.' })

    const after = [...entries, postedByTheStep('disposition', first.proposal!)]
    const second = await assessSarskildLoneskatt(makeSupabaseWithEntries(after), 'co', 'fp')
    expect(second.proposal).toBeNull()
    expect(second.completed).toMatchObject({ status: 'booked', amount: 5_822, warnings: [] })
  })

  it('proposes the tax again, once, when the step\'s posting is stornoed', async () => {
    const before = [pensionEntry('premium', 'posted', 10_000), slpEntry('correction', '7530', -1_000)]
    const first = await assessSarskildLoneskatt(makeSupabaseWithEntries(before), 'co', 'fp')
    const posted = postedByTheStep('disposition', first.proposal!)
    const entries = [...before, { ...posted, status: 'reversed' as const }, stornoOf(posted, 'storno')]

    const again = await assessSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')

    expect(again.proposal).toMatchObject({ amount: 2_426, computation: { slpPostedAtYearEnd: 0 } })
  })

  it('counts a rättelse of the step\'s posting as what it became', async () => {
    const premium = pensionEntry('premium', 'posted', 10_000)
    const first = await assessSarskildLoneskatt(makeSupabaseWithEntries([premium]), 'co', 'fp')
    const posted = postedByTheStep('disposition', first.proposal!)
    // Corrected to 2 000 kr: the storno and the corrected verifikat.
    const corrected: EntryFixture = {
      id: 'corrected',
      status: 'posted',
      source_type: 'correction',
      correction_of_id: posted.id,
      lines: [
        { account_number: '7533', debit_amount: 2_000, credit_amount: 0 },
        { account_number: '2514', debit_amount: 0, credit_amount: 2_000 },
      ],
    }
    const entries = [
      premium,
      slpEntry('credit', '7530', -1_000),
      { ...posted, status: 'reversed' as const },
      stornoOf(posted, 'storno'),
      corrected,
    ]

    const result = await calculateSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')

    // 2 426 less the 2 000 kr it was corrected to; the credit still counts as nothing.
    expect(result).toMatchObject({
      amount: 426,
      computation: { slpAlreadyPosted: -1_000, slpPostedAtYearEnd: 2_000 },
    })
  })

  it('follows a rättelse chain through a link that books none of these accounts', async () => {
    const premium = pensionEntry('premium', 'posted', 10_000)
    const first = await assessSarskildLoneskatt(makeSupabaseWithEntries([premium]), 'co', 'fp')
    const posted = postedByTheStep('disposition', first.proposal!)
    // Corrected onto 7531 (read by nothing here), then corrected again to 2 000 kr on 7533.
    const onOtherAccount: EntryFixture = {
      id: 'corrected-away',
      status: 'reversed',
      source_type: 'correction',
      correction_of_id: posted.id,
      lines: [
        { account_number: '7531', debit_amount: 2_426, credit_amount: 0 },
        { account_number: '2514', debit_amount: 0, credit_amount: 2_426 },
      ],
    }
    const back: EntryFixture = {
      id: 'corrected-back',
      status: 'posted',
      source_type: 'correction',
      correction_of_id: onOtherAccount.id,
      lines: [
        { account_number: '7533', debit_amount: 2_000, credit_amount: 0 },
        { account_number: '2514', debit_amount: 0, credit_amount: 2_000 },
      ],
    }
    const entries = [
      premium,
      slpEntry('credit', '7530', -1_000),
      { ...posted, status: 'reversed' as const },
      stornoOf(posted, 'storno'),
      onOtherAccount,
      stornoOf(onOtherAccount, 'storno-2'),
      back,
    ]

    const result = await calculateSarskildLoneskatt(makeSupabaseWithEntries(entries), 'co', 'fp')

    // 2 426 less the 2 000 kr the chain ends on; not 1 426 kr with the credit eating it.
    expect(result).toMatchObject({
      amount: 426,
      computation: { slpAlreadyPosted: -1_000, slpPostedAtYearEnd: 2_000 },
    })
  })

  it.each([
    {
      name: 'half the tax booked monthly, the rest by the step',
      during: () => [
        ...twelveMonthsOfSlp('7530').slice(0, 6),
        ...Array.from({ length: 6 }, (_, i) => pensionEntry(`premium-${i + 7}`, 'posted', 2_000)),
      ],
    },
    {
      // The resultatavslut debits 7530 by the credit: never counted as tax.
      name: 'a 1 000 kr credit on 7530 beside the step\'s posting',
      during: () => [pensionEntry('premium', 'posted', 10_000), slpEntry('credit', '7530', -1_000)],
    },
  ])('proposes nothing and shows no card in a closed year: $name', async ({ during }) => {
    const first = await assessSarskildLoneskatt(makeSupabaseWithEntries(during()), 'co', 'fp')
    const booked = [...during(), postedByTheStep('disposition', first.proposal!)]
    const closing = resultatavslut('closing', booked)

    const result = await assessSarskildLoneskatt(
      makeSupabaseWithEntries([...booked, closing], { closingEntryId: closing.id }),
      'co',
      'fp',
    )

    expect(result).toEqual({ proposal: null, completed: null })
  })
})
