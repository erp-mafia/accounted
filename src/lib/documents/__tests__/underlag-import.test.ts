import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  buildUnderlagPlan,
  isPeriodLocked,
  keyAfterStrikes,
  planPermitsAttach,
  sameBytesOnVoucher,
  underlagHeldElsewhere,
  underlagHeldElsewhereMessages,
  underlagStruckHereMessages,
  UNDERLAG_FILENAME_RULE_ID,
  type UnderlagAttachTarget,
} from '@/lib/documents/underlag-import'
import { MAX_YEAR_SERIES, type FiscalPeriodRow, type VoucherRow } from '@/lib/documents/voucher-ref-resolver'
import { getErrorEntry } from '@/lib/errors/structured-errors'

const PERIOD_OPEN = 'period-open'
const PERIOD_LOCKED = 'period-locked'

const PERIODS: FiscalPeriodRow[] = [
  {
    id: PERIOD_OPEN,
    period_start: '2024-01-01',
    period_end: '2024-12-31',
    is_closed: false,
    locked_at: null,
  },
  {
    id: PERIOD_LOCKED,
    period_start: '2023-01-01',
    period_end: '2023-12-31',
    is_closed: true,
    locked_at: null,
  },
]

function makeVoucher(overrides: Partial<VoucherRow> & Pick<VoucherRow, 'id'>): VoucherRow {
  return {
    fiscal_period_id: PERIOD_OPEN,
    entry_date: '2024-03-14',
    description: 'Inköp kontorsmaterial',
    voucher_series: 'A',
    voucher_number: 47,
    source_voucher_series: 'A',
    source_voucher_number: 31,
    ...overrides,
  }
}

/**
 * Minimal Supabase double keyed on the query SHAPE rather than call order:
 * buildUnderlagPlan fires the voucher and period reads concurrently, so an
 * order-sensitive queue would make these tests flaky for no benefit.
 */
function makeSupabase(opts: {
  vouchers: VoucherRow[]
  periods?: FiscalPeriodRow[]
  /** Total migrated entries in the company, regardless of the number filter. */
  sourceRefCount?: number
}): SupabaseClient {
  const periods = opts.periods ?? PERIODS

  const from = (table: string) => {
    let filteredByNumber = false
    let columns = ''
    let afterSeries = ''
    let onlyWithDigit = false

    const result = () => {
      if (table === 'fiscal_periods') return { data: periods, error: null, count: periods.length }
      if (columns === 'source_voucher_series') {
        const next = opts.vouchers.map((voucher) => voucher.source_voucher_series ?? '')
          .filter((series) => series > afterSeries && (!onlyWithDigit || /[0-9]/.test(series))).sort()[0]
        return { data: next ? [{ source_voucher_series: next }] : [], error: null }
      }
      // Only the number-filtered read returns the voucher rows; the bare
      // count read answers "does this ledger have ANY source refs at all".
      return {
        data: filteredByNumber ? opts.vouchers : [],
        error: null,
        count: opts.sourceRefCount ?? opts.vouchers.length,
      }
    }

    const chain: Record<string, unknown> = {}
    for (const method of ['eq', 'not', 'order', 'limit', 'maybeSingle', 'single']) {
      chain[method] = () => chain
    }
    chain.select = (selected: string) => {
      columns = selected
      return chain
    }
    chain.filter = () => {
      onlyWithDigit = true
      return chain
    }
    chain.gt = (_column: string, value: string) => {
      afterSeries = value
      return chain
    }
    chain.in = (column: string) => {
      filteredByNumber ||= column === 'source_voucher_number'
      return chain
    }
    chain.range = () => Promise.resolve(result())
    chain.then = (onFulfilled: (value: unknown) => unknown) =>
      Promise.resolve(result()).then(onFulfilled)
    return chain
  }

  return { from } as unknown as SupabaseClient
}

describe('buildUnderlagPlan', () => {
  it('matches a filename prefix to the migrated verifikat it names', async () => {
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1' })] })

    const plan = await buildUnderlagPlan(supabase, 'company-1', [
      'A31_8c2db060-79ba-4b6e-9f3d-4b0042aa5c52.pdf',
    ], PERIOD_OPEN)

    expect(plan.rows[0]).toMatchObject({
      file_name: 'A31_8c2db060-79ba-4b6e-9f3d-4b0042aa5c52.pdf',
      status: 'matched',
      parsed_ref: { series: 'A', number: 31 },
      journal_entry_id: 'je-1',
    })
    expect(plan.rows[0].candidates[0]).toMatchObject({
      voucher_label: 'A47',
      source_voucher_label: 'A31',
      period_locked: false,
    })
    expect(plan.summary).toMatchObject({ total: 1, matched: 1 })
  })

  it('matches on the SOURCE number, not our renumbered one', async () => {
    // The import renumbered source A31 to A47. A file named after our own
    // number must NOT match: A47 does not exist in the source system.
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1' })] })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['A47_kvitto.pdf'], PERIOD_OPEN)

    expect(plan.rows[0].status).toBe('no_match')
  })

  it('reports a locked period instead of proposing a link the DB will refuse', async () => {
    const supabase = makeSupabase({
      vouchers: [makeVoucher({ id: 'je-1', fiscal_period_id: PERIOD_LOCKED })],
    })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['A31.pdf'], PERIOD_LOCKED)

    expect(plan.rows[0]).toMatchObject({ status: 'period_locked', journal_entry_id: 'je-1' })
    expect(plan.rows[0].candidates[0].period_locked).toBe(true)
    expect(plan.summary.period_locked).toBe(1)
  })

  it('treats a period with locked_at set as locked even when not closed', async () => {
    const supabase = makeSupabase({
      vouchers: [makeVoucher({ id: 'je-1' })],
      periods: [{ ...PERIODS[0], locked_at: '2025-01-31T00:00:00Z' }],
    })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['A31.pdf'], PERIOD_OPEN)

    expect(plan.rows[0].status).toBe('period_locked')
  })

  it('resolves ONLY inside the declared year when a ref exists in several', async () => {
    const supabase = makeSupabase({
      vouchers: [
        makeVoucher({ id: 'je-2023', fiscal_period_id: PERIOD_LOCKED, entry_date: '2023-03-14' }),
        makeVoucher({ id: 'je-2024' }),
      ],
    })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['A31.pdf'], PERIOD_OPEN)

    expect(plan.rows[0].status).toBe('matched')
    expect(plan.rows[0].journal_entry_id).toBe('je-2024')
    // The other year's A31 is not even offered as a candidate.
    expect(plan.rows[0].candidates.map((c) => c.journal_entry_id)).toEqual(['je-2024'])
  })

  it('NEVER proposes a verifikat outside the declared year, even as the only one', async () => {
    // The defect this scoping exists for: a partial migration, or a year whose
    // A31 the importer skipped, leaves exactly one A31 in the whole ledger.
    // Treating that single hit as identity attached a 2023 receipt to a 2025
    // verifikat, permanently and undetectably.
    const supabase = makeSupabase({
      vouchers: [makeVoucher({ id: 'je-other-year', fiscal_period_id: PERIOD_LOCKED })],
    })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['A31.pdf'], PERIOD_OPEN)

    expect(plan.rows[0].status).toBe('no_match')
    expect(plan.rows[0].journal_entry_id).toBeNull()
    expect(plan.rows[0].candidates).toEqual([])
  })

  it('still hands back a choice when one ref repeats INSIDE the declared year', async () => {
    const supabase = makeSupabase({
      vouchers: [
        makeVoucher({ id: 'je-a' }),
        makeVoucher({ id: 'je-b', entry_date: '2024-09-02' }),
      ],
    })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['A31.pdf'], PERIOD_OPEN)

    expect(plan.rows[0].status).toBe('ambiguous')
    expect(plan.rows[0].journal_entry_id).toBeNull()
    expect(plan.rows[0].candidates.map((c) => c.journal_entry_id)).toEqual(['je-a', 'je-b'])
    expect(plan.summary.ambiguous).toBe(1)
  })

  it('reports which year the plan was resolved against', async () => {
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1' })] })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['A31.pdf'], PERIOD_OPEN)

    expect(plan.fiscal_period_id).toBe(PERIOD_OPEN)
  })

  it('never auto-selects a collision-list ref, even on a clean single hit', async () => {
    // "A4.pdf" is a scanner's paper size far more often than verifikat A4,
    // and verifikat A4 exists in every migrated ledger, so the collision is
    // guaranteed. The parse survives, the pre-tick does not.
    const supabase = makeSupabase({
      vouchers: [makeVoucher({ id: 'je-a4', source_voucher_number: 4, voucher_number: 4 })],
    })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['A4 scan.pdf'], PERIOD_OPEN)

    expect(plan.rows[0]).toMatchObject({
      status: 'needs_confirmation',
      parsed_ref: { series: 'A', number: 4 },
      journal_entry_id: 'je-a4',
    })
  })

  it('never auto-selects a series-less filename, even on a single hit', async () => {
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1' })] })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['31.pdf'], PERIOD_OPEN)

    expect(plan.rows[0]).toMatchObject({
      status: 'needs_confirmation',
      parsed_ref: { series: null, number: 31 },
      journal_entry_id: 'je-1',
    })
    expect(plan.summary.needs_confirmation).toBe(1)
  })

  it('reports an unreadable filename as unparsed without touching the ledger', async () => {
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1' })] })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['kvitto ica.pdf'], PERIOD_OPEN)

    expect(plan.rows[0]).toMatchObject({
      status: 'unparsed',
      parsed_ref: null,
      journal_entry_id: null,
      candidates: [],
    })
    expect(plan.summary.unparsed).toBe(1)
  })

  it('flags a ledger with no source refs at all, so the miss is explained', async () => {
    const supabase = makeSupabase({ vouchers: [], sourceRefCount: 0 })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['A31.pdf'], PERIOD_OPEN)

    expect(plan.rows[0].status).toBe('no_match')
    expect(plan.no_source_refs).toBe(true)
  })

  it('does not blame missing source refs when the ledger has them', async () => {
    const supabase = makeSupabase({ vouchers: [], sourceRefCount: 120 })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['A31.pdf'], PERIOD_OPEN)

    expect(plan.rows[0].status).toBe('no_match')
    expect(plan.no_source_refs).toBe(false)
  })

  it('skips the diagnostic round-trip once anything matched', async () => {
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1' })], sourceRefCount: 0 })

    const plan = await buildUnderlagPlan(supabase, 'company-1', ['A31.pdf', 'kvitto.pdf'], PERIOD_OPEN)

    expect(plan.no_source_refs).toBe(false)
  })

  it('reads a series with a digit in its name, and never preselects a name that means two verifikat', async () => {
    const tr11 = makeVoucher({ id: 'je-tr11-1', source_voucher_series: 'TR11', source_voucher_number: 1 })
    const tr = makeVoucher({ id: 'je-tr-11', source_voucher_series: 'TR', source_voucher_number: 11 })

    const alone = await buildUnderlagPlan(makeSupabase({ vouchers: [tr11] }), 'company-1', ['TR11-1.pdf'], PERIOD_OPEN)
    expect(alone.rows[0]).toMatchObject({
      status: 'matched',
      parsed_ref: { series: 'TR11', number: 1 },
      journal_entry_id: 'je-tr11-1',
    })

    const both = await buildUnderlagPlan(makeSupabase({ vouchers: [tr11, tr] }), 'company-1', ['TR11-1.pdf'], PERIOD_OPEN)
    expect(both.rows[0]).toMatchObject({ status: 'ambiguous', journal_entry_id: null })
    expect(both.rows[0].candidates.map((candidate) => candidate.source_voucher_label)).toEqual(['TR11', 'TR11-1'])
  })

  it('stops reading series in a year that has one per verifikat, and preselects nothing there', async () => {
    const yearWith = (count: number) => makeSupabase({
      vouchers: [
        makeVoucher({ id: 'je-tr-11', source_voucher_series: 'TR', source_voucher_number: 11 }),
        ...Array.from({ length: count - 1 }, (_, i) =>
          makeVoucher({ id: `je-${i}`, source_voucher_series: `TR${i + 11}`, source_voucher_number: 1 })),
      ],
    })
    const row = async (supabase: SupabaseClient) =>
      (await buildUnderlagPlan(supabase, 'company-1', ['TR11-1.pdf'], PERIOD_OPEN)).rows[0]

    expect((await row(yearWith(MAX_YEAR_SERIES))).candidates.map((candidate) => candidate.source_voucher_label))
      .toEqual(['TR11', 'TR11-1'])

    const oneTooMany = yearWith(MAX_YEAR_SERIES * 2)
    const reads = vi.spyOn(oneTooMany, 'from')
    expect(await row(oneTooMany)).toMatchObject({ status: 'needs_confirmation', parsed_ref: { series: 'TR', number: 11 } })
    expect(reads.mock.calls.length).toBeLessThan(MAX_YEAR_SERIES + 10)
  })

  it('counts a mixed batch correctly', async () => {
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1' })] })

    const plan = await buildUnderlagPlan(supabase, 'company-1', [
      'A31_a.pdf',
      'A31_b.pdf',
      'A99.pdf',
      'kvitto.pdf',
    ], PERIOD_OPEN)

    expect(plan.summary).toEqual({
      total: 4,
      matched: 2,
      needs_confirmation: 0,
      ambiguous: 0,
      period_locked: 0,
      no_match: 1,
      unparsed: 1,
    })
  })
})

describe('planPermitsAttach', () => {
  it('override permits an unresolvable filename onto any same-year target', async () => {
    const supabase = makeSupabase({ vouchers: [] })

    await expect(
      planPermitsAttach(supabase, 'company-1', 'kvitto ica.pdf', 'je-1', PERIOD_OPEN, true),
    ).resolves.toBe(true)
    // A parsed ref with no candidate in the year is unresolvable too.
    await expect(
      planPermitsAttach(supabase, 'company-1', 'A99.pdf', 'je-1', PERIOD_OPEN, true),
    ).resolves.toBe(true)
  })

  it('override does NOT permit a resolvable filename onto a different target', async () => {
    // The hole this closes: a lying client could set override=true and scatter
    // cleanly-named underlag across arbitrary same-year verifikat.
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1' })] })

    await expect(
      planPermitsAttach(supabase, 'company-1', 'A31.pdf', 'je-other', PERIOD_OPEN, true),
    ).resolves.toBe(false)
    // The target the filename actually points at stays permitted, of course.
    await expect(
      planPermitsAttach(supabase, 'company-1', 'A31.pdf', 'je-1', PERIOD_OPEN, true),
    ).resolves.toBe(true)
  })

  // Fortnox names a supplier invoice's file after the invoice's own running
  // number. It is the verifikat's number only by chance: invoice 7 is D1 in a
  // year that starts at invoice 7, and 7 is then A7, B7, C7 and E7.
  it('override permits a bare-number filename onto a verifikat its number does not find', async () => {
    const vouchers = ['A', 'B', 'C', 'E'].map((series) =>
      makeVoucher({ id: `je-${series}7`, source_voucher_series: series, source_voucher_number: 7 }))
    const supabase = makeSupabase({ vouchers })
    const name = '7_12345678_faktura.pdf'

    const { rows: [row] } = await buildUnderlagPlan(supabase, 'company-1', [name], PERIOD_OPEN)
    expect(row.candidates.map((candidate) => candidate.journal_entry_id)).toEqual(['je-A7', 'je-B7', 'je-C7', 'je-E7'])
    expect(row.can_place_by_hand).toBe(true)

    await expect(planPermitsAttach(supabase, 'company-1', name, 'je-D1', PERIOD_OPEN, true)).resolves.toBe(true)
    // Only as the person's own word: without it the name must point there.
    await expect(planPermitsAttach(supabase, 'company-1', name, 'je-D1', PERIOD_OPEN, false)).resolves.toBe(false)
  })

  it('lets a person place every name the parser leaves to a person, and no other that finds a verifikat', async () => {
    const supabase = makeSupabase({
      vouchers: [4, 7, 31].map((number) => makeVoucher({ id: `je-A${number}`, source_voucher_number: number })),
    })

    const { rows } = await buildUnderlagPlan(
      supabase,
      'company-1',
      ['A31.pdf', 'A4 scan.pdf', '7_faktura.pdf', 'A99.pdf', 'kvitto.pdf'],
      PERIOD_OPEN,
    )

    expect(rows.map((row) => [row.file_name, row.status, row.can_place_by_hand])).toEqual([
      ['A31.pdf', 'matched', false],
      ['A4 scan.pdf', 'needs_confirmation', true],
      ['7_faktura.pdf', 'needs_confirmation', true],
      ['A99.pdf', 'no_match', true],
      ['kvitto.pdf', 'unparsed', true],
    ])
  })

  it('accepts the entry the filename resolves to', async () => {
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1' })] })

    await expect(planPermitsAttach(supabase, 'company-1', 'A31.pdf', 'je-1', PERIOD_OPEN, false)).resolves.toBe(true)
  })

  it('accepts any candidate of an ambiguous filename: the user picked one', async () => {
    const supabase = makeSupabase({
      vouchers: [makeVoucher({ id: 'je-a' }), makeVoucher({ id: 'je-b' })],
    })

    await expect(
      planPermitsAttach(supabase, 'company-1', 'A31.pdf', 'je-b', PERIOD_OPEN, false),
    ).resolves.toBe(true)
  })

  it('refuses a target in another fiscal year even when the ref matches', async () => {
    const supabase = makeSupabase({
      vouchers: [makeVoucher({ id: 'je-other-year', fiscal_period_id: PERIOD_LOCKED })],
    })

    await expect(
      planPermitsAttach(supabase, 'company-1', 'A31.pdf', 'je-other-year', PERIOD_OPEN, false),
    ).resolves.toBe(false)
  })

  it('refuses an entry the filename does not point at', async () => {
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1' })] })

    await expect(planPermitsAttach(supabase, 'company-1', 'A31.pdf', 'je-other', PERIOD_OPEN, false)).resolves.toBe(
      false,
    )
  })

  it('refuses an unreadable filename outright', async () => {
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1' })] })

    await expect(planPermitsAttach(supabase, 'company-1', 'kvitto.pdf', 'je-1', PERIOD_OPEN, false)).resolves.toBe(
      false,
    )
  })
})

describe('isPeriodLocked', () => {
  // Two receipt-migration previews (this plan and gnubok_link_documents_to_vouchers)
  // predict the trigger's refusal with this one predicate, so it must keep
  // saying what the LATEST definition of the trigger function says.
  it('mirrors enforce_period_lock_documents', () => {
    const dir = resolve(__dirname, '../../../../supabase/migrations')
    const pattern = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.enforce_period_lock_documents\s*\(\)[\s\S]*?\$\$;/gi
    let latest: string | undefined
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      for (const match of readFileSync(resolve(dir, file), 'utf8').match(pattern) ?? []) latest = match
    }
    expect(latest).toMatch(/JOIN public\.fiscal_periods fp ON fp\.id = je\.fiscal_period_id/)
    expect(latest).toMatch(/IF v_is_closed OR v_locked_at IS NOT NULL THEN/)

    expect(isPeriodLocked({ is_closed: false, locked_at: null })).toBe(false)
    expect(isPeriodLocked({ is_closed: true, locked_at: null })).toBe(true)
    expect(isPeriodLocked({ is_closed: false, locked_at: '2026-09-26T08:33:14Z' })).toBe(true)
    // An entry without a period: the trigger's lookup finds no row and lets the link through.
    expect(isPeriodLocked(undefined)).toBe(false)
  })
})

describe('underlagHeldElsewhere', () => {
  const HASH = 'a'.repeat(64)
  const PERIOD_EARLIER = 'period-earlier'

  /** A31 of the declared year: where the filename points. */
  const TARGET: UnderlagAttachTarget = {
    id: 'je-target',
    fiscal_period_id: PERIOD_OPEN,
    source_voucher_series: 'A',
    source_voucher_number: 31,
  }

  interface Copy {
    id: string
    journal_entry_id: string
    link_evidence: Record<string, unknown> | null
    link_struck_at?: string
  }

  const byImport = (reference: string) => ({ rule_id: UNDERLAG_FILENAME_RULE_ID, reference })
  const fromProvider = { source_system: 'fortnox' }

  function entry(id: string, overrides: Record<string, unknown> = {}) {
    return {
      id,
      fiscal_period_id: PERIOD_OPEN,
      entry_date: '2024-04-02',
      voucher_series: 'A',
      voucher_number: 12,
      source_voucher_series: 'A',
      source_voucher_number: 57,
      ...overrides,
    }
  }

  /** Answers the two reads by table, and records the filters each one sent. */
  function makeHolderSupabase(opts: {
    copies: Copy[]
    entries?: Record<string, unknown>[]
    copiesError?: { message: string }
    entriesError?: { message: string }
  }) {
    const filters: { table: string; method: string; args: unknown[] }[] = []
    const from = (table: string) => {
      // Null: the read did not say which links it wants, so it gets struck ones too.
      let struck: boolean | null = null
      const result = () => {
        if (table === 'document_attachments') {
          const copies = opts.copies.filter((copy) => struck === null || Boolean(copy.link_struck_at) === struck)
          return opts.copiesError ? { data: null, error: opts.copiesError } : { data: copies, error: null }
        }
        return opts.entriesError ? { data: null, error: opts.entriesError } : { data: opts.entries ?? [], error: null }
      }
      const chain: Record<string, unknown> = {}
      for (const method of ['eq', 'in', 'not', 'is']) {
        chain[method] = (...args: unknown[]) => {
          filters.push({ table, method, args })
          if (args[0] === 'link_struck_at') struck = method === 'not'
          return chain
        }
      }
      for (const method of ['select', 'order', 'limit']) chain[method] = () => chain
      chain.range = () => Promise.resolve(result())
      chain.then = (onFulfilled: (value: unknown) => unknown) => Promise.resolve(result()).then(onFulfilled)
      return chain
    }
    return { supabase: { from } as unknown as SupabaseClient, filters }
  }

  it('answers null when no current underlag in the company has the bytes', async () => {
    const { supabase } = makeHolderSupabase({ copies: [] })

    await expect(underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })).resolves.toBeNull()
  })

  it('reads only current versions on a verifikat, inside the company, by the bytes', async () => {
    const { supabase, filters } = makeHolderSupabase({ copies: [] })

    await underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })

    expect(filters).toEqual(
      expect.arrayContaining([
        { table: 'document_attachments', method: 'eq', args: ['company_id', 'company-1'] },
        { table: 'document_attachments', method: 'eq', args: ['sha256_hash', HASH] },
        { table: 'document_attachments', method: 'eq', args: ['is_current_version', true] },
        { table: 'document_attachments', method: 'not', args: ['journal_entry_id', 'is', null] },
      ]),
    )
  })

  it('does not count a link a person has struck: the file is free to go on the right verifikat', async () => {
    const wrong: Copy = { id: 'doc-1', journal_entry_id: 'je-wrong', link_evidence: byImport('7_x.pdf') }
    const held = async (...copies: Copy[]) => {
      const { supabase } = makeHolderSupabase({ copies, entries: [entry('je-wrong')] })
      return (await underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: null }))?.journal_entry_id
    }

    await expect(held(wrong)).resolves.toBe('je-wrong')
    await expect(held({ ...wrong, link_struck_at: '2026-12-01T08:00:00Z' })).resolves.toBeUndefined()
    // Struck on the target itself and live on another verifikat: that one holds it.
    const struckHere = { ...wrong, id: 'doc-0', journal_entry_id: TARGET.id, link_struck_at: '2026-12-01T08:00:00Z' }
    await expect(held(struckHere, wrong)).resolves.toBe('je-wrong')
  })

  it('tells the live row on a verifikat from the ones struck there, which a new key names', async () => {
    const here: Copy = { id: 'doc-2', journal_entry_id: TARGET.id, link_evidence: null }
    const struck = (id: string): Copy => ({ ...here, id, link_struck_at: '2026-12-01T08:00:00Z' })
    const read = async (...copies: Copy[]) => {
      const { supabase } = makeHolderSupabase({ copies })
      const { live, struckIds } = await sameBytesOnVoucher(supabase, 'company-1', TARGET.id, HASH)
      return [live?.id ?? null, keyAfterStrikes(TARGET.id, struckIds)]
    }

    await expect(read()).resolves.toEqual([null, TARGET.id])
    await expect(read(here)).resolves.toEqual(['doc-2', TARGET.id])
    // Sorted, so a retry makes the same key whatever order the rows come in.
    await expect(read(struck('doc-3'), struck('doc-1'))).resolves.toEqual([null, `${TARGET.id}:after:doc-1,doc-3`])
    // Struck, and put back since: the live one is the answer.
    await expect(read(struck('doc-1'), here)).resolves.toEqual(['doc-2', `${TARGET.id}:after:doc-1`])

    const { supabase: down } = makeHolderSupabase({ copies: [], copiesError: { message: 'connection reset' } })
    await expect(sameBytesOnVoucher(down, 'company-1', TARGET.id, HASH)).rejects.toThrow()
  })

  it('names the verifikat the provider migration carried the file onto: the reported case', async () => {
    // A31 of the earlier year, carried over with its file; the folder's copy
    // of that file then resolved to A31 of the year picked.
    const { supabase, filters } = makeHolderSupabase({
      copies: [{ id: 'doc-1', journal_entry_id: 'je-earlier', link_evidence: fromProvider }],
      entries: [entry('je-earlier', { fiscal_period_id: PERIOD_EARLIER, entry_date: '2023-03-14', source_voucher_number: 31 })],
    })

    await expect(underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })).resolves.toEqual({
      voucher: 'A12',
      journal_entry_id: 'je-earlier',
      entry_date: '2023-03-14',
      document_id: 'doc-1',
    })
    // The holder is read inside the company too.
    expect(filters).toEqual(
      expect.arrayContaining([{ table: 'journal_entries', method: 'eq', args: ['company_id', 'company-1'] }]),
    )
  })

  it('names a copy the provider migration carried over in the same year: a supplier invoice number read as A42', async () => {
    const { supabase } = makeHolderSupabase({
      copies: [{ id: 'doc-1', journal_entry_id: 'je-invoice', link_evidence: fromProvider }],
      entries: [entry('je-invoice', { source_voucher_series: 'D', source_voucher_number: 17 })],
    })

    const held = await underlagHeldElsewhere(supabase, 'company-1', HASH, { ...TARGET, source_voucher_number: 42 }, { filename: '42_x.pdf' })

    expect(held?.journal_entry_id).toBe('je-invoice')
  })

  it('never takes a bare number for the export naming a second verifikat', async () => {
    // The folder holds the invoice twice: D17_x.pdf from the verifikat
    // export, which the import put on D17, and 42_y.pdf named after the
    // supplier invoice number, confirmed against A42 in a bulk tick.
    const { supabase } = makeHolderSupabase({
      copies: [{ id: 'doc-1', journal_entry_id: 'je-invoice', link_evidence: byImport('D17_x.pdf') }],
      entries: [entry('je-invoice', { source_voucher_series: 'D', source_voucher_number: 17 })],
    })

    const held = await underlagHeldElsewhere(supabase, 'company-1', HASH, { ...TARGET, source_voucher_number: 42 }, { filename: '42_y.pdf' })

    expect(held?.journal_entry_id).toBe('je-invoice')
  })

  it('never takes one bare name confirmed against two series for two names', async () => {
    // 42_y.pdf confirmed as D42 in one run and as A42 in the next.
    const { supabase } = makeHolderSupabase({
      copies: [{ id: 'doc-1', journal_entry_id: 'je-d42', link_evidence: byImport('42_y.pdf') }],
      entries: [entry('je-d42', { source_voucher_series: 'D', source_voucher_number: 42 })],
    })

    const held = await underlagHeldElsewhere(supabase, 'company-1', HASH, { ...TARGET, source_voucher_number: 42 }, { filename: '42_y.pdf' })

    expect(held?.journal_entry_id).toBe('je-d42')
  })

  it('never takes one name confirmed as two series, one with a digit, for two names', async () => {
    const tr = { source_voucher_series: 'TR', source_voucher_number: 11 }
    const tr11 = { source_voucher_series: 'TR11', source_voucher_number: 1 }
    const heldBy = async (holder: typeof tr, target: typeof tr, filename: string) => {
      const { supabase } = makeHolderSupabase({
        copies: [{ id: 'doc-1', journal_entry_id: 'je-first', link_evidence: byImport('TR11-1.pdf') }],
        entries: [entry('je-first', holder)],
      })
      return (await underlagHeldElsewhere(supabase, 'company-1', HASH, { ...TARGET, ...target }, { filename }))?.journal_entry_id
    }

    expect(await heldBy(tr, tr11, 'TR11-1.pdf')).toBe('je-first')
    expect(await heldBy(tr11, tr, 'TR11-1.pdf')).toBe('je-first')
    // The export's own second copy, named after its own verifikat.
    expect(await heldBy(tr11, { ...tr11, source_voucher_number: 2 }, 'TR11-2.pdf')).toBeUndefined()
  })

  it('lets the file reach the verifikat its series name points at after a bare number placed it elsewhere', async () => {
    // The bare number may have been the wrong guess, and that link cannot be
    // moved: refusing here would leave the file only there.
    const { supabase } = makeHolderSupabase({
      copies: [{ id: 'doc-1', journal_entry_id: 'je-a42', link_evidence: byImport('42_y.pdf') }],
      entries: [entry('je-a42', { source_voucher_number: 42 })],
    })

    await expect(
      underlagHeldElsewhere(supabase, 'company-1', HASH, { ...TARGET, source_voucher_series: 'D', source_voucher_number: 17 }, { filename: 'D17_x.pdf' }),
    ).resolves.toBeNull()
  })

  it('names a copy this import made from the same number in another year', async () => {
    const { supabase } = makeHolderSupabase({
      copies: [{ id: 'doc-1', journal_entry_id: 'je-earlier', link_evidence: byImport('A31_x.pdf') }],
      entries: [entry('je-earlier', { fiscal_period_id: PERIOD_EARLIER, source_voucher_number: 31 })],
    })

    const held = await underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })

    expect(held?.journal_entry_id).toBe('je-earlier')
  })

  it('lets through a file the export lists under another verifikat too, in the year or across its end', async () => {
    // An invoice and its payment: the old system had the file on both and
    // exported it once per verifikat, each copy named after its own.
    for (const fiscalPeriodId of [PERIOD_OPEN, PERIOD_EARLIER]) {
      const { supabase } = makeHolderSupabase({
        copies: [{ id: 'doc-1', journal_entry_id: 'je-invoice', link_evidence: byImport('A57_x.pdf') }],
        entries: [entry('je-invoice', { fiscal_period_id: fiscalPeriodId })],
      })

      await expect(underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })).resolves.toBeNull()
    }
  })

  it('lets through the same source verifikat in the same year: the copy a year imported again carries', async () => {
    const { supabase } = makeHolderSupabase({
      copies: [{ id: 'doc-1', journal_entry_id: 'je-first-copy', link_evidence: byImport('a31.pdf') }],
      // Series compare case-insensitively, as the resolver compares them.
      entries: [entry('je-first-copy', { source_voucher_series: 'a', source_voucher_number: 31 })],
    })

    await expect(underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })).resolves.toBeNull()
  })

  it('names a copy a person placed, or one with no recorded basis', async () => {
    for (const link_evidence of [null, { rule_id: 'auto_reference' }]) {
      const { supabase } = makeHolderSupabase({
        copies: [{ id: 'doc-1', journal_entry_id: 'je-other', link_evidence }],
        entries: [entry('je-other')],
      })

      const held = await underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })

      expect(held?.journal_entry_id).toBe('je-other')
    }
  })

  it('names even an export copy when the person picked this target by hand', async () => {
    const { supabase } = makeHolderSupabase({
      copies: [{ id: 'doc-1', journal_entry_id: 'je-invoice', link_evidence: byImport('A57_x.pdf') }],
      entries: [entry('je-invoice')],
    })

    const held = await underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: null })

    expect(held?.journal_entry_id).toBe('je-invoice')
  })

  it('answers null when the bytes are already on the target itself, whatever else holds them', async () => {
    const { supabase } = makeHolderSupabase({
      copies: [
        { id: 'doc-0', journal_entry_id: 'je-earlier', link_evidence: fromProvider },
        { id: 'doc-1', journal_entry_id: TARGET.id, link_evidence: byImport('A31_x.pdf') },
      ],
      entries: [entry('je-earlier', { fiscal_period_id: PERIOD_EARLIER, source_voucher_number: 31 })],
    })

    await expect(underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })).resolves.toBeNull()
  })

  it('names the first copy that keeps the file off, past the export copies before it', async () => {
    const { supabase } = makeHolderSupabase({
      copies: [
        { id: 'doc-1', journal_entry_id: 'je-invoice', link_evidence: byImport('A57_x.pdf') },
        { id: 'doc-2', journal_entry_id: 'je-earlier', link_evidence: fromProvider },
      ],
      entries: [entry('je-invoice'), entry('je-earlier', { fiscal_period_id: PERIOD_EARLIER, source_voucher_number: 31 })],
    })

    const held = await underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })

    expect(held).toMatchObject({ journal_entry_id: 'je-earlier', document_id: 'doc-2' })
  })

  it('still refuses a holder it cannot read, unnamed', async () => {
    const { supabase } = makeHolderSupabase({
      copies: [{ id: 'doc-1', journal_entry_id: 'je-gone', link_evidence: byImport('A57_x.pdf') }],
      entries: [],
    })

    await expect(underlagHeldElsewhere(supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })).resolves.toEqual({
      voucher: '-',
      journal_entry_id: 'je-gone',
      entry_date: null,
      document_id: 'doc-1',
    })
  })

  it('throws when either read fails, so a failure never reads as nowhere else', async () => {
    const copiesDown = makeHolderSupabase({ copies: [], copiesError: { message: 'timeout' } })
    await expect(
      underlagHeldElsewhere(copiesDown.supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' }),
    ).rejects.toThrow('timeout')

    const entriesDown = makeHolderSupabase({
      copies: [{ id: 'doc-1', journal_entry_id: 'je-other', link_evidence: fromProvider }],
      entriesError: { message: 'timeout' },
    })
    await expect(
      underlagHeldElsewhere(entriesDown.supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' }),
    ).rejects.toThrow(/holder lookup failed/)
  })
})

describe('underlagHeldElsewhereMessages', () => {
  it('names where the file is and where it was headed, with both dates', () => {
    const messages = underlagHeldElsewhereMessages(
      { voucher: 'A12', entry_date: '2023-03-14' },
      { voucher_series: 'A', voucher_number: 47, entry_date: '2024-03-14' },
    )

    expect(messages.message_sv).toBe(
      'Filen är redan underlag på verifikation A12 (2023-03-14) och kopplas därför inte till A47 (2024-03-14). ' +
        'Hör filen till båda, öppna A47 och lägg till filen med Lägg till underlag.',
    )
    expect(messages.message_en).toBe(
      'The file is already underlag on verifikat A12 (2023-03-14), so it was not attached to A47 (2024-03-14). ' +
        'If it belongs to both, open A47 and add the file with Add document.',
    )
  })

  it('is the registry text word for word when neither verifikat can be named', () => {
    const entry = getErrorEntry('UNDERLAG_ALREADY_ELSEWHERE')
    const messages = underlagHeldElsewhereMessages({ voucher: '-', entry_date: null }, {})

    expect(entry?.httpStatus).toBe(409)
    expect(messages.message_sv).toBe(entry?.message_sv)
    expect(messages.message_en).toBe(entry?.message_en)
  })
})

describe('underlagStruckHereMessages', () => {
  it('says the file was not attached and names the verifikat its link was struck from', () => {
    const named = underlagStruckHereMessages({ voucher_series: 'A', voucher_number: 31, entry_date: '2024-03-14' })
    expect(named.message_sv).toContain('kopplades inte')
    expect(named.message_sv).toContain('A31 (2024-03-14)')
    expect(named.message_en).toContain('not attached')
    expect(named.message_en).toContain('A31 (2024-03-14)')
  })

  it('stays a whole sentence when the verifikat has no number to show', () => {
    const { message_sv, message_en } = underlagStruckHereMessages({})
    expect(message_sv).toBe('Filen kopplades inte: dess koppling till verifikationen är struken.')
    expect(message_en).toBe('The file was not attached: its link to the verifikat is struck.')
  })
})
