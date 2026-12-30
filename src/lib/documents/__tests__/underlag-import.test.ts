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
  /** The imports that booked the rows in the month they are dated. */
  byMonthImports?: string[]
  /** Every change of a text, the oldest first: whose, from and to. */
  changedTexts?: Array<[id: string, from: string, to: string]>
  /** Filled with what each read of the verifikat without a number brought home. */
  partsRead?: string[][]
}): SupabaseClient {
  const periods = opts.periods ?? PERIODS

  const from = (table: string) => {
    let filteredByNumber = false
    let withoutNumber = false
    let columns = ''
    let afterSeries = ''
    let onlyWithDigit = false
    /** What a read of the verifikat without a number asks for: only its own text says whose part one is. */
    const asked: Array<(row: VoucherRow) => boolean> = []
    const asSelected = (row: VoucherRow) =>
      Object.fromEntries(columns.split(', ').map((column) => [column, row[column as keyof VoucherRow]]))
    /** The verifikat asked for by id, or null. */
    let byId: unknown[] | null = null
    /** The changes asked for: by the text before them, or whose they are. */
    let changesOf: (change: [id: string, from: string, to: string]) => boolean = () => false

    const result = () => {
      if (table === 'fiscal_periods') return { data: periods, error: null, count: periods.length }
      if (table === 'sie_imports') return { data: (opts.byMonthImports ?? []).map((id) => ({ id })), error: null }
      if (table === 'journal_entry_rattelse_log') {
        return { data: (opts.changedTexts ?? []).filter(changesOf).map(([id, from]) => ({ journal_entry_id: id, old_description: from })), error: null }
      }
      if (byId) return { data: opts.vouchers.filter((voucher) => byId!.includes(voucher.id)).map(asSelected), error: null }
      if (columns === 'source_voucher_series') {
        const next = opts.vouchers.map((voucher) => voucher.source_voucher_series ?? '')
          .filter((series) => series > afterSeries && (!onlyWithDigit || /[0-9]/.test(series))).sort()[0]
        return { data: next ? [{ source_voucher_series: next }] : [], error: null }
      }
      if (withoutNumber) {
        const parts = opts.vouchers.filter((voucher) => voucher.source_voucher_number === null && asked.every((keeps) => keeps(voucher)))
        opts.partsRead?.push(parts.map(({ id }) => id))
        return { data: parts.map(asSelected), error: null }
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
    chain.is = (column: string) => {
      withoutNumber ||= column === 'source_voucher_number'
      return chain
    }
    chain.select = (selected: string) => {
      columns = selected
      return chain
    }
    chain.filter = (column: string, _operator: string, pattern: string) => {
      if (column === 'description') asked.push((row) => new RegExp(pattern).test(row.description ?? ''))
      else if (column === 'old_description') changesOf = ([, before]) => new RegExp(pattern).test(before)
      else onlyWithDigit = true
      return chain
    }
    chain.gt = (_column: string, value: string) => {
      afterSeries = value
      return chain
    }
    chain.in = (column: string, values: unknown[]) => {
      filteredByNumber ||= column === 'source_voucher_number'
      if (column === 'id') byId = values
      if (column === 'journal_entry_id') changesOf = ([id]) => values.includes(id)
      asked.push((row) => values.includes(row[column as keyof VoucherRow]))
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

  describe('a voucher the import booked as one verifikat per month', () => {
    const BATCH = 'import-1'
    const first = makeVoucher({ id: 'je-1', description: 'Hyra (del 1 av 3)', import_batch_id: BATCH, status: 'posted' })
    /** Another part of it: no number of the file's, and named by its text. */
    const part = (id: string, ref: string, of: string, overrides: Partial<VoucherRow> = {}) => makeVoucher({
      id, entry_date: '2024-04-01', voucher_number: 90, source_voucher_number: null,
      description: `Hyra (${ref} i filen, daterad 2024-03-14, del ${of})`, import_batch_id: BATCH, status: 'posted', ...overrides,
    })
    const second = part('je-2', 'A31', '2 av 3')
    const third = part('je-3', 'A31', '3 av 3', { entry_date: '2024-05-01', voucher_number: 91 })
    let changedTexts: Array<[id: string, from: string, to: string]> = []
    beforeEach(() => { changedTexts = [] })
    /** A verifikat whose text a person has changed, once or more. */
    const reworded = (voucher: VoucherRow, ...texts: string[]) => texts.reduce((now, text) => {
      changedTexts.push([now.id, now.description!, text])
      return { ...now, description: text }
    }, voucher)

    /** What the preview says of each file: per verifikat it could go on, the other parts and how many it did not find. */
    async function shown(vouchers: VoucherRow[], ...files: string[]) {
      const supabase = makeSupabase({ vouchers, byMonthImports: [BATCH, 'import-3'], changedTexts })
      const plan = await buildUnderlagPlan(supabase, 'company-1', files, PERIOD_OPEN)
      return plan.rows.map((row) => row.candidates.map((candidate) =>
        [candidate.journal_entry_id, candidate.other_parts?.map((other) => other.journal_entry_id) ?? [], candidate.parts_not_found ?? 0]))
    }

    it('names every other part the file goes on', async () => {
      const plan = await buildUnderlagPlan(makeSupabase({ vouchers: [first, third, second], byMonthImports: [BATCH] }), 'company-1', ['A31_x.pdf'], PERIOD_OPEN)

      expect(plan.rows[0]).toMatchObject({ status: 'matched', journal_entry_id: 'je-1' })
      expect(plan.rows[0].candidates.map((candidate) => candidate.other_parts)).toEqual([[
        { journal_entry_id: 'je-2', voucher_label: 'A90', entry_date: '2024-04-01' },
        { journal_entry_id: 'je-3', voucher_label: 'A91', entry_date: '2024-05-01' },
      ]])
      expect(plan.rows[0].candidates[0]).not.toHaveProperty('parts_not_found')
    })

    it('finds them whatever has been done to the others: a storno, a new text or a new date', async () => {
      const reversed = { ...second, status: 'reversed' }
      expect(await shown([first, reversed, third], 'A31.pdf')).toEqual([[['je-1', ['je-2', 'je-3'], 0]]])
      const reworded = { ...first, description: 'Lokalhyra', entry_date: '2024-03-01', status: 'reversed' }
      expect(await shown([reworded, second, third], 'A31.pdf')).toEqual([[['je-1', ['je-2', 'je-3'], 0]]])
    })

    it('finds one by the text the import gave it, whatever a person has written since', async () => {
      const all = [reworded(first, 'Lokalhyra mars'), reworded(second, 'Lokalhyra april', 'Hyra (A32 i filen, daterad 2024-03-14, del 2 av 2)', 'April'),
        reworded(third, third.description!)]
      expect(await shown(all, 'A31.pdf')).toEqual([[['je-1', ['je-2', 'je-3'], 0]]])
      // The same in a folder, where the other vouchers are asked for too.
      const another = { ...first, id: 'another', description: 'Hyra (del 1 av 2)', source_voucher_number: 32 }
      expect(await shown([...all, another], 'A32.pdf')).toEqual([[['another', [], 0]]])
      expect(await shown([...all, another], 'A31.pdf', 'A32.pdf')).toEqual([[['je-1', ['je-2', 'je-3'], 0]], [['another', [], 0]]])
    })

    it('takes none that a person has written the note on, nor counts it', async () => {
      const note = 'Hyra (A31 i filen, daterad 2024-03-14, del 2 av 2)'
      const own = part('without-a-number', 'A31', '2 av 2', { description: 'Hyra' })
      for (const now of [reworded(own, note), reworded({ ...own, id: 'moved-between', description: 'Hyra (A7 i filen, daterad 2024-01-31, del 2 av 2)' }, note)])
        expect(await shown([first, now], 'A31.pdf')).toEqual([[['je-1', [], 0]]])
    })

    it('counts a part that is gone, or that two say they are, and takes no other in its place', async () => {
      expect(await shown([first, third], 'A31.pdf')).toEqual([[['je-1', ['je-3'], 1]]])
      // One of the two is wrong, and a link can never be moved.
      expect(await shown([first, second, { ...second, id: 'the-same-again' }, third], 'A31.pdf')).toEqual([[['je-1', ['je-3'], 1]]])
    })

    it('takes no part of another voucher, series or import', async () => {
      const others = [
        part('of-another-voucher', 'A32', '2 av 3'),
        part('of-a-longer-series', 'BA31', '2 av 3', { source_voucher_series: 'BA' }),
        part('said-by-another-series', 'A31', '2 av 3', { source_voucher_series: 'B' }),
        part('of-a-repeated-number', 'A31', '2 av 3', { description: 'Hyra (A31 i filen, numret upprepas, daterad 2024-03-14, del 2 av 3)' }),
        part('of-another-import', 'A31', '2 av 3', { import_batch_id: 'import-2' }),
        part('of-another-year', 'A31', '2 av 3', { fiscal_period_id: PERIOD_LOCKED }),
        part('a-draft', 'A31', '2 av 3', { status: 'draft' }),
        // In a file exported from here the parts are vouchers with numbers of their own.
        part('with-its-own-number', 'A31', '2 av 3', { source_voucher_number: 90 }),
      ]
      expect(await shown([first, ...others], 'A31.pdf')).toEqual([[['je-1', [], 0]]])
      expect(await shown([first, ...others.map((other) => reworded(other, 'Lokalhyra'))], 'A31.pdf')).toEqual([[['je-1', [], 0]]])
    })

    it('keeps the parts of TR1 and of TR11 apart, one file or a folder of them', async () => {
      const numbered = (id: string, series: string, number: number) =>
        ({ ...first, id, description: 'Hyra (del 1 av 2)', source_voucher_series: series, source_voucher_number: number })
      const vouchers = [
        numbered('tr1', 'TR1', 11), part('of-tr1', 'TR1-11', '2 av 2', { source_voucher_series: 'TR1' }),
        numbered('tr11', 'TR11', 1), part('of-tr11', 'TR11-1', '2 av 2', { source_voucher_series: 'TR11' }),
        numbered('b', 'B_', 205), part('of-b', 'B_205', '2 av 2', { source_voucher_series: 'B_' }),
      ]
      expect(await shown(vouchers, 'TR1-11.pdf')).toEqual([[['tr1', ['of-tr1'], 0]]])
      expect(await shown(vouchers, 'TR1-11.pdf', 'TR11-1.pdf')).toEqual([[['tr1', ['of-tr1'], 0]], [['tr11', ['of-tr11'], 0]]])
    })

    it('keeps the parts of one number apart by series, and by the import when the year was imported again', async () => {
      const inTwo = { ...first, description: 'Hyra (del 1 av 2)' }
      const series = [inTwo, part('of-a', 'A31', '2 av 2'),
        { ...inTwo, id: 'b', source_voucher_series: 'B' }, part('of-b', 'B31', '2 av 2', { source_voucher_series: 'B' })]
      expect(await shown(series, 'A31.pdf', 'B31.pdf')).toEqual([[['je-1', ['of-a'], 0]], [['b', ['of-b'], 0]]])
      const again = [{ ...inTwo, status: 'reversed' }, part('undone', 'A31', '2 av 2', { status: 'reversed' }),
        { ...inTwo, id: 'standing', import_batch_id: 'import-3' }, part('of-standing', 'A31', '2 av 2', { import_batch_id: 'import-3' })]
      expect(await shown(again, 'A31.pdf')).toEqual([[['je-1', ['undone'], 0], ['standing', ['of-standing'], 0]]])
    })

    it.each([['by month', [BATCH]], ['on the vouchers\' dates', []]])(
      'counts nothing missing of a voucher whose text in the old program was that it is one of two: a year booked %s', async (_case, byMonthImports) => {
        const supabase = makeSupabase({ vouchers: [{ ...first, description: 'Hyra (del 1 av 2)' }], byMonthImports })
        const plan = await buildUnderlagPlan(supabase, 'company-1', ['A31.pdf'], PERIOD_OPEN)
        expect(plan.rows[0].candidates[0]).not.toHaveProperty('parts_not_found')
      })

    it('reads the parts of the vouchers it asks for only, and finds those of a folder of any size', async () => {
      const split = Array.from({ length: 120 }, (_, index) => [
        { ...first, id: `first-${index}`, description: 'Hyra (del 1 av 2)', source_voucher_number: index + 1 },
        part(`second-${index}`, `A${index + 1}`, '2 av 2'),
      ])
      const planned = async (count: number) => {
        const partsRead: string[][] = []
        const plan = await buildUnderlagPlan(makeSupabase({ vouchers: split.flat(), byMonthImports: [BATCH], partsRead }), 'company-1',
          split.slice(0, count).map((_, index) => `A${index + 1}.pdf`), PERIOD_OPEN)
        return { partsRead, found: plan.rows.map((row) => row.candidates[0].other_parts?.map((other) => other.journal_entry_id)) }
      }
      expect(await planned(2)).toEqual({ partsRead: [['second-0', 'second-1']], found: [['second-0'], ['second-1']] })
      const folder = await planned(120)
      expect(folder.found).toEqual(split.map(([, second]) => [second.id]))
      expect(folder.partsRead.map((ids) => ids.length)).toEqual([50, 50, 20])
    })

    it('names the parts of a whole year in the order of their months', async () => {
      const year = Array.from({ length: 11 }, (_, index) => part(`je-${index + 2}`, 'A31', `${index + 2} av 12`))
      const shuffled = [...year].reverse()
      expect(await shown([{ ...first, description: 'Hyra (del 1 av 12)' }, ...shuffled], 'A31.pdf'))
        .toEqual([[['je-1', year.map(({ id }) => id), 0]]])
    })

    it('reads nothing more of the books for a year that was not booked by month, nor for a file that found no voucher', async () => {
      const reads = async (byMonthImports: string[], file: string, vouchers = [first, second, third]) => {
        const supabase = makeSupabase({ vouchers, byMonthImports })
        const from = vi.spyOn(supabase, 'from')
        await buildUnderlagPlan(supabase, 'company-1', [file], PERIOD_OPEN)
        return from.mock.calls.map(([table]) => table)
      }
      const plan = ['journal_entries', 'journal_entries', 'fiscal_periods']
      expect(await reads([], 'A31.pdf')).toEqual([...plan, 'sie_imports'])
      const ofParts = ['sie_imports', 'journal_entries', 'journal_entry_rattelse_log']
      expect(await reads([BATCH], 'A31.pdf', [first])).toEqual([...plan, ...ofParts])
      // And what a person has done to the parts that were found.
      expect(await reads([BATCH], 'A31.pdf')).toEqual([...plan, ...ofParts, 'journal_entry_rattelse_log'])
      // Moved by something that is no SIE import: there is no import to ask.
      expect(await reads([BATCH], 'A31.pdf', [makeVoucher({ id: 'je-1' })])).toEqual(plan)
      expect(await reads([BATCH], 'A99.pdf')).not.toContain('sie_imports')
    })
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

  it('leaves the other parts of the voucher to the route, which asks for them once', async () => {
    const supabase = makeSupabase({ vouchers: [makeVoucher({ id: 'je-1', import_batch_id: 'import-1' })], byMonthImports: ['import-1'] })
    const from = vi.spyOn(supabase, 'from')

    await expect(planPermitsAttach(supabase, 'company-1', 'A31.pdf', 'je-1', PERIOD_OPEN, false)).resolves.toBe(true)
    expect(from).not.toHaveBeenCalledWith('sie_imports')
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
      let columns = ''
      const result = () => {
        if (table === 'document_attachments') {
          const copies = opts.copies.filter((copy) => struck === null || Boolean(copy.link_struck_at) === struck)
          return opts.copiesError ? { data: null, error: opts.copiesError } : { data: copies, error: null }
        }
        if (table === 'sie_imports') return { data: [{ id: 'import-1' }], error: null }
        if (table === 'journal_entry_rattelse_log') return { data: [], error: null }
        const asSelected = (row: Record<string, unknown>) => Object.fromEntries(columns.split(', ').map((column) => [column, row[column]]))
        return opts.entriesError ? { data: null, error: opts.entriesError } : { data: (opts.entries ?? []).map(asSelected), error: null }
      }
      const chain: Record<string, unknown> = {}
      for (const method of ['eq', 'in', 'not', 'is', 'filter']) {
        chain[method] = (...args: unknown[]) => {
          filters.push({ table, method, args })
          if (args[0] === 'link_struck_at') struck = method === 'not'
          return chain
        }
      }
      for (const method of ['order', 'limit']) chain[method] = () => chain
      chain.select = (selected: string) => {
        columns = selected
        return chain
      }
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

  it('counts no verifikat of the target\'s own voucher as elsewhere', async () => {
    const copies = [{ id: 'doc', journal_entry_id: 'je-part', link_evidence: null }]
    const entries = [entry('je-part', { source_voucher_series: null, source_voucher_number: null })]

    await expect(underlagHeldElsewhere(makeHolderSupabase({ copies, entries }).supabase, 'company-1', HASH, TARGET,
      { filename: 'A31_x.pdf', sameVoucher: ['je-part'] })).resolves.toBeNull()
    await expect(underlagHeldElsewhere(makeHolderSupabase({ copies, entries }).supabase, 'company-1', HASH, TARGET,
      { filename: 'A31_x.pdf' })).resolves.toMatchObject({ journal_entry_id: 'je-part' })
  })

  it('judges a copy on another part by the one that carries the number: the export lists the file under both vouchers', async () => {
    const booked = { import_batch_id: 'import-1', status: 'posted' }
    const entries = [
      entry('je-first', { ...booked, description: 'Hyra (del 1 av 2)' }),
      entry('je-part', { ...booked, source_voucher_number: null, description: 'Hyra (A57 i filen, daterad 2024-04-02, del 2 av 2)' }),
    ]
    const copies = entries.map(({ id }) => ({ id: `doc-${id}`, journal_entry_id: id, link_evidence: byImport('A57_x.pdf') as Record<string, unknown> }))

    await expect(underlagHeldElsewhere(makeHolderSupabase({ copies, entries }).supabase, 'company-1', HASH, TARGET, { filename: 'A31_x.pdf' }))
      .resolves.toBeNull()
    // Placed there by a person, the file is that voucher's: refused, and named by the part with the number.
    await expect(underlagHeldElsewhere(makeHolderSupabase({ copies: copies.map((copy) => ({ ...copy, link_evidence: null })), entries }).supabase,
      'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })).resolves.toMatchObject({ journal_entry_id: 'je-first' })
    // The same when it is only the later part a person placed it on.
    const [first, part] = copies
    await expect(underlagHeldElsewhere(makeHolderSupabase({ copies: [first, { ...part, link_evidence: null }], entries }).supabase,
      'company-1', HASH, TARGET, { filename: 'A31_x.pdf' })).resolves.toMatchObject({ journal_entry_id: 'je-part' })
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
