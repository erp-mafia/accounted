/**
 * Shape 3 of vat_declaration_special_entries (migration 20261130120000): a
 * momsredovisning that nets to zero is no business activity.
 *
 * The reported case, with illustrative amounts: a month with only
 * reverse-charge purchases of services from another EU country, settled by a
 * verifikat that clears 2614 against 2645. The source system wrote a zero line
 * on 2650 beside them and the SIE import drops zero lines, so the settlement
 * holds 26xx lines only. Neither earlier shape caught it, the rutor read it,
 * and rutor 30 and 48 came out 0 where the month has them.
 *
 * What stays read: reverse-charge or import VAT booked on a verifikat of its
 * own (it charges VAT, the other direction), a move between two output or two
 * input accounts, a 26xx verifikat with any other account on a line, and a
 * verifikat a person marked as no momsredovisning.
 *
 * The account lists are the REAL ones the app passes; the same cases pin the
 * TypeScript restatement in voucher-vat-impact-shapes.pg.test.ts.
 */
import { describe, expect, it } from 'vitest'
import { insertPostedJournalEntry, seedCompany } from './fixtures'
import { getPool } from './setup'
import { nextSeq, postStorno, stornoEntry, type CashCompany } from './kontantmetod-carry-fixtures'
import { VAT_ACCOUNTS, VAT_SETTLEMENT_NET_ACCOUNTS } from '@/lib/reports/vat-declaration'
import { momsredovisningShapeOfLines } from '@/lib/vat/voucher-vat-impact'

const ALL_ACCOUNTS = [...VAT_ACCOUNTS, ...VAT_SETTLEMENT_NET_ACCOUNTS]
const START = '2026-04-01'
const END = '2026-04-30'

type Line = [account: string, debit: number, credit: number]

const SERVICE_A: Line[] = [['4535', 207.88, 0], ['2645', 51.97, 0], ['2614', 0, 51.97], ['1930', 0, 207.88]]
const SERVICE_B: Line[] = [['4535', 453.46, 0], ['2645', 113.37, 0], ['2614', 0, 113.37], ['2440', 0, 453.46]]
const ZERO_NET_SETTLEMENT: Line[] = [['2614', 165.34, 0], ['2645', 0, 165.34]]
const flipped = (lines: Line[]): Line[] => lines.map(([account, debit, credit]): Line => [account, credit, debit])
const impactLines = (lines: Line[]) =>
  lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount }))

/** Only 26xx (and 3740) but no momsredovisning that nets to zero: read. */
const READ: Array<[string, Line[]]> = [
  ['reverse-charge VAT booked on its own', [['2645', 25, 0], ['2614', 0, 25]]],
  ['import VAT booked on its own', [['2645', 25, 0], ['2615', 0, 25]]],
  ['a move between two output VAT accounts', [['2611', 100, 0], ['2621', 0, 100]]],
  ['a move between two input VAT accounts', [['2641', 100, 0], ['2645', 0, 100]]],
  ['a correction between ordinary output and input VAT', [['2611', 100, 0], ['2641', 0, 100]]],
  ['a combined omföring with lines on both sides', [['2614', 100, 0], ['2621', 0, 100], ['2645', 100, 0], ['2641', 0, 100]]],
  ['a clearing with a vilande account on a line', [['2614', 1000, 0], ['2645', 0, 400], ['2618', 0, 600]]],
  ['a clearing with a cost on a line', [['2614', 100, 0], ['2645', 0, 90], ['6992', 0, 10]]],
]

/** Every output line in debit, every input line in credit, one self-assessed: a momsredovisning. */
const CLEARS: Array<[string, Line[]]> = [
  ['a zero-net momsredovisning of reverse-charge VAT', ZERO_NET_SETTLEMENT],
  ['one of import VAT', [['2615', 300, 0], ['2645', 0, 300]]],
  ['one over several accounts, with öresutjämning', [['2611', 250.4, 0], ['2614', 40, 0], ['2641', 0, 250], ['2645', 0, 40], ['3740', 0, 0.4]]],
]

async function seed() {
  const seeded = await seedCompany()
  const company: CashCompany = { ...seeded, nextPeriodId: seeded.fiscalPeriodId }
  const post = (lines: Line[], entryDate = '2026-04-30', sourceType = 'import') =>
    insertPostedJournalEntry({
      userId: seeded.userId,
      companyId: seeded.companyId,
      fiscalPeriodId: seeded.fiscalPeriodId,
      voucherNumber: nextSeq() % 1_000_000_000,
      entryDate,
      description: 'moms clearing shape',
      sourceType,
      lines: lines.map(([accountNumber, debitAmount, creditAmount]) => ({ accountNumber, debitAmount, creditAmount })),
    })
  return { company, companyId: seeded.companyId, userId: seeded.userId, post }
}

async function figure(companyId: string) {
  const { rows } = await getPool().query(
    'SELECT public.get_vat_declaration_totals($1,$2,$3,$4,$5,$6) AS payload',
    [companyId, START, END, ALL_ACCOUNTS, VAT_ACCOUNTS, VAT_SETTLEMENT_NET_ACCOUNTS],
  )
  const payload = rows[0].payload as {
    totals: Array<{ account_number: string; debit: number; credit: number }>
    settlement_shaped_entries: Array<{ id: string }>
  }
  const totals = new Map(payload.totals.map((t) => [t.account_number, { debit: Number(t.debit), credit: Number(t.credit) }]))
  return {
    balanceOf: (account: string) => totals.get(account) ?? { debit: 0, credit: 0 },
    shaped: new Set(payload.settlement_shaped_entries.map((e) => e.id)),
  }
}

async function drilled(companyId: string, account: string) {
  const { rows } = await getPool().query<{ journal_entry_id: string }>(
    'SELECT journal_entry_id FROM public.get_vat_ruta_source_lines($1,$2,$3,$4,$5,$6)',
    [companyId, START, END, [account], VAT_ACCOUNTS, VAT_SETTLEMENT_NET_ACCOUNTS],
  )
  return new Set(rows.map((r) => r.journal_entry_id))
}

async function setLedgerDaysReady(companyId: string, ready: boolean) {
  await getPool().query(
    ready
      ? 'INSERT INTO public.ledger_account_days_companies (company_id) VALUES ($1) ON CONFLICT DO NOTHING'
      : 'DELETE FROM public.ledger_account_days_companies WHERE company_id = $1',
    [companyId],
  )
}

describe('vat_declaration_special_entries: a momsredovisning that nets to zero stays out of the rutor', () => {
  it.each([true, false])('reads the month\'s reverse-charge VAT and leaves its settlement out (ledger days built: %s)', async (ready) => {
    const { companyId, post } = await seed()
    await setLedgerDaysReady(companyId, ready)
    const a = await post(SERVICE_A, '2026-04-08')
    const b = await post(SERVICE_B, '2026-04-30')
    const settlement = await post(ZERO_NET_SETTLEMENT)

    const read = await figure(companyId)
    expect(read.shaped.has(settlement)).toBe(true)
    expect(read.shaped.has(a)).toBe(false)
    expect(read.shaped.has(b)).toBe(false)
    // Ruta 30 reads 2614 in credit, ruta 48 2645 in debit: 51.97 + 113.37.
    expect(read.balanceOf('2614')).toEqual({ debit: 0, credit: 165.34 })
    expect(read.balanceOf('2645')).toEqual({ debit: 165.34, credit: 0 })
    expect(read.balanceOf('4535')).toEqual({ debit: 661.34, credit: 0 })
    // The drill-down lists what the figure sums.
    for (const account of ['2614', '2645']) {
      const listed = await drilled(companyId, account)
      expect(listed.has(a)).toBe(true)
      expect(listed.has(b)).toBe(true)
      expect(listed.has(settlement)).toBe(false)
    }
  })

  it.each(CLEARS)('takes %s for a momsredovisning, and its storno', async (_label, lines) => {
    const { company, companyId, post } = await seed()
    const id = await post(lines)
    expect((await figure(companyId)).shaped.has(id)).toBe(true)
    // Its storno books every line on the other side and stays out with it,
    // so the annulled pair never reaches the rutor.
    const storno = await stornoEntry(company, id, { date: '2026-04-30' })
    const after = await figure(companyId)
    expect(after.shaped.has(id)).toBe(true)
    expect(after.shaped.has(storno)).toBe(true)
    for (const account of ['2611', '2614', '2615', '2641', '2645']) {
      expect(after.balanceOf(account)).toEqual({ debit: 0, credit: 0 })
    }
    // The restatement reads both the same way.
    expect(momsredovisningShapeOfLines(impactLines(lines), ['1630'])).toBe('moms_clearing_shape')
    expect(momsredovisningShapeOfLines(impactLines(flipped(lines)), ['1630'], { storno: true })).toBe('moms_clearing_shape')
  })

  it('keeps a storno dated in a later period out, as its original was', async () => {
    const { company, companyId, post } = await seed()
    const id = await post(ZERO_NET_SETTLEMENT)
    const storno = await stornoEntry(company, id, { date: '2026-05-12' })
    const { rows } = await getPool().query(
      'SELECT public.get_vat_declaration_totals($1,$2,$3,$4,$5,$6) AS payload',
      [companyId, '2026-05-01', '2026-05-31', ALL_ACCOUNTS, VAT_ACCOUNTS, VAT_SETTLEMENT_NET_ACCOUNTS],
    )
    const shaped = new Set((rows[0].payload.settlement_shaped_entries as Array<{ id: string }>).map((e) => e.id))
    expect(shaped.has(storno)).toBe(true)
  })

  it.each([true, false])('keeps a moved storno out, whose original stays posted (ledger days built: %s)', async (ready) => {
    // A rättelse of a verifikat in a closed or locked year puts the storno in
    // the first open period and leaves the original 'posted'
    // (storno-service.ts): the built path must still find it.
    const { company, companyId, post } = await seed()
    await setLedgerDaysReady(companyId, ready)
    const id = await post(ZERO_NET_SETTLEMENT)
    const storno = await postStorno(company, id, { date: '2026-05-12' })
    const { rows } = await getPool().query(
      'SELECT public.get_vat_declaration_totals($1,$2,$3,$4,$5,$6) AS payload',
      [companyId, '2026-05-01', '2026-05-31', ALL_ACCOUNTS, VAT_ACCOUNTS, VAT_SETTLEMENT_NET_ACCOUNTS],
    )
    const payload = rows[0].payload as {
      totals: Array<{ account_number: string; debit: number; credit: number }>
      settlement_shaped_entries: Array<{ id: string }>
    }
    expect(payload.settlement_shaped_entries.map((e) => e.id)).toContain(storno)
    for (const account of ['2614', '2645']) {
      const total = payload.totals.find((t) => t.account_number === account)
      expect(Number(total?.debit ?? 0)).toBe(0)
      expect(Number(total?.credit ?? 0)).toBe(0)
    }
  })

  it.each([true, false])('keeps a storno dated before its original, in an earlier period, out (ledger days built: %s)', async (ready) => {
    // A storno may be dated anywhere in its original's räkenskapsår: here the
    // original lies after the declared period, so the built path cannot find
    // the storno through an original dated inside it.
    const { company, companyId, post } = await seed()
    await setLedgerDaysReady(companyId, ready)
    const id = await post(ZERO_NET_SETTLEMENT, '2026-05-12')
    const storno = await stornoEntry(company, id, { date: '2026-04-20' })
    const read = await figure(companyId)
    expect(read.shaped.has(storno)).toBe(true)
    for (const account of ['2614', '2645']) {
      expect(read.balanceOf(account)).toEqual({ debit: 0, credit: 0 })
      expect((await drilled(companyId, account)).has(storno)).toBe(false)
    }
  })

  it.each(READ)('reads %s', async (_label, lines) => {
    const { companyId, post } = await seed()
    const id = await post(lines)
    expect((await figure(companyId)).shaped.has(id)).toBe(false)
    expect(momsredovisningShapeOfLines(impactLines(lines), ['1630'])).toBeNull()
  })

  it('reads the storno of reverse-charge VAT booked on its own, as its original', async () => {
    const { company, companyId, post } = await seed()
    const id = await post([['2645', 25, 0], ['2614', 0, 25]])
    const storno = await stornoEntry(company, id, { date: '2026-04-30' })
    const read = await figure(companyId)
    expect(read.shaped.has(id)).toBe(false)
    expect(read.shaped.has(storno)).toBe(false)
  })

  it('reads one a person marked as no momsredovisning, and its storno', async () => {
    const { company, companyId, userId, post } = await seed()
    const id = await post(ZERO_NET_SETTLEMENT)
    await getPool().query(
      `INSERT INTO public.vat_momsredovisning_marks (company_id, journal_entry_id, action, actor)
       VALUES ($1, $2, 'not_momsredovisning', $3)`,
      [companyId, id, userId],
    )
    const storno = await stornoEntry(company, id, { date: '2026-04-30' })
    const read = await figure(companyId)
    expect(read.shaped.has(id)).toBe(false)
    expect(read.shaped.has(storno)).toBe(false)
  })
})
