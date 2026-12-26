/**
 * The note on anläggningstillgångar when one account can hold both
 * avskrivningar and nedskrivningar: a chart that names 1229 "Ackumulerade av-
 * och nedskrivningar", or a register that depreciates on the account its
 * chart names for nedskrivningar. ÅRL 5 kap. 8 § första stycket asks for the
 * avskrivningar (4) and the nedskrivningar (5) each on its own: what is
 * depreciated under 4 kap. 4 § is never shown a second time as written down
 * under 4 kap. 5 §, and a nedskrivning is never taken for an avskrivning.
 *
 * A post that ties with the account read as nedskrivningar only is left so;
 * where the account was read for both, the user is told what the note made of
 * it, since only the register says what was there at the start of the year.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, bookInReportBooks, reportBooks } from '@/tests/fixtures/report-books'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { buildCanonicalAnnualReport } from '../model'

const NBSP = String.fromCharCode(160)
const BOTH = 'Ackumulerade av- och nedskrivningar på inventarier'
const DEPRECIATION = 'Ackumulerade avskrivningar på inventarier och verktyg'
const WRITE_DOWNS = 'Ackumulerade nedskrivningar på inventarier och verktyg'
const READ_FOR_BOTH = /konto (\d{4}) kan ha både avskrivningar och nedskrivningar\. Av det som fanns där vid årets ingång räknar noten ([\d ]+) kr som avskrivningar, efter anläggningsregistret, och ([\d ]+) kr som nedskrivningar\. Av det som bokförts där under året räknar den ([\d ]+) kr som nedskrivningar/

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-02-01T10:00:00Z') })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

type Voucher = Parameters<typeof bookInReportBooks>[1]

const writtenDownOn = (account: string, date = '2025-12-31', amount = 500): Voucher => ({
  date,
  description: 'Nedskrivning av dator',
  lines: [['7730', amount, 0], [account, 0, amount]],
})
const reversedOn = (account: string): Voucher => ({
  date: '2025-12-31',
  description: 'Återförd nedskrivning av dator',
  lines: [[account, 500, 0], ['7780', 0, 500]],
})

const asset = (id: string, account: string, more: Record<string, unknown> = {}): LedgerRow => ({
  id, company_id: BOOKS_COMPANY_ID, user_id: 'user-1', name: id, category: 'computer', acquisition_date: '2023-06-01',
  acquisition_type: 'purchase', acquisition_cost: 5_000, salvage_value: 0, useful_life_months: 60, depreciation_method: 'linear',
  bas_asset_account: '1220', bas_accumulated_account: account, bas_expense_account: '7832', disposed_at: null, disposed_proceeds: null,
  components: [], k3_components: null, value_adjustments: [], opening_accumulated_depreciation: 0, opening_depreciation_date: null,
  depreciation_start_date: null, created_at: '2023-01-01T12:00:00Z', ...more,
})

const posted = (id: string, year: string, amount: number): LedgerRow => ({
  id: `ds-${id}-${year}`, asset_id: id, company_id: BOOKS_COMPANY_ID, fiscal_period_id: `fp-${year}`, planned_depreciation: amount, journal_entry_id: `je-${year}`,
})

interface Other { row: LedgerRow; posted: LedgerRow; vouchers: Voucher[] }

/** Another computer, for 1 200 kr, written off on 1228 in 2023 and scrapped in 2024. */
const SCRAPPED: Other = {
  row: asset('scrapped', '1228', { acquisition_date: '2023-01-02', acquisition_cost: 1_200, useful_life_months: 12, disposed_at: '2024-06-30', disposed_proceeds: 0 }),
  posted: posted('scrapped', '2023', 1_200),
  vouchers: [
    { date: '2023-01-02', description: 'Dator', lines: [['1220', 1_200, 0], ['1930', 0, 1_200]] },
    { date: '2023-12-31', description: 'Avskrivning', lines: [['7832', 1_200, 0], ['1228', 0, 1_200]] },
    { date: '2024-06-30', description: 'Utrangering', lines: [['1228', 1_200, 0], ['1220', 0, 1_200]] },
  ],
}
/** Another computer, for 9 000 kr less 3 000 kr depreciated, that came in 2025 with a fusion. */
const MERGED: Other = {
  row: asset('merged', '1229', { acquisition_date: '2025-05-01', acquisition_type: 'merger', acquisition_cost: 9_000, useful_life_months: 48, opening_accumulated_depreciation: 3_000, opening_depreciation_date: '2025-04-30' }),
  posted: posted('merged', '2025', 1_000),
  vouchers: [
    { date: '2025-05-01', description: 'Fusion', lines: [['1220', 9_000, 0], ['1229', 0, 3_000], ['2091', 0, 6_000]] },
    { date: '2025-12-31', description: 'Avskrivning', lines: [['7832', 1_000, 0], ['1229', 0, 1_000]] },
  ],
}

/** The same fusion booked net: 1220 has the 6 000 kr that were left. */
const MERGED_NET: Other = { ...MERGED, vouchers: [{ date: '2025-05-01', description: 'Fusion', lines: [['1220', 6_000, 0], ['2091', 0, 6_000]] }, MERGED.vouchers[1]] }
/** Goodwill for 10 000 kr, bought in 2025 and written off straight on its account, in one verifikat with a nedskrivning of the computer. */
const GOODWILL: Other = {
  row: asset('goodwill', '1079', { category: 'immaterial', acquisition_date: '2025-01-01', acquisition_cost: 10_000, bas_asset_account: '1070', bas_expense_account: '7817' }),
  posted: posted('goodwill', '2025', 2_000),
  vouchers: [
    { date: '2025-01-01', description: 'Goodwill', lines: [['1070', 10_000, 0], ['1930', 0, 10_000]] },
    { date: '2025-12-31', description: 'Bokslut', lines: [['7817', 2_000, 0], ['1070', 0, 2_000], ['7730', 500, 0], ['1228', 0, 500]] },
  ],
}

/**
 * The fixture's aktiebolag: a computer for 5 000 kr, depreciated by 1 000 kr a
 * year since 2023 on `account`, through the register or before it came there.
 * The balance sheet has it at 2 000 kr at the end of 2025, less what
 * `vouchers` write down.
 */
async function report(
  framework: 'k2' | 'k3',
  account: string,
  /** What the chart calls the accounts of 122x besides 1220. */
  names: Record<string, string>,
  { vouchers = [], other, inRegister = true, registeredOn = account, before, postedYears = { '2023': 1_000, '2024': 1_000, '2025': 1_000 }, computer = {}, stated }: {
    vouchers?: Voucher[]
    other?: Other
    inRegister?: boolean
    /** The account the register names for its avskrivningar. */
    registeredOn?: string
    /** What another system had written off: the register holds it as an opening amount. */
    before?: { amount: number; date: string }
    /** What the register wrote off. */
    postedYears?: Record<string, number>
    /** More of the computer's row in the register. */
    computer?: Record<string, unknown>
    /** Rows the user stated for the post. */
    stated?: Record<string, number>
  } = {},
) {
  const tables = reportBooks('aktiebolag')
  tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: framework }))
  tables.journal_entry_lines = tables.journal_entry_lines.map((line) => (line.account_number === '1229' ? { ...line, account_number: account } : line))
  const like = tables.chart_of_accounts.find((row) => row.account_number === '1229')!
  tables.chart_of_accounts = [
    ...tables.chart_of_accounts.filter((row) => row.account_number !== '1229'),
    ...Object.entries(names).map(([number, name]) => ({ ...like, id: `acc-${number}`, account_number: number, account_name: name })),
  ]
  const opening = before ? { opening_accumulated_depreciation: before.amount, opening_depreciation_date: before.date } : {}
  tables.assets = inRegister ? [asset('computer', registeredOn, { ...opening, ...computer })] : []
  tables.depreciation_schedules = inRegister ? Object.entries(postedYears).map(([year, amount]) => posted('computer', year, amount)) : []
  if (other) {
    tables.assets.push(other.row)
    tables.depreciation_schedules.push(other.posted)
  }
  for (const voucher of [...(other?.vouchers ?? []), ...vouchers]) bookInReportBooks(tables, voucher)
  if (stated) {
    tables.arsredovisning_narratives = [
      { ...tables.arsredovisning_narratives?.[0], company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2025', fixed_asset_note_rows: { InventarierVerktygInstallationer: stated } },
    ]
  }
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  const model = await buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', {
    generatedAt: '2026-02-01T10:00:00.000Z',
    todayIso: '2026-02-01',
  })
  const notes = model.report.noter.filter((note) => /nläggningstillgångar$/.test(note.title))
  const table = notes.flatMap((note) => note.fixedAssets ?? []).find((entry) => entry.post === 'InventarierVerktygInstallationer')
  const amountOf = (key: string) => table?.blocks.flatMap((block) => block.rows).find((row) => row.key === key)?.amount ?? 0
  const { xhtml } = generateIxbrlDocument(model.ixbrl!)
  return {
    model,
    carrying: table?.carrying,
    avskrivningar: amountOf('depreciation.arets'),
    nedskrivningar: { ingående: amountOf('impairment.opening'), årets: amountOf('impairment.arets'), utgående: amountOf('impairment.closing') },
    writeDownRows: notes.flatMap((note) => note.body.split(NBSP).join(' ').split('\n')).filter((line) => /nedskrivning/i.test(line)),
    writeDownTags: [...xhtml.matchAll(/name="se-gen-base:(\w*Nedskrivningar\w*)"/g)].map(([, tag]) => tag).filter((tag) => /^Inventarier/.test(tag)),
    /** Per account read for both: what of its balance at the start of the year is avskrivningar and nedskrivningar, and what of the year is nedskrivningar. */
    readForBoth: model.report.warnings.flatMap((warning) => {
      const said = warning.split(NBSP).join(' ').match(READ_FOR_BOTH)
      return said ? [[said[1], ...said.slice(2).map((amount) => Number(amount.replace(' ', '')))]] : []
    }),
    told: model.report.warnings.filter((warning) => /nläggnings/.test(warning) && !READ_FOR_BOTH.test(warning.split(NBSP).join(' '))),
    refused: (model.report.errors ?? []).filter((error) => /nläggnings/.test(error)),
  }
}

const ALL_BEFORE = { before: { amount: 3_000, date: '2025-12-31' }, postedYears: {} }
const HALF_BEFORE = { before: { amount: 2_500, date: '2025-06-30' }, postedYears: { '2025': 500 } }
const NONE = { ingående: 0, årets: 0, utgående: 0 }

describe.each(['k2', 'k3'] as const)('%s: an account that can hold both avskrivningar and nedskrivningar', (framework) => {
  it.each([
    ['1229', BOTH, {}],
    ['1228', WRITE_DOWNS, {}],
    ['1229', 'Ack av- o nedskrivningar inventarier', ALL_BEFORE],
    ['1229', BOTH, HALF_BEFORE],
    ['1229', BOTH, { registeredOn: '1249' }],
  ])('%s "%s": the avskrivningar the note has are not nedskrivningar too (%j)', async (account, name, options) => {
    const r = await report(framework, account, { [account]: name }, options)
    expect(r).toMatchObject({ carrying: 2_000, avskrivningar: 1_000, writeDownRows: [], writeDownTags: [], told: [] })
    if (framework === 'k3') {
      expect(r.model.report.k3_disclosures?.find((entry) => entry.id === 'pr.nedskrivningar')?.status).toBe('not_applicable')
    }
  })

  it.each([
    ['on the shared account itself', '1229', { '1229': BOTH }, {}],
    ['beside the shared account', '1228', { '1229': BOTH, '1228': WRITE_DOWNS }, {}],
    ['on an account named for both that the register does not depreciate on', '1228', { '1229': DEPRECIATION, '1228': BOTH }, {}],
    ['on the account an asset scrapped before the year was depreciated on', '1228', { '1229': DEPRECIATION, '1228': WRITE_DOWNS }, { other: SCRAPPED }],
    ['on the account the register names, when the avskrivningar lie on another', '1228', { '1229': DEPRECIATION, '1228': BOTH }, { registeredOn: '1228' }],
  ])('shows a nedskrivning of the year %s', async (_where, account, names, options) => {
    const r = await report(framework, '1229', names, { vouchers: [writtenDownOn(account)], ...options })
    expect(r).toMatchObject({ carrying: 1_500, avskrivningar: 1_000, nedskrivningar: { ingående: 0, årets: 500, utgående: 500 }, told: [] })
  })

  it('shows it also when the avskrivningar lie on an account whose number is not one of BAS for them', async () => {
    const r = await report(framework, '1227', { '1227': 'Ackumulerade avskrivningar på datorer', '1228': BOTH }, { vouchers: [writtenDownOn('1228')] })
    expect(r).toMatchObject({ carrying: 1_500, avskrivningar: 1_000, nedskrivningar: { ingående: 0, årets: 500, utgående: 500 }, told: [] })
  })

  it.each([
    ['the register wrote off every year', {}],
    ['another system had written off all of it', ALL_BEFORE],
    ['another system had written off half of the year', HALF_BEFORE],
  ])('shows a nedskrivning from the years before among the avskrivningar when %s, and says what it made of the account', async (_who, options) => {
    const r = await report(framework, '1229', { '1229': BOTH }, { vouchers: [writtenDownOn('1229', '2024-12-31', 1_500)], ...options })
    expect(r).toMatchObject({ carrying: 500, avskrivningar: 1_000, nedskrivningar: { ingående: 1_500, årets: 0, utgående: 1_500 }, told: [] })
    expect(r.readForBoth).toEqual([['1229', 2_000, 1_500, 0]])
  })

  it('says so also when the register has the nedskrivning as avskrivningar, which the books cannot show', async () => {
    const r = await report(framework, '1229', { '1229': BOTH }, {
      vouchers: [writtenDownOn('1229', '2024-12-31', 1_000)],
      before: { amount: 3_000, date: '2024-12-31' },
      postedYears: { '2025': 1_000 },
    })
    expect(r).toMatchObject({ carrying: 1_000, nedskrivningar: NONE, told: [] })
    expect(r.readForBoth).toEqual([['1229', 3_000, 0, 0]])
  })

  it('takes no avskrivningar the register has beyond the books off an account named for nedskrivningar only', async () => {
    const r = await report(framework, '1229', { '1229': BOTH, '1228': WRITE_DOWNS }, {
      vouchers: [writtenDownOn('1228', '2024-12-31', 1_000)],
      before: { amount: 3_000, date: '2024-12-31' },
      postedYears: { '2025': 1_000 },
    })
    expect(r.nedskrivningar).toEqual({ ingående: 1_000, årets: 0, utgående: 1_000 })
    expect(r.told).toEqual([expect.stringMatching(/stämmer inte med balansräkningens bokförda värde/)])
  })

  // Read as nedskrivningar only, the account ties with the register: there are no avskrivningar on it to find.
  it.each([
    ['the avskrivningar are booked straight on 1220', '1220', { registeredOn: '1229', vouchers: [writtenDownOn('1228', '2024-12-31', 1_500)] }, { ingående: 1_500, årets: 0, utgående: 1_500 }],
    ['the nedskrivning is booked on a 78xx', '1229', { vouchers: [{ date: '2025-12-31', description: 'Nedskrivning', lines: [['7830', 500, 0], ['1228', 0, 500]] }] }, { ingående: 0, årets: 500, utgående: 500 }],
    ['a fusion is booked net', '1229', { other: MERGED_NET, vouchers: [writtenDownOn('1228')] }, { ingående: 0, årets: 500, utgående: 500 }],
    ['one verifikat books it with goodwill written off straight on 1070', '1229', { other: GOODWILL }, { ingående: 0, årets: 500, utgående: 500 }],
  ] as Array<[string, string, Parameters<typeof report>[3], Record<string, number>]>)('shows a nedskrivning on 1228 "Ackumulerade av- och nedskrivningar" when %s', async (_how, account, options, nedskrivningar) => {
    const r = await report(framework, account, { '1229': DEPRECIATION, '1228': BOTH }, options)
    expect(r).toMatchObject({ nedskrivningar, told: [], readForBoth: [], refused: [] })
  })

  it('lets a right note be locked when the sale is booked net and the nedskrivning of the sold asset is stated', async () => {
    const r = await report(framework, '1229', { '1229': DEPRECIATION, '1228': BOTH }, {
      computer: { disposed_at: '2025-12-31', disposed_proceeds: 1_500 },
      vouchers: [
        writtenDownOn('1228', '2024-12-31', 500),
        { date: '2025-12-31', description: 'Rättelse', lines: [['1229', 1_000, 0], ['7832', 0, 1_000]] },
        { date: '2025-12-31', description: 'Såld dator', lines: [['7832', 1_000, 0], ['1229', 2_000, 0], ['1228', 500, 0], ['1930', 1_500, 0], ['1220', 0, 5_000]] },
      ],
      stated: { 'impairment.forsaljningar': 500 },
    })
    expect(r).toMatchObject({ avskrivningar: 1_000, nedskrivningar: { ingående: 500, årets: 0, utgående: 0 }, told: [], refused: [] })
  })

  it.each([
    ['1228', { '1229': DEPRECIATION, '1228': WRITE_DOWNS }, { registeredOn: '1228' }],
    ['1229', { '1229': BOTH }, {}],
  ])('shows a nedskrivning on %s and its återföring the same year, though the books close as without them', async (account, names, options) => {
    const r = await report(framework, '1229', names, { vouchers: [writtenDownOn(account, '2025-03-31'), reversedOn(account)], ...options })
    expect(r).toMatchObject({ carrying: 2_000, avskrivningar: 1_000 })
    expect(r.writeDownRows.join('\n')).toMatch(/Återförda nedskrivningar: 500 kr[^]*Årets nedskrivningar: −500 kr/)
  })

  it('finds no nedskrivning in what an asset had been depreciated when it came with a fusion', async () => {
    const r = await report(framework, '1229', { '1229': BOTH }, { other: MERGED })
    expect(r).toMatchObject({ carrying: 7_000, avskrivningar: 2_000, nedskrivningar: NONE, told: [] })
  })

  it('finds no nedskrivning in an avskrivning that was reversed and booked again', async () => {
    const again: Voucher[] = [
      { date: '2025-12-31', description: 'Rättelse', lines: [['1229', 1_000, 0], ['7832', 0, 1_000]] },
      { date: '2025-12-31', description: 'Avskrivning', lines: [['7832', 1_000, 0], ['1229', 0, 1_000]] },
    ]
    const charts: Array<Record<string, string>> = [{ '1229': BOTH }, { '1229': DEPRECIATION, '1249': BOTH }]
    for (const names of charts) {
      const r = await report(framework, '1229', names, { vouchers: again })
      expect(r).toMatchObject({ carrying: 2_000, avskrivningar: 1_000, nedskrivningar: NONE, told: [] })
    }
  })

  it('takes no planned avskrivning that is not booked off a nedskrivning', async () => {
    const r = await report(framework, '1229', { '1229': DEPRECIATION, '1228': WRITE_DOWNS }, {
      registeredOn: '1228',
      postedYears: { '2023': 1_000, '2024': 1_000 },
      vouchers: [{ date: '2025-12-31', description: 'Rättelse', lines: [['1229', 1_000, 0], ['7832', 0, 1_000]] }, writtenDownOn('1228', '2025-12-31', 1_500)],
    })
    expect(r.nedskrivningar).toEqual({ ingående: 0, årets: 1_500, utgående: 1_500 })
    expect(r.told).toEqual([expect.stringMatching(/Kontrollera att anläggningsregistret är komplett och att årets avskrivningar är bokförda/)])
  })

  it('shows the nedskrivning also when an asset is missing in the register', async () => {
    const r = await report(framework, '1229', { '1229': DEPRECIATION, '1228': WRITE_DOWNS }, {
      registeredOn: '1228',
      vouchers: [writtenDownOn('1228'), { date: '2025-05-01', description: 'Server', lines: [['1220', 10_000, 0], ['1930', 0, 10_000]] }],
    })
    expect(r.nedskrivningar).toMatchObject({ årets: 500 })
    expect(r.told).toEqual([expect.stringMatching(/Kontrollera att anläggningsregistret är komplett/)])
  })

  it('says that nothing tells the two apart when the assets are not in the register', async () => {
    const r = await report(framework, '1229', { '1229': BOTH }, { inRegister: false })
    expect(r.writeDownRows.join('\n')).toMatch(/Utgående nedskrivningar: −3 000 kr/)
    expect(r.told).toEqual([expect.stringMatching(/konto 1229 har enligt sitt namn både avskrivningar och nedskrivningar.*Lägg in tillgångarna i anläggningsregistret/)])
  })

  it('asks for no asset that is in the register when the post has a table and its nedskrivningar do not add up', async () => {
    const written = { id: 'adj', asset_id: 'computer', component_id: null, kind: 'impairment', adjustment_date: '2024-12-31', fiscal_period_id: 'fp-2024', amount: 1_000, recoverable_amount: null, reason: 'Skadad', expense_account: '7730', accumulated_account: '1228', journal_entry_id: 'je-adj', journal_entry: { status: 'posted' }, created_at: '2024-12-31T12:00:00Z' }
    const r = await report(framework, '1229', { '1229': BOTH, '1228': WRITE_DOWNS }, {
      computer: { value_adjustments: [written] },
      vouchers: [writtenDownOn('1228', '2024-12-31', 1_000), { date: '2025-06-30', description: 'Återförd för hand', lines: [['1228', 1_000, 0], ['7780', 0, 1_000]] }],
    })
    expect([...r.told, ...r.refused].filter((said) => /Lägg in tillgångarna/.test(said))).toEqual([])
    expect(r.readForBoth).toEqual([['1229', 2_000, 0, 0]])
  })
})
