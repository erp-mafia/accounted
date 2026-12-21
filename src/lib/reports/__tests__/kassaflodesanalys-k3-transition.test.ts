/**
 * The transition to K3 in the kassaflödesanalys, over the in-memory ledger.
 *
 * The transition books the differences between K2's and K3's principles
 * directly against equity in the opening balance sheet (K3 35.11), the
 * balance sheet at the transition date (35.6), the first day of the first
 * K3 year (35.7 andra stycket). Its verifikat is no payment: the statement
 * holds the year's in- and utbetalningar (ÅRL 6 kap. 5 §, K3 7.3), and a
 * transaction without a payment stays out of it (K3 kapitel 7, kommentar
 * "Transaktioner som inte medför betalningar"). The year opens with it.
 *
 * Every other verifikat reads as before: only the ones the company's
 * transition booked (isK3TransitionVoucher) and their storno move.
 */
import { describe, expect, it } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { TRANSITION_DESCRIPTION } from '@/lib/bokslut/k3-transition/transition'
import { generateKassaflodesanalysWithStatement } from '../kassaflodesanalys'

type Tables = Record<string, LedgerRow[]>
type Line = [account: string, debit: number, credit: number]

const CO = BOOKS_COMPANY_ID

/** A copy of the books with one more verifikat. */
function withVoucher(tables: Tables, entry: LedgerRow & { id: string }, lines: Line[]): Tables {
  return {
    ...tables,
    journal_entries: [
      ...tables.journal_entries,
      {
        company_id: CO,
        voucher_series: 'A',
        voucher_number: tables.journal_entries.length + 1,
        status: 'posted',
        source_type: 'manual',
        reverses_id: null,
        correction_of_id: null,
        ...entry,
      },
    ],
    journal_entry_lines: [
      ...tables.journal_entry_lines,
      ...lines.map(([account, debit, credit], index) => ({
        id: `${entry.id}-l${index}`,
        journal_entry_id: entry.id,
        company_id: CO,
        account_number: account,
        debit_amount: debit,
        credit_amount: credit,
        line_description: null,
        dimensions: {},
      })),
    ],
  }
}

/** The verifikat commitK3TransitionPosting books: source type system, the transition's text, its year's first day. */
function transitionVoucher(tables: Tables, id: string, periodId: string, date: string, amount: number, extra: LedgerRow = {}) {
  return withVoucher(
    tables,
    { id, fiscal_period_id: periodId, entry_date: date, description: TRANSITION_DESCRIPTION, source_type: 'system', ...extra },
    [['2091', amount, 0], ['2240', 0, amount]],
  )
}

/** The company's transition to K3, made on `periodId` and recording `entryId` (k3_transitions). */
function transitionRecord(tables: Tables, periodId: string, entryId: string | null): Tables {
  return {
    ...tables,
    k3_transitions: [
      {
        id: 'k3t-1',
        company_id: CO,
        fiscal_period_id: periodId,
        journal_entry_id: entryId,
        committed_at: '2025-02-01T10:00:00Z',
        deferred_tax_relief: false,
        relief_rules: [],
        changed_principles: 'Uppskjuten skatt redovisas.',
        opening_deferred_tax: 16_480,
        deferred_tax_items: [],
      },
    ],
  }
}

/** A dividend decided from 2098 and paid from the bank in `periodId`. */
function dividend(tables: Tables, periodId: string, year: string, amount: number): Tables {
  const decided = withVoucher(
    tables,
    { id: `div-${year}`, fiscal_period_id: periodId, entry_date: `${year}-04-20`, description: 'Utdelning enligt årsstämman' },
    [['2098', amount, 0], ['2898', 0, amount]],
  )
  return withVoucher(
    decided,
    { id: `div-paid-${year}`, fiscal_period_id: periodId, entry_date: `${year}-05-20`, description: 'Utdelning utbetald' },
    [['2898', amount, 0], ['1930', 0, amount]],
  )
}

async function cashFlow(tables: Tables, periodId = 'fp-2025') {
  const db = createLedgerFakeDb({ companyId: CO, tables })
  return generateKassaflodesanalysWithStatement(db.supabase as never, CO, periodId, { includePreviousYear: true })
}

const BOOKS = dividend(reportBooks('aktiebolag'), 'fp-2025', '2025', 5_000)

describe('the K3 transition in the kassaflödesanalys', () => {
  it('is no cash flow in its year: the testunderlag repro', async () => {
    // The opening balance holds the cash against balanserat resultat; the
    // year's only verifikat is the transition (2091 debit, 2240 credit).
    const period = {
      id: 'fp-2024', company_id: CO, name: '2024', period_start: '2024-01-01', period_end: '2024-12-31',
      previous_period_id: null, opening_balance_entry_id: 'ib-2024', closing_entry_id: null,
      is_closed: false, closed_externally: false, locked_at: null,
    }
    let tables: Tables = { fiscal_periods: [period], journal_entries: [], journal_entry_lines: [], chart_of_accounts: [] }
    tables = withVoucher(
      tables,
      { id: 'ib-2024', fiscal_period_id: 'fp-2024', entry_date: '2024-01-01', description: 'Ingående balans', source_type: 'opening_balance' },
      [['1930', 100_000, 0], ['2091', 0, 100_000]],
    )
    tables = transitionRecord(transitionVoucher(tables, 'k3-2024', 'fp-2024', '2024-01-01', 16_480), 'fp-2024', 'k3-2024')

    const report = await cashFlow(tables, 'fp-2024')
    expect(report.statement.current.amounts.utbetald_utdelning).toBe(0)
    expect(report.statement.current.amounts.justeringar_ej_kassaflode).toBe(0)
    expect(report.statement.current.amounts.arets_kassaflode).toBe(0)
    expect(report.statement.current.reconciliation.is_reconciled).toBe(true)
    expect(report.finansierings.utdelningar).toBe(0)
    expect(report.lopande.ovriga_ej_kassaflodesposter).toBe(0)
  })

  it('reads the year as opening with the transition: the statement of the same books without it', async () => {
    const withTransition = transitionRecord(transitionVoucher(BOOKS, 'k3-2025', 'fp-2025', '2025-01-01', 16_480), 'fp-2025', 'k3-2025')
    const [report, without] = await Promise.all([cashFlow(withTransition), cashFlow(BOOKS)])

    expect(report.statement.current.amounts.utbetald_utdelning).toBe(-5_000)
    expect(report.statement).toEqual(without.statement)
    // The summary the API returns reads the same rows.
    const { statement: _a, ...sections } = report
    const { statement: _b, ...sectionsWithout } = without
    expect(sections).toEqual(sectionsWithout)
  })

  it('keeps it out of the next year\'s comparison column', async () => {
    // Made on 2024: the transition opens 2024, and 2025's IB carries it.
    const books2024 = dividend(reportBooks('aktiebolag'), 'fp-2024', '2024', 5_000)
    let withTransition = transitionRecord(transitionVoucher(books2024, 'k3-2024', 'fp-2024', '2024-01-01', 16_480), 'fp-2024', 'k3-2024')
    const ib2025 = withTransition.fiscal_periods.find((period) => period.id === 'fp-2025')!.opening_balance_entry_id as string
    withTransition = {
      ...withTransition,
      journal_entry_lines: [
        ...withTransition.journal_entry_lines,
        { id: 'ib-2025-2091', journal_entry_id: ib2025, company_id: CO, account_number: '2091', debit_amount: 16_480, credit_amount: 0, line_description: null, dimensions: {} },
        { id: 'ib-2025-2240', journal_entry_id: ib2025, company_id: CO, account_number: '2240', debit_amount: 0, credit_amount: 16_480, line_description: null, dimensions: {} },
      ],
    }
    const [report, without] = await Promise.all([cashFlow(withTransition), cashFlow(books2024)])

    expect(report.statement.previous_status).toBe('included')
    expect(report.statement.previous?.amounts.utbetald_utdelning).toBe(-5_000)
    expect(report.statement.previous).toEqual(without.statement.previous)
    expect(report.statement.current).toEqual(without.statement.current)

    // And in its own year.
    const [own, ownWithout] = await Promise.all([cashFlow(withTransition, 'fp-2024'), cashFlow(books2024, 'fp-2024')])
    expect(own.statement.current.amounts.utbetald_utdelning).toBe(-5_000)
    expect(own.statement).toEqual(ownWithout.statement)
  })

  it('opens the year with every line the transition booked, not only the deferred tax', async () => {
    // A finance lease recognised at the transition (35.28), a provision and a
    // deferred tax asset, all against balanserat resultat (35.11): no
    // acquisition, no borrowing and no justering in the year.
    const tables = transitionRecord(
      withVoucher(
        BOOKS,
        { id: 'k3-wide', fiscal_period_id: 'fp-2025', entry_date: '2025-01-01', description: TRANSITION_DESCRIPTION, source_type: 'system' },
        [['1220', 50_000, 0], ['2350', 0, 42_000], ['2290', 0, 6_000], ['1370', 1_236, 0], ['2091', 0, 3_236]],
      ),
      'fp-2025',
      'k3-wide',
    )
    const [report, without] = await Promise.all([cashFlow(tables), cashFlow(BOOKS)])

    expect(report.statement.current.amounts.investering_materiella).toBe(0)
    expect(report.statement.current.amounts.upptagna_lan).toBe(0)
    expect(report.statement).toEqual(without.statement)
  })

  it('takes a transition reversed and booked again with its storno, whatever day the storno carries', async () => {
    let tables = transitionVoucher(BOOKS, 'k3-first', 'fp-2025', '2025-01-01', 10_000, { status: 'reversed' })
    tables = withVoucher(
      tables,
      {
        id: 'k3-first-storno', fiscal_period_id: 'fp-2025', entry_date: '2025-03-15',
        description: `Storno: ${TRANSITION_DESCRIPTION}`, source_type: 'storno', reverses_id: 'k3-first',
      },
      [['2091', 0, 10_000], ['2240', 10_000, 0]],
    )
    tables = transitionRecord(transitionVoucher(tables, 'k3-again', 'fp-2025', '2025-01-01', 16_480), 'fp-2025', 'k3-again')
    const [report, without] = await Promise.all([cashFlow(tables), cashFlow(BOOKS)])

    expect(report.statement).toEqual(without.statement)
  })

  it('reads the rows again when the transition is committed while the report is read', async () => {
    // The transition is started (no verifikat yet) and committed right after
    // the year's trial balance is read, before its verifikat are: the rows
    // never counted them, so the report reads the rows again. The year moves
    // 2091 and 2240 on its own too, so the rows hold both accounts.
    const books = withVoucher(
      withVoucher(
        BOOKS,
        { id: 'omforing-2025', fiscal_period_id: 'fp-2025', entry_date: '2025-04-15', description: 'Omföring av föregående års resultat' },
        [['2098', 1_000, 0], ['2091', 0, 1_000]],
      ),
      { id: 'deferred-2025', fiscal_period_id: 'fp-2025', entry_date: '2025-12-31', description: 'Uppskjuten skatt', source_type: 'year_end' },
      [['8940', 1_200, 0], ['2240', 0, 1_200]],
    )
    const started = transitionRecord(books, 'fp-2025', null)
    const committed = transitionVoucher(books, 'k3-late', 'fp-2025', '2025-01-01', 16_480)
    const db = createLedgerFakeDb({ companyId: CO, tables: structuredClone(started) })
    const rpc = db.supabase.rpc.getMockImplementation()!
    let commits = 0
    db.supabase.rpc.mockImplementation(async (name: string, args: Record<string, unknown> = {}) => {
      const answer = await rpc(name, args)
      if (name === 'get_trial_balance_aggregates' && args.p_fiscal_period_id === 'fp-2025' && commits === 0) {
        commits += 1
        db.tables.journal_entries.push(committed.journal_entries.at(-1)!)
        db.tables.journal_entry_lines.push(...committed.journal_entry_lines.filter((line) => line.journal_entry_id === 'k3-late'))
        db.tables.k3_transitions[0].journal_entry_id = 'k3-late'
      }
      return answer
    })
    const [report, without] = await Promise.all([
      generateKassaflodesanalysWithStatement(db.supabase as never, CO, 'fp-2025', { includePreviousYear: true }),
      cashFlow(books),
    ])

    expect(commits).toBe(1)
    expect(report.statement).toEqual(without.statement)
  })

  it('refuses a year whose postings keep changing while its rows and the transition are read', async () => {
    const tables = transitionRecord(transitionVoucher(BOOKS, 'k3-2025', 'fp-2025', '2025-01-01', 16_480), 'fp-2025', 'k3-2025')
    const db = createLedgerFakeDb({ companyId: CO, tables: structuredClone(tables) })
    const rpc = db.supabase.rpc.getMockImplementation()!
    let fees = 0
    db.supabase.rpc.mockImplementation(async (name: string, args: Record<string, unknown> = {}) => {
      const answer = await rpc(name, args)
      if (name === 'get_trial_balance_aggregates' && args.p_fiscal_period_id === 'fp-2025') {
        // Someone books a bank fee after every read of the rows.
        fees += 1
        const id = `fee-${fees}`
        db.tables.journal_entries.push({
          id, company_id: CO, fiscal_period_id: 'fp-2025', entry_date: '2025-06-01', description: 'Bankavgift',
          voucher_series: 'A', voucher_number: 900 + fees, status: 'posted', source_type: 'manual', reverses_id: null, correction_of_id: null,
        })
        db.tables.journal_entry_lines.push(
          { id: `${id}-d`, journal_entry_id: id, company_id: CO, account_number: '6570', debit_amount: 10, credit_amount: 0, line_description: null, dimensions: {} },
          { id: `${id}-c`, journal_entry_id: id, company_id: CO, account_number: '1930', debit_amount: 0, credit_amount: 10, line_description: null, dimensions: {} },
        )
      }
      return answer
    })

    await expect(
      generateKassaflodesanalysWithStatement(db.supabase as never, CO, 'fp-2025'),
    ).rejects.toThrow('The books changed while the kassaflödesanalys was read')
    // The first read and the rereads, then it stops.
    expect(fees).toBe(4)
  })

  it('moves nothing the company\'s transition did not book', async () => {
    // A verifikat shaped like the transition, in a company that has made none,
    // or whose transition is made on another year, reads as booked. It moves a
    // working-capital debt: one against uppskjuten skatt alone is a
    // transaction without a payment, whoever booked it (isWithoutPayment).
    const lookalike = withVoucher(
      BOOKS,
      { id: 'k3-lookalike', fiscal_period_id: 'fp-2025', entry_date: '2025-01-01', description: TRANSITION_DESCRIPTION, source_type: 'system' },
      [['2091', 16_480, 0], ['2990', 0, 16_480]],
    )
    const withoutRecord = await cashFlow(lookalike)
    const recordOnAnotherYear = await cashFlow(transitionRecord(lookalike, 'fp-2024', null))
    const without = await cashFlow(BOOKS)

    for (const report of [withoutRecord, recordOnAnotherYear]) {
      expect(report.statement.current.amounts.utbetald_utdelning).toBe(-21_480)
      expect(report.statement.current.amounts.forandring_rorelseskulder).toBe(
        without.statement.current.amounts.forandring_rorelseskulder + 16_480,
      )
      expect(report.statement.current.amounts.arets_kassaflode).toBe(without.statement.current.amounts.arets_kassaflode)
    }
    expect(recordOnAnotherYear.statement).toEqual(withoutRecord.statement)
  })
})
