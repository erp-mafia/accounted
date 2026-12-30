/**
 * The covering-samlingsverifikat half of the booking-time guard (issue #101,
 * crm#1386): a bank or feed row whose day a hand-entered (or migrated)
 * samlingsverifikat already holds is a possible double booking, and the guard
 * names that verifikat so the row is linked to it or ignored.
 *
 * The data layer is an in-memory table set that applies the filters the
 * detector sends (eq / in / gte / lte / gt / neq), so a test fails when the
 * query scope changes, not only when the arithmetic does. Fixtures are
 * synthetic.
 */
import { describe, it, expect } from 'vitest'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import {
  coveringVoucherSourceTypes,
  coveringVoucherWindowEnd,
  detectBookingDuplicate,
  detectCoveringVoucher,
  fetchCoveringVoucherLines,
  pickCoveringVoucher,
  type BookingTarget,
  type CoveringVoucherLine,
} from '../booking-duplicate-detection'

type Row = Record<string, unknown>
type Filter = [op: 'eq' | 'neq' | 'in' | 'gte' | 'lte' | 'gt', column: string, value: unknown]

const isIsoDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)

/** Numbers compare as numbers, ISO dates and other text as text. */
function compare(a: unknown, b: unknown): number {
  if (!isIsoDate(a) && !isIsoDate(b)) {
    const an = Number(a)
    const bn = Number(b)
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn
  }
  const as = String(a)
  const bs = String(b)
  return as < bs ? -1 : as > bs ? 1 : 0
}

function matches(row: Row, [op, column, value]: Filter): boolean {
  const cell = row[column]
  switch (op) {
    case 'eq':
      return cell === value
    case 'neq':
      return cell !== value
    case 'in':
      return (value as unknown[]).includes(cell)
    case 'gte':
      return cell != null && compare(cell, value) >= 0
    case 'lte':
      return cell != null && compare(cell, value) <= 0
    case 'gt':
      return cell != null && compare(cell, value) > 0
  }
}

/**
 * How the database answers get_entries_with_account_lines: 'answer' with the
 * port of the function (tests/ledger-fake-db.ts) over the same tables,
 * 'missing' as a database without the function (the helper's null), 'fail'
 * with any other error. The last two leave the window to the paged read.
 */
type CallMode = 'answer' | 'missing' | 'fail'

/** In-memory tables behind a PostgREST-shaped builder; records every query. */
function makeDb(
  tables: Record<string, Row[]>,
  opts: { failTables?: string[]; failWhen?: (table: string, filters: Filter[]) => boolean; call?: CallMode } = {},
) {
  const queries: { table: string; filters: Filter[]; args?: Record<string, unknown> }[] = []
  const ledger = createLedgerFakeDb({ companyId: COMPANY, tables })
  const rpc = (name: string, args: Record<string, unknown>) => {
    queries.push({ table: `rpc:${name}`, filters: [], args })
    if (opts.call === 'missing') return Promise.resolve({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } })
    if (opts.call === 'fail') return Promise.resolve({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    return ledger.supabase.rpc(name, args)
  }
  const from = (table: string) => {
    const filters: Filter[] = []
    queries.push({ table, filters })
    let range: [number, number] | null = null
    let limit: number | null = null
    const run = () => {
      if (opts.failTables?.includes(table) || opts.failWhen?.(table, filters)) return { data: null, error: { message: 'boom' } }
      let rows = (tables[table] ?? []).filter((r) => filters.every((f) => matches(r, f)))
      if (limit !== null) rows = rows.slice(0, limit)
      if (range) rows = rows.slice(range[0], range[1] + 1)
      return { data: rows, error: null }
    }
    const chain: Record<string, unknown> = {}
    const push = (op: Filter[0]) => (column: string, value: unknown) => {
      filters.push([op, column, value])
      return chain
    }
    Object.assign(chain, {
      select: () => chain,
      eq: push('eq'),
      neq: push('neq'),
      in: push('in'),
      gte: push('gte'),
      lte: push('lte'),
      gt: push('gt'),
      not: () => chain,
      is: () => chain,
      order: () => chain,
      limit: (n: number) => {
        limit = n
        return chain
      },
      range: (a: number, b: number) => {
        range = [a, b]
        return chain
      },
      maybeSingle: () => {
        const r = run()
        return Promise.resolve({ data: (r.data as Row[] | null)?.[0] ?? null, error: r.error })
      },
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(run()).then(resolve, reject),
    })
    return chain
  }
  return { client: { from, rpc } as never, queries }
}

const COMPANY = 'co-1'
const STRIPE_CA = 'ca-stripe'
const BANK_CA = 'ca-bank'

const cashAccounts: Row[] = [
  { id: STRIPE_CA, company_id: COMPANY, ledger_account: '1686' },
  { id: BANK_CA, company_id: COMPANY, ledger_account: '1930' },
]

function entry(over: Row): Row {
  return {
    company_id: COMPANY,
    status: 'posted',
    source_type: 'manual',
    description: 'Stripe försäljning 2026-10-01 - 2026-10-17 (samlingsverifikat)',
    voucher_series: 'A',
    voucher_number: 13,
    ...over,
  }
}

function line(id: string, journal_entry_id: string, account_number: string, debit_amount: number, credit_amount = 0): Row {
  return { id, journal_entry_id, account_number, debit_amount, credit_amount }
}

/** A Stripe sale row of 49 kr on 8 October, not yet booked. */
function stripeRow(over: Partial<BookingTarget> = {}): BookingTarget {
  return { id: 'tx-new', date: '2026-10-08', amount: 49, currency: 'SEK', cash_account_id: STRIPE_CA, ...over }
}

/** Two 49 kr rows already linked by pointer to A13 (held 98 of 2 785). */
const heldRows: Row[] = [
  { id: 'tx-held-1', company_id: COMPANY, journal_entry_id: 'je-a13', amount: 49, currency: 'SEK', cash_account_id: STRIPE_CA, date: '2026-10-17' },
  { id: 'tx-held-2', company_id: COMPANY, journal_entry_id: 'je-a13', amount: 49, currency: 'SEK', cash_account_id: STRIPE_CA, date: '2026-10-17' },
]

function a13Db(extra: Partial<Record<string, Row[]>> = {}, opts: Parameters<typeof makeDb>[1] = {}) {
  return makeDb(
    {
      cash_accounts: cashAccounts,
      journal_entries: [entry({ id: 'je-a13', entry_date: '2026-10-17' })],
      journal_entry_lines: [line('l1', 'je-a13', '1686', 2785), line('l2', 'je-a13', '3001', 0, 2228), line('l3', 'je-a13', '2611', 0, 557)],
      transactions: heldRows,
      transaction_voucher_links: [],
      ...extra,
    },
    opts,
  )
}

describe('coveringVoucherWindowEnd', () => {
  it('keeps a bank account to the row day itself (gemensam verifikation is one day)', () => {
    expect(coveringVoucherWindowEnd('2026-10-08', '1930')).toBe('2026-10-08')
    expect(coveringVoucherWindowEnd('2026-10-08', '1940')).toBe('2026-10-08')
  })

  it('reaches the end of the next month on a payment provider account', () => {
    expect(coveringVoucherWindowEnd('2026-08-15', '1686')).toBe('2026-09-30')
    expect(coveringVoucherWindowEnd('2026-01-31', '1686')).toBe('2026-02-28')
    expect(coveringVoucherWindowEnd('2026-12-10', '1686')).toBe('2027-01-31')
  })

  it('answers null for a malformed date', () => {
    expect(coveringVoucherWindowEnd('2026-10', '1686')).toBeNull()
  })
})

describe('coveringVoucherSourceTypes', () => {
  it('counts only hand-entered vouchers on a bank account, and migrated period summaries on 1686 too', () => {
    expect(coveringVoucherSourceTypes('1930')).toEqual(['manual'])
    expect(coveringVoucherSourceTypes('1686')).toEqual(['manual', 'import'])
  })
})

describe('pickCoveringVoucher', () => {
  const je = (id: string, entry_date: string): CoveringVoucherLine['journal_entry'] => ({
    id,
    entry_date,
    description: null,
    voucher_series: 'A',
    voucher_number: 1,
  })
  const l = (entryId: string, date: string, debit: number, credit = 0): CoveringVoucherLine => ({
    debit_amount: debit,
    credit_amount: credit,
    journal_entry: je(entryId, date),
  })

  it('picks a verifikat with room for the row and reports booked, held and unlinked', () => {
    const pick = pickCoveringVoucher({ amountSek: 49 }, [l('je-1', '2026-10-17', 2785)], new Map([['je-1', 98]]))
    expect(pick?.entry.id).toBe('je-1')
    expect(pick?.facts).toEqual({ booked: 2785, held: 98, unlinked: 2687 })
  })

  it('skips a verifikat whose part is fully held by linked rows (the bulk-booked day)', () => {
    // Prod shape: each day's verifikat holds exactly the rows bulk-linked to
    // it, and the other rows of that day are other sales.
    const pick = pickCoveringVoucher({ amountSek: 47.39 }, [l('je-1', '2026-08-05', 426.76)], new Map([['je-1', 426.76]]))
    expect(pick).toBeNull()
  })

  it('skips a verifikat that books nothing in the row direction', () => {
    expect(pickCoveringVoucher({ amountSek: 49 }, [l('je-fees', '2026-10-17', 0, 256.15)], new Map())).toBeNull()
    expect(pickCoveringVoucher({ amountSek: -2.54 }, [l('je-fees', '2026-10-17', 0, 256.15)], new Map())?.entry.id).toBe('je-fees')
  })

  it('refuses a row larger than the unlinked part, within the one-öre slack', () => {
    expect(pickCoveringVoucher({ amountSek: 100 }, [l('je-1', '2026-10-17', 120)], new Map([['je-1', 30]]))).toBeNull()
    expect(pickCoveringVoucher({ amountSek: 90.01 }, [l('je-1', '2026-10-17', 120)], new Map([['je-1', 30]]))).not.toBeNull()
  })

  it('takes the earliest verifikat, then the lowest id, so a force re-detect is stable', () => {
    const lines = [l('je-b', '2026-10-31', 500), l('je-c', '2026-10-17', 500), l('je-a', '2026-10-17', 500)]
    expect(pickCoveringVoucher({ amountSek: 49 }, lines, new Map())?.entry.id).toBe('je-a')
  })

  it('holds only a row of one of its ends for a transfer in otherEnds', () => {
    const lines = [l('je-payout', '2026-11-30', 0, 800)]
    const ends = new Map([['je-payout', [-800]]])
    expect(pickCoveringVoucher({ amountSek: -800 }, lines, new Map(), ends)?.entry.id).toBe('je-payout')
    expect(pickCoveringVoucher({ amountSek: -3.75 }, lines, new Map(), ends)).toBeNull()
    // Without ends the same verifikat holds any row it has room for.
    expect(pickCoveringVoucher({ amountSek: -3.75 }, lines, new Map())?.entry.id).toBe('je-payout')
  })

  it('sums several lines of one verifikat on the account', () => {
    const pick = pickCoveringVoucher({ amountSek: 150 }, [l('je-1', '2026-10-17', 100), l('je-1', '2026-10-17', 100)], new Map())
    expect(pick?.facts.booked).toBe(200)
  })
})

describe('detectCoveringVoucher', () => {
  it('names the samlingsverifikat that holds a Stripe row day and still has room (the crm#1386 shape)', async () => {
    const { client, queries } = a13Db()
    const candidate = await detectCoveringVoucher(client, COMPANY, stripeRow())

    expect(candidate).toMatchObject({
      transaction_id: null,
      journal_entry_id: 'je-a13',
      voucher_label: 'A13',
      entry_date: '2026-10-17',
      amount: 2785,
      account_number: '1686',
      amount_verified: true,
      covering: { booked: 2785, held: 98, unlinked: 2687 },
    })
    // Scope: the company's posted hand-entered or migrated vouchers from the
    // row day to the end of the next month, legs on 1686 in both directions
    // (a transfer is judged by all its lines there).
    const entries = queries.find((q) => q.table === 'journal_entries')!.filters
    expect(entries).toContainEqual(['eq', 'company_id', COMPANY])
    expect(entries).toContainEqual(['eq', 'status', 'posted'])
    expect(entries).toContainEqual(['in', 'source_type', ['manual', 'import']])
    expect(entries).toContainEqual(['gte', 'entry_date', '2026-10-08'])
    expect(entries).toContainEqual(['lte', 'entry_date', '2026-11-30'])
    const lines = queries.find((q) => q.table === 'journal_entry_lines')!.filters
    expect(lines).toContainEqual(['eq', 'account_number', '1686'])
    expect(lines).not.toContainEqual(['gt', 'debit_amount', 0])
    // A window of several days is never the one call: it would answer every
    // kind of verifikat on the account in those weeks.
    expect(queries.some((q) => q.table === 'rpc:get_entries_with_account_lines')).toBe(false)
  })

  it('makes the one call only for a one-day window', async () => {
    for (const window of [
      { start: '2026-10-08', end: '2026-11-30' },
      { start: '2026-10-17', end: '2026-10-18' },
    ]) {
      const { client, queries } = a13Db()
      const lines = await fetchCoveringVoucherLines(client, COMPANY, '1686', window, ['manual', 'import'])
      expect(lines.map((l) => l.journal_entry.id)).toEqual(['je-a13'])
      expect(queries.some((q) => q.table === 'rpc:get_entries_with_account_lines')).toBe(false)
      expect(queries.some((q) => q.table === 'journal_entries')).toBe(true)
    }
    const oneDay = a13Db()
    const lines = await fetchCoveringVoucherLines(oneDay.client, COMPANY, '1686', { start: '2026-10-17', end: '2026-10-17' }, ['manual', 'import'])
    expect(lines.map((l) => l.journal_entry.id)).toEqual(['je-a13'])
    expect(oneDay.queries.map((q) => q.table)).toEqual(['rpc:get_entries_with_account_lines'])
  })

  it('counts a bank_line slice as held, like a pointer', async () => {
    const { client } = a13Db({
      transactions: [],
      transaction_voucher_links: [
        {
          company_id: COMPANY,
          role: 'bank_line',
          journal_entry_id: 'je-a13',
          transaction_id: 'tx-bulk',
          allocated_amount: 2700,
          transactions: { amount: 2700, currency: 'SEK', cash_account_id: STRIPE_CA },
        },
      ],
    })
    // 2 785 - 2 700 = 85 left: a 49 kr row fits, a 90 kr row does not.
    expect((await detectCoveringVoucher(client, COMPANY, stripeRow()))?.covering?.unlinked).toBe(85)
    expect(await detectCoveringVoucher(client, COMPANY, stripeRow({ amount: 90 }))).toBeNull()
  })

  it('stays silent when every krona of the samlingsverifikat is held by linked rows', async () => {
    const full = Array.from({ length: 5 }, (_, i) => ({
      id: `tx-h${i}`,
      company_id: COMPANY,
      journal_entry_id: 'je-a13',
      amount: 557,
      currency: 'SEK',
      cash_account_id: STRIPE_CA,
      date: '2026-10-10',
    }))
    const { client } = a13Db({ transactions: full })
    expect(await detectCoveringVoucher(client, COMPANY, stripeRow())).toBeNull()
  })

  it('ignores a voucher dated before the row day (the row is not in a period already closed off)', async () => {
    const { client } = a13Db()
    expect(await detectCoveringVoucher(client, COMPANY, stripeRow({ date: '2026-10-18' }))).toBeNull()
  })

  it('ignores a bank_transaction verifikat: only vouchers entered outside the feed hold a period', async () => {
    const { client } = a13Db({ journal_entries: [entry({ id: 'je-a13', entry_date: '2026-10-17', source_type: 'bank_transaction' })] })
    expect(await detectCoveringVoucher(client, COMPANY, stripeRow())).toBeNull()
  })

  it('on a bank account looks at the row day only, and at hand-entered vouchers only', async () => {
    const tables = {
      cash_accounts: cashAccounts,
      journal_entries: [
        entry({ id: 'je-day', entry_date: '2026-09-20', description: 'Samlingsverifikation 2026-09-20 Swish' }),
        entry({ id: 'je-later', entry_date: '2026-09-21', description: 'Leverantörsbetalning' }),
        // An imported verifikat on 1930 is the old system's booking of one movement.
        entry({ id: 'je-imported', entry_date: '2026-09-22', source_type: 'import', description: 'Swish 2026-09-22' }),
      ],
      journal_entry_lines: [line('l1', 'je-day', '1930', 600), line('l2', 'je-later', '1930', 5000), line('l3', 'je-imported', '1930', 900)],
      transactions: [],
      transaction_voucher_links: [],
    }
    const swish: BookingTarget = { id: 'tx-swish', date: '2026-09-20', amount: 50, currency: 'SEK', cash_account_id: BANK_CA }
    const { client, queries } = makeDb(tables)
    expect((await detectCoveringVoucher(client, COMPANY, swish))?.journal_entry_id).toBe('je-day')
    expect(queries.find((q) => q.table === 'rpc:get_entries_with_account_lines')?.args).toMatchObject({
      p_start: '2026-09-20',
      p_end: '2026-09-20',
      p_accounts: ['1930'],
    })
    // The day after holds nothing: the later hand voucher is another payment.
    expect(await detectCoveringVoucher(makeDb(tables).client, COMPANY, { ...swish, date: '2026-09-19' })).toBeNull()
    expect(await detectCoveringVoucher(makeDb(tables).client, COMPANY, { ...swish, date: '2026-09-22' })).toBeNull()
    // The paged read asks for the same: the row day, hand-entered only.
    const paged = makeDb(tables, { call: 'missing' })
    expect((await detectCoveringVoucher(paged.client, COMPANY, swish))?.journal_entry_id).toBe('je-day')
    const entries = paged.queries.find((q) => q.table === 'journal_entries')!.filters
    expect(entries).toContainEqual(['in', 'source_type', ['manual']])
    expect(entries).toContainEqual(['lte', 'entry_date', '2026-09-20'])
    expect(await detectCoveringVoucher(makeDb(tables, { call: 'missing' }).client, COMPANY, { ...swish, date: '2026-09-22' })).toBeNull()
  })

  it('leaves out the vouchers of the same bulk run', async () => {
    const { client } = a13Db()
    expect(await detectCoveringVoucher(client, COMPANY, stripeRow(), { excludeJournalEntryIds: ['je-a13'] })).toBeNull()
  })

  it('stays silent without a settlement account, for a foreign row, and for a zero row (no queries)', async () => {
    const noAccount = a13Db()
    expect(await detectCoveringVoucher(noAccount.client, COMPANY, stripeRow({ cash_account_id: null }))).toBeNull()
    expect(noAccount.queries).toHaveLength(0)

    const eur = a13Db()
    expect(await detectCoveringVoucher(eur.client, COMPANY, stripeRow({ currency: 'EUR' }))).toBeNull()
    expect(eur.queries).toHaveLength(0)

    const zero = a13Db()
    expect(await detectCoveringVoucher(zero.client, COMPANY, stripeRow({ amount: 0 }))).toBeNull()
    expect(zero.queries).toHaveLength(0)
  })

  it('throws when the linked rows cannot be read: unread is not "nothing holds the row"', async () => {
    const { client } = a13Db({}, { failTables: ['transaction_voucher_links'] })
    await expect(detectCoveringVoucher(client, COMPANY, stripeRow())).rejects.toThrow('could not be read')
  })

  it('uses a settlement account the caller already resolved', async () => {
    const { client, queries } = a13Db()
    const candidate = await detectCoveringVoucher(client, COMPANY, stripeRow({ cash_account_id: STRIPE_CA, settlement_account: '1686' }))
    expect(candidate?.journal_entry_id).toBe('je-a13')
    expect(queries.some((q) => q.table === 'cash_accounts')).toBe(false)
  })
})

/**
 * A Stripe payout booked from its row on 1930 (bulk book create_new, so
 * source_type 'manual'): Dr 1930 / Cr 1686 for the payout, the 1930 row
 * linked, the payout's own row on 1686 not linked yet. Its 1686 part is that
 * one transfer, not a period of sales or fees.
 */
/** An unbooked feed row, with the transaction_method the feed marked it with. */
function feedTx(id: string, amount: number, date: string, method: string | null, cashAccountId = STRIPE_CA): Row {
  return { id, company_id: COMPANY, journal_entry_id: null, amount, currency: 'SEK', cash_account_id: cashAccountId, date, transaction_method: method }
}

function payoutDb(extra: Partial<Record<string, Row[]>> = {}, opts: Parameters<typeof makeDb>[1] = {}) {
  return makeDb(
    {
    cash_accounts: cashAccounts,
    journal_entries: [
      entry({
        id: 'je-payout',
        entry_date: '2026-11-30',
        description: 'Stripe utbetalning',
        voucher_number: 874,
        bank_booking_context: [
          { transaction_id: 'tx-payout-bank', cash_account_id: BANK_CA, settlement_account: '1930', date: '2026-11-30', amount: 5823.43, currency: 'SEK' },
        ],
      }),
    ],
    journal_entry_lines: [line('p1', 'je-payout', '1930', 5823.43), line('p2', 'je-payout', '1686', 0, 5823.43)],
    transactions: [
      { id: 'tx-payout-bank', company_id: COMPANY, journal_entry_id: 'je-payout', amount: 5823.43, currency: 'SEK', cash_account_id: BANK_CA, date: '2026-11-30' },
      feedTx('tx-fee', -151.27, '2026-11-29', 'fee'),
      feedTx('tx-payout-stripe', -5823.43, '2026-11-25', 'transfer'),
    ],
    transaction_voucher_links: [],
    ...extra,
    },
    opts,
  )
}

describe('detectCoveringVoucher on a transfer booked from its other row', () => {
  it('does not hold a Stripe fee row: the payout is one movement, not a period', async () => {
    const fee = stripeRow({ id: 'tx-fee', date: '2026-11-29', amount: -151.27 })
    const { client, queries } = payoutDb()
    expect(await detectCoveringVoucher(client, COMPANY, fee)).toBeNull()
    expect(await detectBookingDuplicate(payoutDb().client, COMPANY, fee)).toBeNull()
    // What it was booked from is read for the verifikat with room, by id.
    const contextReads = queries.filter((q) => q.table === 'journal_entries' && q.filters.some(([op, col]) => op === 'in' && col === 'id'))
    expect(contextReads).toHaveLength(1)
    expect(contextReads[0].filters).toContainEqual(['in', 'id', ['je-payout']])
    expect(contextReads[0].filters).toContainEqual(['eq', 'company_id', COMPANY])
    // And what the feed marked the row as, by id in the company.
    const methodRead = queries.find((q) => q.table === 'transactions' && q.filters.some(([op, col]) => op === 'eq' && col === 'id'))
    expect(methodRead?.filters).toContainEqual(['eq', 'id', 'tx-fee'])
    expect(methodRead?.filters).toContainEqual(['eq', 'company_id', COMPANY])
  })

  it('does not read what a verifikat was booked from when none has room for the row', async () => {
    const { client, queries } = payoutDb()
    expect(await detectCoveringVoucher(client, COMPANY, stripeRow({ id: 'tx-big', date: '2026-11-29', amount: -9000 }))).toBeNull()
    expect(queries.filter((q) => q.table === 'journal_entries')).toHaveLength(1)
  })

  it('still holds the payout row on 1686, the other end of the same transfer', async () => {
    const payout = stripeRow({ id: 'tx-payout-stripe', date: '2026-11-25', amount: -5823.43 })
    expect(await detectCoveringVoucher(payoutDb().client, COMPANY, payout)).toMatchObject({
      journal_entry_id: 'je-payout',
      covering: { booked: 5823.43, held: 0, unlinked: 5823.43 },
    })
  })

  it('holds each other end when one verifikat books several payouts', async () => {
    const { client } = payoutDb({
      journal_entries: [
        entry({
          id: 'je-payout',
          entry_date: '2026-11-30',
          bank_booking_context: [
            { transaction_id: 'tx-b1', settlement_account: '1930', amount: 1000, currency: 'SEK' },
            { transaction_id: 'tx-b2', settlement_account: '1930', amount: 250.5, currency: 'SEK' },
          ],
        }),
      ],
      journal_entry_lines: [line('p1', 'je-payout', '1930', 1250.5), line('p2', 'je-payout', '1686', 0, 1250.5)],
      // Marked as never part of a payout, so only an exact other end holds them.
      transactions: [-250.5, -1000, -1250.5, -151.27, 250.5].map((a) => feedTx(`tx-${a}`, a, '2026-11-28', 'fee')),
    })
    const row = (amount: number) => stripeRow({ id: `tx-${amount}`, date: '2026-11-28', amount })
    expect((await detectCoveringVoucher(client, COMPANY, row(-250.5)))?.journal_entry_id).toBe('je-payout')
    expect((await detectCoveringVoucher(client, COMPANY, row(-1000)))?.journal_entry_id).toBe('je-payout')
    // Or one payout that reached the bank as two rows: its row is the total.
    expect((await detectCoveringVoucher(client, COMPANY, row(-1250.5)))?.journal_entry_id).toBe('je-payout')
    expect(await detectCoveringVoucher(client, COMPANY, row(-151.27))).toBeNull()
  })

  it('holds the other end of money moved onto 1686, and not a sale', async () => {
    // A negative payout: the bank pays the Stripe balance back.
    const { client } = payoutDb({
      journal_entries: [
        entry({
          id: 'je-payout',
          entry_date: '2026-11-30',
          bank_booking_context: [{ transaction_id: 'tx-payout-bank', settlement_account: '1930', amount: -400, currency: 'SEK' }],
        }),
      ],
      journal_entry_lines: [line('p1', 'je-payout', '1686', 400), line('p2', 'je-payout', '1930', 0, 400)],
      transactions: [feedTx('tx-back', 400, '2026-11-27', 'adjustment'), feedTx('tx-sale', 49, '2026-11-27', 'card')],
    })
    expect((await detectCoveringVoucher(client, COMPANY, stripeRow({ id: 'tx-back', date: '2026-11-27', amount: 400 })))?.journal_entry_id).toBe('je-payout')
    expect(await detectCoveringVoucher(client, COMPANY, stripeRow({ id: 'tx-sale', date: '2026-11-27', amount: 49 }))).toBeNull()
  })

  it('on a bank account holds by room, as before: a card row there can be an acquirer payout', async () => {
    const { client, queries } = makeDb({
      cash_accounts: cashAccounts,
      journal_entries: [
        entry({
          id: 'je-from-stripe',
          entry_date: '2026-11-30',
          bank_booking_context: [{ transaction_id: 'tx-stripe-payout', settlement_account: '1686', amount: -800, currency: 'SEK' }],
        }),
      ],
      journal_entry_lines: [line('s1', 'je-from-stripe', '1930', 800), line('s2', 'je-from-stripe', '1686', 0, 800)],
      transactions: [feedTx('tx-500', 500, '2026-11-30', 'card', BANK_CA)],
      transaction_voucher_links: [],
    })
    const deposit = (amount: number): BookingTarget => ({ id: `tx-${amount}`, date: '2026-11-30', amount, currency: 'SEK', cash_account_id: BANK_CA })
    expect((await detectCoveringVoucher(client, COMPANY, deposit(800)))?.journal_entry_id).toBe('je-from-stripe')
    expect((await detectCoveringVoucher(client, COMPANY, deposit(500)))?.journal_entry_id).toBe('je-from-stripe')
    // Neither the row's mark nor what the verifikat was booked from is read there.
    const byId = (table: string, op: Filter[0]) => queries.some((q) => q.table === table && q.filters.some(([o, col]) => o === op && col === 'id'))
    expect(byId('transactions', 'eq')).toBe(false)
    expect(byId('journal_entries', 'in')).toBe(false)
  })

  it('holds by room the payouts one bank row carried, and still not a fee', async () => {
    // One bank row of 1 000 kr booked as the transfer off 1686, which Stripe
    // paid as two payouts: neither payout row is the whole other end.
    const { client } = payoutDb({
      journal_entries: [
        entry({
          id: 'je-payout',
          entry_date: '2026-11-30',
          bank_booking_context: [{ transaction_id: 'tx-b1', settlement_account: '1930', amount: 1000, currency: 'SEK' }],
        }),
      ],
      journal_entry_lines: [line('p1', 'je-payout', '1930', 1000), line('p2', 'je-payout', '1686', 0, 1000)],
      transactions: [
        feedTx('tx-po-600', -600, '2026-11-28', 'transfer'),
        feedTx('tx-po-400', -400, '2026-11-28', null),
        feedTx('tx-fee', -151.27, '2026-11-28', 'fee'),
      ],
    })
    const row = (id: string, amount: number) => stripeRow({ id, date: '2026-11-28', amount })
    expect((await detectCoveringVoucher(client, COMPANY, row('tx-po-600', -600)))?.journal_entry_id).toBe('je-payout')
    expect((await detectCoveringVoucher(client, COMPANY, row('tx-po-400', -400)))?.journal_entry_id).toBe('je-payout')
    // A row whose mark cannot be read counts as a part too.
    expect((await detectCoveringVoucher(client, COMPANY, row('tx-unread', -400)))?.journal_entry_id).toBe('je-payout')
    expect(await detectCoveringVoucher(client, COMPANY, row('tx-fee', -151.27))).toBeNull()
  })

  it('holds a fee row by room when its mark or what the payout was booked from cannot be read', async () => {
    const fee = stripeRow({ id: 'tx-fee', date: '2026-11-29', amount: -151.27 })
    const markUnread = payoutDb({}, { failWhen: (table, f) => table === 'transactions' && f.some(([op, col]) => op === 'eq' && col === 'id') })
    expect((await detectCoveringVoucher(markUnread.client, COMPANY, fee))?.journal_entry_id).toBe('je-payout')
    const contextUnread = payoutDb({}, { failWhen: (table, f) => table === 'journal_entries' && f.some(([op, col]) => op === 'in' && col === 'id') })
    expect((await detectCoveringVoucher(contextUnread.client, COMPANY, fee))?.journal_entry_id).toBe('je-payout')
  })

  it('still counts a payout verifikat that also books the period on 1686', async () => {
    // The 1686 lines move more than the payout: a period's fees are in it.
    const { client } = payoutDb({
      journal_entry_lines: [
        line('p1', 'je-payout', '1930', 5823.43),
        line('p2', 'je-payout', '1686', 0, 5823.43),
        line('p3', 'je-payout', '6570', 300),
        line('p4', 'je-payout', '1686', 0, 300),
      ],
    })
    const fee = stripeRow({ id: 'tx-fee', date: '2026-11-29', amount: -151.27 })
    expect((await detectCoveringVoucher(client, COMPANY, fee))?.journal_entry_id).toBe('je-payout')
  })
})

describe('detectBookingDuplicate falls through to the covering samlingsverifikat', () => {
  it('names it when no sibling row and no same-amount voucher exist', async () => {
    const { client } = a13Db()
    const candidate = await detectBookingDuplicate(client, COMPANY, stripeRow())
    expect(candidate?.journal_entry_id).toBe('je-a13')
    expect(candidate?.covering?.unlinked).toBe(2687)
  })

  it('still prefers a same-amount ledger twin, which is the stronger signal', async () => {
    const { client } = a13Db({
      journal_entries: [
        entry({ id: 'je-a13', entry_date: '2026-10-17' }),
        entry({ id: 'je-twin', entry_date: '2026-10-08', description: 'Stripe 49', voucher_number: 9 }),
      ],
      journal_entry_lines: [line('l1', 'je-a13', '1686', 2785), line('l9', 'je-twin', '1686', 49)],
    })
    const candidate = await detectBookingDuplicate(client, COMPANY, stripeRow())
    expect(candidate?.journal_entry_id).toBe('je-twin')
    expect(candidate?.covering).toBeUndefined()
  })
})

/**
 * The window is read in one get_entries_with_account_lines call, or paged
 * when the call does not answer. Both run here over the same books: every
 * kind of verifikat the read keeps or leaves out, on a provider account and
 * a bank account, and they must answer alike.
 */
describe('the one call answers what the paged read answered', () => {
  const busy = (): Record<string, Row[]> => ({
    cash_accounts: cashAccounts,
    journal_entries: [
      entry({ id: 'je-k', entry_date: '2026-10-08', voucher_number: 11 }),
      entry({ id: 'je-c', entry_date: '2026-11-30', voucher_number: 12, source_type: 'import', description: 'Stripe november' }),
      entry({ id: 'je-x', entry_date: '2026-12-01', voucher_number: 13 }),
      entry({ id: 'je-b', entry_date: '2026-10-07', voucher_number: 14 }),
      entry({ id: 'je-r', entry_date: '2026-10-20', voucher_number: 15, status: 'reversed' }),
      entry({ id: 'je-d', entry_date: '2026-10-20', voucher_number: 0, status: 'draft' }),
      entry({ id: 'je-v', entry_date: '2026-10-20', voucher_number: 16, status: 'cancelled' }),
      entry({ id: 'je-t', entry_date: '2026-10-20', voucher_number: 17, source_type: 'bank_transaction' }),
      entry({ id: 'je-n', entry_date: '2026-10-20', voucher_number: 18, source_type: null }),
      entry({ id: 'je-o', entry_date: '2026-10-20', voucher_number: 19, company_id: 'co-2' }),
      entry({ id: 'je-6', entry_date: '2026-10-21', voucher_number: 20 }),
      entry({ id: 'je-a', entry_date: '2026-10-31', voucher_number: 21, description: null }),
      entry({ id: 'je-h', entry_date: '2026-10-15', voucher_number: 22 }),
      entry({ id: 'je-s', entry_date: '2026-10-25', voucher_number: 23, voucher_series: 'B', description: 'Stripe avgifter oktober' }),
      entry({
        id: 'je-p',
        entry_date: '2026-11-25',
        voucher_number: 24,
        description: 'Stripe utbetalning',
        bank_booking_context: [{ transaction_id: 'tx-payout-bank', settlement_account: '1930', amount: 800, currency: 'SEK' }],
      }),
      entry({ id: 'je-bank-day', entry_date: '2026-10-08', voucher_number: 25, description: 'Swish 2026-10-08' }),
      entry({ id: 'je-bank-import', entry_date: '2026-10-08', voucher_number: 26, source_type: 'import' }),
      entry({ id: 'je-bank-next', entry_date: '2026-10-09', voucher_number: 27 }),
      // Two hand-entered verifikat on 1930 on 20 October, whose line ids run
      // against their own ids.
      entry({ id: 'je-bank-a', entry_date: '2026-10-20', voucher_number: 28 }),
      entry({ id: 'je-bank-z', entry_date: '2026-10-20', voucher_number: 29 }),
    ],
    // Line ids out of id order, several lines of one verifikat on the account,
    // both directions, and amounts as PostgREST may send them (text).
    journal_entry_lines: [
      line('l-90', 'je-k', '1686', 500),
      line('l-10', 'je-k', '3001', 0, 400),
      line('l-11', 'je-k', '2611', 0, 100),
      { ...line('l-80', 'je-c', '1686', 0), debit_amount: '1200.00', credit_amount: '0.00' },
      line('l-05', 'je-c', '1686', 0, 50),
      line('l-06', 'je-c', '3001', 0, 1150),
      line('l-70', 'je-x', '1686', 999),
      line('l-71', 'je-b', '1686', 999),
      line('l-72', 'je-r', '1686', 999),
      line('l-73', 'je-d', '1686', 999),
      line('l-74', 'je-v', '1686', 999),
      line('l-75', 'je-t', '1686', 999),
      line('l-76', 'je-n', '1686', 999),
      line('l-77', 'je-o', '1686', 999),
      line('l-60', 'je-6', '6570', 120),
      line('l-61', 'je-6', '1930', 0, 120),
      line('l-52', 'je-a', '1686', 200),
      line('l-51', 'je-a', '1686', 100),
      line('l-50', 'je-a', '3001', 0, 300),
      line('l-40', 'je-h', '1686', 147),
      line('l-41', 'je-h', '3001', 0, 147),
      line('l-31', 'je-s', '6570', 256.15),
      line('l-30', 'je-s', '1686', 0, 256.15),
      line('l-21', 'je-p', '1930', 800),
      line('l-20', 'je-p', '1686', 0, 800),
      line('l-03', 'je-bank-day', '1930', 600),
      line('l-02', 'je-bank-import', '1930', 700),
      line('l-01', 'je-bank-next', '1930', 5000),
      line('l-99', 'je-bank-a', '1930', 300),
      line('l-08', 'je-bank-z', '1930', 0, 40),
      // The verifikat of 20 October the read leaves out, on 1930 too.
      line('l-82', 'je-r', '1930', 0, 999),
      line('l-83', 'je-d', '1930', 0, 999),
      line('l-84', 'je-v', '1930', 0, 999),
      line('l-85', 'je-t', '1930', 0, 999),
      line('l-86', 'je-n', '1930', 0, 999),
      line('l-87', 'je-o', '1930', 0, 999),
    ],
    transactions: [
      { id: 'tx-h1', company_id: COMPANY, journal_entry_id: 'je-h', amount: 73.5, currency: 'SEK', cash_account_id: STRIPE_CA, date: '2026-10-15' },
      { id: 'tx-h2', company_id: COMPANY, journal_entry_id: 'je-h', amount: 73.5, currency: 'SEK', cash_account_id: STRIPE_CA, date: '2026-10-15' },
      feedTx('tx-fee', -151.27, '2026-11-20', 'fee'),
    ],
    transaction_voucher_links: [],
  })

  const onStripe = (id: string, date: string, amount: number): BookingTarget => stripeRow({ id, date, amount })
  const onBank = (id: string, date: string, amount: number): BookingTarget => ({ id, date, amount, currency: 'SEK', cash_account_id: BANK_CA })
  const cases: Array<{ row: BookingTarget; exclude?: string[]; picks: string | null }> = [
    { row: onStripe('tx-1', '2026-10-08', 49), picks: 'je-k' },
    { row: onStripe('tx-2', '2026-10-16', 49), picks: 'je-a' },
    { row: onStripe('tx-3', '2026-10-16', 400), picks: 'je-c' },
    { row: onStripe('tx-4', '2026-10-16', -100), picks: 'je-s' },
    { row: onStripe('tx-fee', '2026-11-20', -151.27), picks: null },
    { row: onStripe('tx-5', '2026-11-20', -800), picks: 'je-p' },
    { row: onStripe('tx-6', '2026-12-01', 49), picks: 'je-x' },
    { row: onStripe('tx-7', '2026-10-14', 10), picks: 'je-a' },
    { row: onStripe('tx-8', '2026-10-08', 49), exclude: ['je-k'], picks: 'je-a' },
    { row: onStripe('tx-9', '2026-10-08', 5000), picks: null },
    { row: onBank('tx-b1', '2026-10-08', 50), picks: 'je-bank-day' },
    { row: onBank('tx-b2', '2026-10-08', 650), picks: null },
    { row: onBank('tx-b3', '2026-10-09', 50), picks: 'je-bank-next' },
    { row: onBank('tx-b4', '2026-11-25', 500), picks: 'je-p' },
    { row: onBank('tx-b5', '2026-10-20', 250), picks: 'je-bank-a' },
    { row: onBank('tx-b6', '2026-10-20', -30), picks: 'je-bank-z' },
    { row: onBank('tx-b7', '2026-10-20', -500), picks: null },
  ]

  it.each(cases.map((c) => [c.row.id, c.row.date, c.row.amount, c] as const))(
    'row %s of %s for %d kr: the same candidate either way',
    async (_id, _date, _amount, { row, exclude, picks }) => {
      const opts = exclude ? { excludeJournalEntryIds: exclude } : undefined
      const viaCall = makeDb(busy())
      const answered = await detectCoveringVoucher(viaCall.client, COMPANY, row, opts)
      const paged = await detectCoveringVoucher(makeDb(busy(), { call: 'missing' }).client, COMPANY, row, opts)
      const afterFailure = await detectCoveringVoucher(makeDb(busy(), { call: 'fail' }).client, COMPANY, row, opts)

      expect(answered?.journal_entry_id ?? null).toBe(picks)
      expect(answered).toEqual(paged)
      expect(afterFailure).toEqual(paged)
      // A bank row's one-day window is the one call and nothing else; a
      // provider row's weeks are paged.
      const calls = viaCall.queries.filter((q) => q.table === 'rpc:get_entries_with_account_lines')
      const linesRead = viaCall.queries.some((q) => q.table === 'journal_entry_lines')
      if (row.cash_account_id === BANK_CA) {
        expect(calls).toHaveLength(1)
        expect(linesRead).toBe(false)
      } else {
        expect(calls).toHaveLength(0)
        expect(linesRead).toBe(true)
      }
    },
  )

  /** The lines as PostgREST's select gives them on the paged read (the in-memory tables answer whole rows). */
  const asSelected = (lines: CoveringVoucherLine[]) =>
    lines.map((l) => {
      const { id, journal_entry_id } = l as CoveringVoucherLine & { id: string; journal_entry_id: string }
      const { id: entryId, entry_date, description, voucher_series, voucher_number } = l.journal_entry
      return {
        debit_amount: l.debit_amount,
        credit_amount: l.credit_amount,
        id,
        journal_entry_id,
        journal_entry: { id: entryId, entry_date, description, voucher_series, voucher_number },
      }
    })

  it.each([
    ['1686', '2026-10-08', ['manual', 'import']],
    ['1686', '2026-10-31', ['manual', 'import']],
    ['1686', '2026-11-30', ['manual', 'import']],
    ['1686', '2026-10-20', ['manual', 'import']],
    ['1930', '2026-10-08', ['manual']],
    ['1930', '2026-10-20', ['manual']],
    ['1930', '2026-11-25', ['manual']],
  ] as const)('reads the same lines on %s on %s either way, in line id order', async (account, day, kinds) => {
    const window = { start: day, end: day }
    const viaCall = makeDb(busy())
    const answered = await fetchCoveringVoucherLines(viaCall.client, COMPANY, account, window, kinds)
    const paged = await fetchCoveringVoucherLines(makeDb(busy(), { call: 'missing' }).client, COMPANY, account, window, kinds)

    expect(viaCall.queries.map((q) => q.table)).toEqual(['rpc:get_entries_with_account_lines'])
    expect(asSelected(answered)).toEqual(asSelected(paged))
    expect(answered.map((l) => Object.keys(l).sort())).toEqual(
      answered.map(() => ['credit_amount', 'debit_amount', 'id', 'journal_entry', 'journal_entry_id']),
    )
    const ids = answered.map((l) => (l as CoveringVoucherLine & { id: string }).id)
    expect(ids).toEqual([...ids].sort())
  })

  it('reads the day it was asked for, and nothing outside it', async () => {
    const day = { start: '2026-10-20', end: '2026-10-20' }
    const lines = await fetchCoveringVoucherLines(makeDb(busy()).client, COMPANY, '1930', day, ['manual'])
    // The posted hand-entered verifikat on 1930 that day, with their legs
    // there; never another company's, a reversed, draft or cancelled one, a
    // feed booking, one without a kind, or a leg on another account.
    expect(lines.map((l) => l.journal_entry.id)).toEqual(['je-bank-z', 'je-bank-a'])
    expect(lines.map((l) => (l as CoveringVoucherLine & { id: string }).id)).toEqual(['l-08', 'l-99'])
  })
})
