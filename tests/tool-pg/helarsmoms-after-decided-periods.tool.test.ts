/**
 * A helårsmoms period after a switch from kvartalsmoms, end to end through a
 * real supabase-js client, a real PostgREST and the real ledger functions.
 *
 * The case: an aktiebolag with räkenskapsår 2024-12-01..2025-11-30 moves to
 * helårsmoms. A change to a beskattningsår applies after the end of the
 * beskattningsår in which Skatteverket was told (SFL 26 kap. 16 §), so that
 * year is declared in quarters, each with its momsredovisning in the books:
 * Skatteverket holds decisions for 202412, 202503, 202506 and 202509, one for
 * 202511, the period ending with the räkenskapsår, and none for 202512. The
 * helårsmoms period was the whole räkenskapsår, so the report and the
 * momsredovisning counted December to September again.
 *
 * The decisions go in the way the Skatteverket connection keeps them
 * (recordVatDecision, an upsert over PostgREST on the service role), and the
 * period, the declaration and the momsredovisning are read the way the Moms
 * page and the agent read them. The judge is Skatteverket's own decided net
 * for 202511: the period starts after the last decided quarter only when it
 * equals the books' net from there. The amounts are made up; the shape is the
 * case's. The table's own rules are in tests/pg/vat-skatteverket-decisions.pg.test.ts.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { beforeAll, describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod, insertPostedJournalEntry } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { computeVatDeclaration, resolvePeriodDates } from '@/lib/reports/vat-declaration'
import { buildVatSettlementProposal } from '@/lib/reports/vat-settlement'
import { buildFiledAmounts } from '@/lib/reports/vat-manual-filing'
import { recordVatDecision } from '@/lib/reports/vat-skatteverket-decisions'
import { createToolPgClient } from './client'

type Line = [account: string, debit: number, credit: number]

interface Books {
  userId: string
  companyId: string
  year2425: string
  year2526: string
  voucher: number
}

/** The books' net as filed from 2025-10-01, and over the whole räkenskapsår. */
const REMAINDER_NET = -400
const WHOLE_YEAR_NET = -6150

async function post(books: Books, date: string, lines: Line[], sourceType = 'manual'): Promise<string> {
  books.voucher += 1
  return insertPostedJournalEntry({
    userId: books.userId,
    companyId: books.companyId,
    fiscalPeriodId: date >= '2025-12-01' ? books.year2526 : books.year2425,
    voucherNumber: books.voucher,
    entryDate: date,
    description: `Verifikat ${books.voucher}`,
    sourceType,
    lines: lines.map(([accountNumber, debitAmount, creditAmount]) => ({ accountNumber, debitAmount, creditAmount })),
  })
}

/** An inköp with ingående moms, paid from the bank. */
const purchase = (vat: number): Line[] => [
  ['6540', vat * 4, 0],
  ['2641', vat, 0],
  ['1930', 0, vat * 5],
]

async function seedSwitchYear(): Promise<Books> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const year2425 = await insertFiscalPeriod({
    userId, companyId, periodStart: '2024-12-01', periodEnd: '2025-11-30', name: 'Räkenskapsår 2024/2025',
  })
  const year2526 = await insertFiscalPeriod({
    userId, companyId, periodStart: '2025-12-01', periodEnd: '2026-11-30', name: 'Räkenskapsår 2025/2026',
  })
  const books: Books = { userId, companyId, year2425, year2526, voucher: 0 }

  // December: a service bought from outside the EU (reverse charge, rutor 22
  // and 30, declared in 202412) and input VAT.
  await post(books, '2024-12-16', [['4531', 1000, 0], ['2614', 0, 250], ['2645', 250, 0], ['1930', 0, 1000]])
  await post(books, '2024-12-20', purchase(1250))
  // The quarter's momsredovisning: what 202412 decided for December.
  await post(books, '2024-12-31', [['2614', 250, 0], ['2645', 0, 250], ['2641', 0, 1250], ['1650', 1250, 0]])
  // Three quarters, each declared and booked to 1650.
  for (const [day, end, vat] of [['2025-02-10', '2025-03-31', 2000], ['2025-05-12', '2025-06-30', 1500], ['2025-08-11', '2025-09-30', 1000]] as const) {
    await post(books, day, purchase(vat))
    await post(books, end, [['2641', 0, vat], ['1650', vat, 0]])
  }
  // The months after the last quarter, the period ending 202511.
  await post(books, '2025-10-02', purchase(350))
  await post(books, '2025-11-24', [['5420', 201.2, 0], ['2641', 50.3, 0], ['1930', 0, 251.5]])
  return books
}

/** The decisions as the connection keeps them, read from Skatteverket in this order. */
async function keepDecisions(supabase: SupabaseClient, companyId: string, yearEnd: number | null) {
  for (const [period, summaMoms] of [['202412', -1250], ['202503', -2000], ['202506', -1500], ['202509', -1000]] as const) {
    await recordVatDecision(supabase, companyId, period, { beslutadTidpunkt: '2026-01-15T08:00:00Z', momsuppgift: { summaMoms } })
  }
  await recordVatDecision(
    supabase,
    companyId,
    '202511',
    yearEnd === null ? { beslutadTidpunkt: '2026-02-12T08:00:00Z' } : { beslutadTidpunkt: '2026-02-12T08:00:00Z', momsuppgift: { summaMoms: yearEnd } },
  )
}

let supabase: SupabaseClient

beforeAll(() => {
  supabase = createToolPgClient()
})

describe('helårsmoms after a switch from kvartalsmoms, over PostgREST', () => {
  it('reads the whole räkenskapsår until Skatteverket\'s decisions are kept: the double count the fix is for', async () => {
    const books = await seedSwitchYear()

    const { declaration } = await computeVatDeclaration(supabase, books.companyId, 'yearly', 2025, 1)

    expect(declaration.period).toMatchObject({ start: '2024-12-01', end: '2025-11-30' })
    expect(declaration).not.toHaveProperty('helarsmomsDecisions')
    // December's reverse charge and every quarter's input VAT again.
    expect(declaration.rutor).toMatchObject({ ruta22: 1000, ruta30: 250 })
    expect(buildFiledAmounts(declaration.rutor).net).toBe(WHOLE_YEAR_NET)
  })

  it('starts the period after the last decided quarter once the decision for 202511 equals the books from there', async () => {
    const books = await seedSwitchYear()
    await keepDecisions(supabase, books.companyId, REMAINDER_NET)

    const stored = await getPool().query(
      `SELECT redovisningsperiod, summa_moms::int AS summa_moms FROM public.vat_skatteverket_decisions
        WHERE company_id = $1 ORDER BY redovisningsperiod`,
      [books.companyId],
    )
    expect(stored.rows.map((r) => [r.redovisningsperiod, r.summa_moms])).toEqual([
      ['202412', -1250], ['202503', -2000], ['202506', -1500], ['202509', -1000], ['202511', REMAINDER_NET],
    ])

    await expect(resolvePeriodDates(supabase, books.companyId, 'yearly', 2025, 1, books.year2425)).resolves.toEqual({
      start: '2025-10-01',
      end: '2025-11-30',
      source: 'fiscal_period',
      helarsmomsDecisions: {
        applied: true,
        fiscalYearStart: '2024-12-01',
        lastDecidedPeriod: '202509',
        remainderStart: '2025-10-01',
        yearEndPeriod: '202511',
        yearEndDecidedNet: REMAINDER_NET,
        remainderNet: REMAINDER_NET,
      },
    })

    const { declaration } = await computeVatDeclaration(supabase, books.companyId, 'yearly', 2025, 1)
    expect(declaration.period).toMatchObject({ start: '2025-10-01', end: '2025-11-30' })
    expect(declaration.rutor).toMatchObject({ ruta22: 0, ruta30: 0, ruta48: 400.3 })
    expect(buildFiledAmounts(declaration.rutor).net).toBe(REMAINDER_NET)

    // The momsredovisning of the same months, with nothing booked for them yet.
    const proposal = await buildVatSettlementProposal(supabase, books.companyId, 'yearly', 2025, 1)
    expect(proposal.period).toMatchObject({ start: '2025-10-01', end: '2025-11-30' })
    expect(proposal.filed_net).toBe(REMAINDER_NET)
    expect(proposal.lines.find((line) => line.account_number === '2641')).toMatchObject({ debit_amount: 0, credit_amount: 400.3 })
    expect(proposal.lines.some((line) => ['2614', '2645'].includes(line.account_number))).toBe(false)
    expect(proposal.existing_entries).toEqual([])
  })

  it('keeps the whole räkenskapsår, naming both amounts, when the decision for 202511 is not the books\' net from October', async () => {
    const books = await seedSwitchYear()
    await keepDecisions(supabase, books.companyId, -350)

    const { declaration } = await computeVatDeclaration(supabase, books.companyId, 'yearly', 2025, 1)

    expect(declaration.period).toMatchObject({ start: '2024-12-01', end: '2025-11-30' })
    expect(buildFiledAmounts(declaration.rutor).net).toBe(WHOLE_YEAR_NET)
    expect(declaration.helarsmomsDecisions).toMatchObject({
      applied: false,
      remainderStart: '2025-10-01',
      yearEndDecidedNet: -350,
      remainderNet: REMAINDER_NET,
    })

    // A newer read of the decision (an omprövning) replaces the stored one.
    await recordVatDecision(supabase, books.companyId, '202511', { momsuppgift: { summaMoms: REMAINDER_NET } })
    await expect(resolvePeriodDates(supabase, books.companyId, 'yearly', 2025, 1)).resolves.toMatchObject({
      start: '2025-10-01',
      helarsmomsDecisions: { applied: true },
    })
  })

  it('keeps the whole räkenskapsår when the decision for 202511 carries no amount', async () => {
    const books = await seedSwitchYear()
    await keepDecisions(supabase, books.companyId, null)

    await expect(resolvePeriodDates(supabase, books.companyId, 'yearly', 2025, 1)).resolves.toMatchObject({
      start: '2024-12-01',
      end: '2025-11-30',
      helarsmomsDecisions: { applied: false, yearEndDecidedNet: null, remainderNet: null },
    })
  })

  it('leaves the next räkenskapsår, the first helårsmoms year, whole', async () => {
    const books = await seedSwitchYear()
    await keepDecisions(supabase, books.companyId, REMAINDER_NET)
    await post(books, '2026-03-02', purchase(300))
    await recordVatDecision(supabase, books.companyId, '202611', { momsuppgift: { summaMoms: -300 } })

    await expect(resolvePeriodDates(supabase, books.companyId, 'yearly', 2026, 1)).resolves.toEqual({
      start: '2025-12-01',
      end: '2026-11-30',
      source: 'fiscal_period',
    })
  })
})
