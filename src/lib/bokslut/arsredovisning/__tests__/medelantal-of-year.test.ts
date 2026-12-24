import { beforeEach, describe, expect, it } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { loadMedelantalOfYear, payAccountsOf } from '../medelantal-of-year'

type Line = [account: string, debit: number, credit: number]
interface Voucher {
  /** 2025-06-25 unless said. */
  date?: string
  lines: Line[]
  /** The salary run that booked it. */
  run?: string
  source?: { source_type: string; source_id?: string | null; reverses_id?: string }
  status?: 'reversed'
}

const COMPANY = 'company-1'
const ONE_EMPLOYEE = [{ employment_start: '2020-01-01', employment_end: null, employment_degree: 100, employment_type: 'employee' }]

const salary = (account: string, extra: Partial<Voucher> = {}): Voucher => ({
  lines: [[account, 30_000, 0], ['2710', 0, 9_000], ['1930', 0, 21_000]], ...extra,
})
const runs = ['2025-06-25', '2025-07-25'].map((date) => salary('7210', { date, run: date }))

let db: ReturnType<typeof createLedgerFakeDb>
let refuse: string | null

/** The year's figure with one employee in Löner, from the verifikat it has. */
async function figure(vouchers: Voucher[], year: Partial<Parameters<typeof loadMedelantalOfYear>[2]> = {}) {
  const journal_entries: LedgerRow[] = []
  const journal_entry_lines: LedgerRow[] = []
  const salary_runs: LedgerRow[] = [{ id: 'of-another-company', company_id: 'company-2' }]
  vouchers.forEach(({ date = '2025-06-25', lines, run, source, status = 'posted' }, index) => {
    if (run) salary_runs.push({ id: run, company_id: COMPANY })
    journal_entries.push({
      id: `je-${index}`, company_id: COMPANY, status, entry_date: date,
      ...(run ? { source_type: 'salary_payment', source_id: run } : source ?? { source_type: 'manual', source_id: null }),
    })
    lines.forEach(([account_number, debit_amount, credit_amount], line) =>
      journal_entry_lines.push({
        id: `l-${index}-${line}`, company_id: COMPANY, journal_entry_id: `je-${index}`, account_number, debit_amount, credit_amount,
      }))
  })
  db = createLedgerFakeDb({ companyId: COMPANY, tables: { journal_entries, journal_entry_lines, salary_runs } })
  if (refuse) {
    const from = db.supabase.from.getMockImplementation()!
    db.supabase.from.mockImplementation((table) =>
      table === 'salary_runs'
        ? ({ select: () => ({ eq: () => ({ in: async () => ({ data: null, error: { code: '57014', message: refuse } }) }) }) } as never)
        : from(table))
  }
  const net = new Map<string, number>()
  for (const { lines } of vouchers.filter(({ source }) => source?.source_type !== 'year_end')) {
    for (const [account, debit, credit] of lines) net.set(account, (net.get(account) ?? 0) + debit - credit)
  }
  const preClosing = [...net].map(([account_number, amount]) => ({
    account_number, closing_debit: Math.max(amount, 0), closing_credit: Math.max(-amount, 0),
  }))
  const { figure } = await loadMedelantalOfYear(db.supabase as never, COMPANY, {
    period_start: '2025-01-01', period_end: '2025-12-31', override: null, register: ONE_EMPLOYEE,
    payAccounts: payAccountsOf(preClosing as never), ...year,
  })
  return figure
}

beforeEach(() => {
  refuse = null
})

describe('loadMedelantalOfYear', () => {
  it('counts from Löner when salary runs booked all the salaries', async () => {
    expect(await figure(runs)).toBe(1)
  })

  it.each([
    ['one of three was paid through Löner, the others by hand', [...runs, salary('7210'), salary('7010')]],
    ['the first half of the year was imported', [...runs, salary('7210', { date: '2025-01-25', source: { source_type: 'import' } })]],
    ['the salaries were booked from the bank', [salary('7210', { source: { source_type: 'bank_transaction', source_id: 'tx-1' } })]],
    ['the first half of the year is in the ingående balans', [...runs, salary('7210', { date: '2025-01-01', source: { source_type: 'opening_balance' } })]],
    ['somebody was paid on the last day of the year', [...runs, salary('7210', { date: '2025-12-31' })]],
    [
      'a salary booked by hand was moved to another account',
      [...runs, { lines: [['7010', 5_000, 0], ['1930', 0, 5_000]] }, { lines: [['7210', 5_000, 0], ['7010', 0, 5_000]] }],
    ],
    [
      'a salary was paid in one verifikat with the holiday pay the year owes',
      [...runs, { date: '2025-12-31', lines: [['7210', 3_000, 0], ['1930', 0, 3_000], ['7290', 5_000, 0], ['2920', 0, 5_000]] }],
    ],
    [
      'a salary was paid in one verifikat with a rent paid in advance',
      [...runs, { date: '2025-12-31', lines: [['7210', 3_000, 0], ['1930', 0, 3_000], ['1710', 5_000, 0], ['5010', 0, 5_000]] }],
    ],
    [
      "the salary booked by hand is less than what was taken back of last year's upplupna löner",
      [{ date: '2025-01-01', lines: [['2910', 40_000, 0], ['7210', 0, 40_000]] }, salary('7210')],
    ],
    ['a salary was booked as owed during the year', [...runs, { lines: [['7010', 5_000, 0], ['2910', 0, 5_000]] }]],
    ['another payroll labels its verifikat as salary', [...runs, salary('7210', { source: { source_type: 'salary_payment', source_id: 'elsewhere' } })]],
    ['another payroll names no run', [...runs, salary('7210', { source: { source_type: 'salary_payment' } })]],
    ['another payroll labels a benefit', [{ lines: [['7385', 5_000, 0], ['7399', 0, 5_000]], source: { source_type: 'salary_payment', source_id: 'elsewhere' } }]],
    ['the run is another company\'s', [salary('7210', { source: { source_type: 'salary_payment', source_id: 'of-another-company' } })]],
  ] satisfies Array<[string, Voucher[]]>)('is not known when %s', async (_what, vouchers) => {
    expect(await figure(vouchers)).toBeNull()
  })

  // Booked by hand or in the bokslut in a company whose salaries are all in Löner.
  it.each<[string, Voucher, Voucher?]>([
    ['semesterlöneskulden, kollektivanställda', { date: '2025-09-30', lines: [['7090', 6_000, 0], ['2920', 0, 6_000]] }],
    ['semesterlöneskulden, tjänstemän', { date: '2025-09-30', lines: [['7290', 6_000, 0], ['2920', 0, 6_000]] }],
    ['semesterlöneskulden, företagsledare', { date: '2025-09-30', lines: [['7292', 6_000, 0], ['2920', 0, 6_000]] }],
    ['upplupna löner', { date: '2025-12-31', lines: [['7210', 15_000, 0], ['2910', 0, 15_000]] }],
    ['upplupna löner with their avgifter', { date: '2025-12-31', lines: [['7219', 15_000, 0], ['7510', 4_713, 0], ['2990', 0, 19_713]] }],
    [
      'upplupna löner in one verifikat with a semesterlöneskuld that went down',
      { date: '2025-12-31', lines: [['7210', 15_000, 0], ['2910', 0, 15_000], ['2920', 5_000, 0], ['7290', 0, 5_000]] },
    ],
    ['upplupna semesterlöner booked as a salary', { date: '2025-12-31', lines: [['7210', 6_000, 0], ['2920', 0, 6_000]] }],
    [
      'upplupna löner in one verifikat with a rent paid in advance',
      { date: '2025-12-31', lines: [['7210', 15_000, 0], ['2910', 0, 15_000], ['1710', 5_000, 0], ['5010', 0, 5_000]] },
    ],
    ["last year's upplupna löner taken back", { date: '2025-01-01', lines: [['2910', 15_000, 0], ['7210', 0, 15_000]] }],
    ['a styrelsearvode', { lines: [['7240', 50_000, 0], ['2710', 0, 15_000], ['1930', 0, 35_000]] }],
    ['a bilersättning', { lines: [['7331', 1_850, 0], ['2890', 0, 1_850]], source: { source_type: 'expense_claim', source_id: 'claim-1' } }],
    ['the leasing of a company car', { lines: [['7385', 5_000, 0], ['2440', 0, 5_000]] }],
    [
      'a salary booked by hand and reversed',
      { status: 'reversed', lines: [['7010', 30_000, 0], ['1930', 0, 30_000]] },
      { lines: [['1930', 30_000, 0], ['7010', 0, 30_000]], source: { source_type: 'storno' } },
    ],
    [
      'a resultatavslut taken back when the year was opened again',
      { date: '2025-12-31', status: 'reversed', lines: [['8999', 60_000, 0], ['7210', 0, 60_000]], source: { source_type: 'year_end' } },
      { date: '2025-12-31', lines: [['7210', 60_000, 0], ['8999', 0, 60_000]], source: { source_type: 'storno', reverses_id: 'je-2' } },
    ],
    ['a salary moved to another account', { lines: [['7010', 30_000, 0], ['7210', 0, 30_000]] }],
    ['a refund', { lines: [['1930', 2_000, 0], ['7210', 0, 2_000]] }],
    ['the resultatavslut', { date: '2025-12-31', lines: [['8999', 60_000, 0], ['7210', 0, 60_000]], source: { source_type: 'year_end' } }],
  ])('is known all the same beside %s', async (_what, ...vouchers) => {
    expect(await figure([...runs, ...vouchers.filter((voucher) => voucher !== undefined)])).toBe(1)
  })

  it('is not known when nothing but upplupna löner or a bilersättning says that somebody worked', async () => {
    expect(await figure([{ date: '2025-12-31', lines: [['7210', 15_000, 0], ['2910', 0, 15_000]] }])).toBeNull()
    expect(await figure([{ lines: [['7331', 1_850, 0], ['2890', 0, 1_850]] }])).toBeNull()
  })

  it('counts from Löner when the runs paid only a benefit', async () => {
    expect(await figure([{ run: 'benefit', lines: [['7385', 5_000, 0], ['7399', 0, 5_000]] }])).toBe(1)
  })

  it('reads no verifikat when a figure is typed, nothing was paid, or the books are not in Accounted', async () => {
    expect(await figure([salary('7210')], { override: 3 })).toBe(3)
    expect(db.total()).toBe(0)
    expect(await figure([{ lines: [['7240', 50_000, 0], ['1930', 0, 50_000]] }], { register: [] })).toBe(0)
    expect(db.total()).toBe(0)
    expect(await figure([salary('7210'), { lines: [['1930', 30_000, 0], ['7210', 0, 30_000]] }], { register: [] })).toBe(0)
    expect(db.total()).toBe(0)
    expect(await figure(runs, { payAccounts: null })).toBeNull()
    expect(db.total()).toBe(0)
  })

  it('asks for salary runs only when a verifikat names one', async () => {
    await figure([salary('7210', { source: { source_type: 'bank_transaction', source_id: 'tx-1' } })])
    expect(db.counts()).toEqual({ 'rpc:get_entries_with_account_lines': 1 })
  })

  it('is not known from an SIE balance file, which has no verifikat', async () => {
    expect(await figure([], { payAccounts: ['7210'] })).toBeNull()
  })

  it('fails when the salary runs cannot be read', async () => {
    refuse = 'canceling statement due to statement timeout'
    await expect(figure(runs)).rejects.toThrow('statement timeout')
  })
})
