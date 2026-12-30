/**
 * What a VAT registration in another country does to the Swedish figures and
 * checks: nothing. The hand-made company
 * (tests/fixtures/vat-registration-company.ts) is booked twice on real
 * Postgres, with and without its Dutch verifikat, and every Swedish reader of
 * revenue and VAT accounts must answer the same for both. The year's own
 * statements do hold the Dutch business: its VAT is a short-term debt there.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import type { OperationContext } from '@/lib/operations/types'
import { generateBalanceSheet } from '@/lib/reports/balance-sheet'
import { generateINK2Declaration } from '@/lib/reports/ink2/ink2-engine'
import { generateKassaflodesanalys } from '@/lib/reports/kassaflodesanalys'
import { calculateVatLiability } from '@/lib/reports/kpi'
import { generatePeriodiskSammanstallning } from '@/lib/reports/periodisk-sammanstallning'
import { findRcBasisGaps } from '@/lib/reports/rc-basis-gaps'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { computeVatCloseCheck } from '@/lib/reports/vat-close-check'
import { computeVatDeclaration } from '@/lib/reports/vat-declaration'
import { buildVatSettlementProposal } from '@/lib/reports/vat-settlement'
import { computeSettlementAccountDrift } from '@/lib/reports/vat-settlement-account-drift'
import { vatDeclaredNotSettled } from '@/lib/unexplained/checks/vat-settlement'
import { listVatFilingsWithChanges } from '@/lib/vat/filed-period-changes'
import { markVatPeriodFiled } from '@/lib/vat/filing-record-store'
import { bookCompany, type CompanyBooks } from '../fixtures/vat-registration-company-books'
import { seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  shim.rest ??= createPgRest({ role: 'service_role' })
  return {
    ...actual,
    createServiceRoleClient: (_url: string, _key: string, options?: Parameters<typeof actual.createServiceRoleClient>[2]) =>
      actual.createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
        ...options,
        global: { ...options?.global, fetch: shim.rest!.fetch },
        realtime: { transport: UnusedRealtimeTransport as never },
      }),
  }
})

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: (...args: unknown[]) => console.error(...args), child: () => log } as never

type Company = CompanyBooks & { ctx: OperationContext; fiscalPeriodId: string }

async function company(abroad: boolean): Promise<Company> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const query = (sql: string, values: unknown[]) => getPool().query(sql, values)
  await query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered, moms_period)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true, 'quarterly')`,
    [userId, companyId],
  )
  await query(`SELECT public.seed_chart_of_accounts($1::uuid, 'aktiebolag')`, [companyId])
  const ctx = { supabase: createServiceClientNoCookies(), companyId, userId, log } as OperationContext
  const booked = await bookCompany({ ctx, query, fiscalPeriodId, abroad })
  const post = (entry_date: string, description: string, lines: Array<[string, number, number]>) =>
    createJournalEntry(ctx.supabase, companyId, userId, {
      fiscal_period_id: fiscalPeriodId,
      entry_date,
      description,
      source_type: 'manual',
      lines: lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
    })
  await post('2026-10-05', 'Sverige oktober', [['1930', 5_000, 0], ['3001', 0, 4_000], ['2611', 0, 1_000]])
  await post('2026-10-26', 'Moms juli till september', [['2611', 2_500, 0], ['2641', 0, 1_000], ['2650', 0, 1_500]])
  if (abroad) {
    // One Dutch purchase of the third quarter waits for attest.
    await query(`UPDATE public.supplier_invoices SET status = 'registered' WHERE company_id = $1 AND id = $2`, [companyId, booked.documentIds.get('sup-1')])
    await post('2026-10-12', 'Nederländerna oktober', [['1930', 12_100, 0], ['3110', 0, 10_000], ['2680', 0, 2_100]])
    await post('2026-10-30', 'Betald moms Nederländerna kvartal 3', [['2683', 21_651.45, 0], ['1930', 0, 21_651.45]])
  }
  return { ctx, fiscalPeriodId, ...booked }
}

/** An answer with this company's ids and voucher numbers replaced by what they stand for. */
async function read(of: Company, answer: unknown): Promise<unknown> {
  const { rows } = await getPool().query(
    `SELECT id::text, voucher_series, voucher_number, description, entry_date::text FROM public.journal_entries WHERE company_id = $1`,
    [of.ctx.companyId],
  )
  let text = JSON.stringify(answer, (_key, value) => (value instanceof Map ? Object.fromEntries(value) : value)) ?? 'null'
  const byNumber = new Map(rows.map((row) => [`${row.voucher_series}${row.voucher_number}`, `<${row.description} ${row.entry_date}>`]))
  for (const row of rows) text = text.replaceAll(row.id, `<${row.description} ${row.entry_date}>`)
  text = text.replace(/\b([A-Z])-?(\d+)\b/g, (label, series, number) => byNumber.get(`${series}${number}`) ?? label)
  text = text.replace(/"voucher_number":(\d+)/g, '"voucher_number":0').replace(/\bje_[0-9a-f]{32}\b/g, '<handle>')
  text = text.replaceAll(of.ctx.companyId, '<company>').replaceAll(of.ctx.userId, '<user>').replaceAll(of.fiscalPeriodId, '<year>')
  text = text.replace(/\d{4}-\d\d-\d\dT[\d:.]+(Z|\+00:00)/g, '<instant>').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')
  return JSON.parse(text)
}

/** The return without its count of invoice verifikat: that one is of every verifikat of the period, whatever it books. */
async function theReturn({ supabase, companyId }: OperationContext, type: 'quarterly' | 'yearly', period: number) {
  const { declaration: { invoiceCount: _verifikat, ...declaration }, ...rest } = await computeVatDeclaration(supabase, companyId, type, 2026, period)
  return { declaration, ...rest }
}

/** The close check without its two blockers about the bank rows and underlag of every verifikat, the Dutch ones too. */
async function closeCheck({ supabase, companyId }: OperationContext, period: number) {
  const check = await computeVatCloseCheck({ period_type: 'quarterly', year: 2026, period }, companyId, supabase)
  return { ...check, blockers: check.blockers.filter(({ kind }) => kind !== 'bank_unreconciled' && kind !== 'missing_high_value_receipts') }
}

describe('the Swedish readers beside a Dutch registration', () => {
  let dutch: Company
  let swedish: Company
  beforeAll(async () => {
    dutch = await company(true)
    swedish = await company(false)
    for (const { ctx } of [dutch, swedish]) {
      for (const [period, filedOn] of [[2, '2026-08-17'], [3, '2026-11-12']] as const) {
        const filed = await markVatPeriodFiled(ctx.supabase, ctx.companyId, { periodType: 'quarterly', year: 2026, period, filedOn } as never)
        if (!filed.ok) throw new Error(JSON.stringify(filed))
      }
    }
  }, 90_000)

  const QUARTERS = [1, 2, 3, 4]
  const readers: Array<[string, (of: Company) => Promise<unknown>]> = [
    ...QUARTERS.map((quarter): [string, (of: Company) => Promise<unknown>] => [`the return, quarter ${quarter}`, ({ ctx }) => theReturn(ctx, 'quarterly', quarter)]),
    ['the return, the year', ({ ctx }) => theReturn(ctx, 'yearly', 1)],
    ...QUARTERS.map((quarter): [string, (of: Company) => Promise<unknown>] => [`the close check, quarter ${quarter}`, ({ ctx }) => closeCheck(ctx, quarter)]),
    ...QUARTERS.map((quarter): [string, (of: Company) => Promise<unknown>] => [`the periodisk sammanställning, quarter ${quarter}`, ({ ctx }) => generatePeriodiskSammanstallning(ctx.supabase, ctx.companyId, 'quarterly', 2026, quarter)]),
    ['the reverse-charge gaps', ({ ctx }) => findRcBasisGaps(ctx.supabase, ctx.companyId, 'quarterly', 2026, 3)],
    ...QUARTERS.map((quarter): [string, (of: Company) => Promise<unknown>] => [`the settlement proposal, quarter ${quarter}`, ({ ctx }) => buildVatSettlementProposal(ctx.supabase, ctx.companyId, 'quarterly', 2026, quarter)]),
    ['the changes to a filed period', ({ ctx }) => listVatFilingsWithChanges(ctx.supabase, ctx.companyId)],
    ['the declared period without a momsredovisning', ({ ctx }) => vatDeclaredNotSettled.run({ supabase: ctx.supabase, companyId: ctx.companyId, today: '2026-12-25' })],
    ['the age of 2650 and 1650', ({ ctx }) => computeSettlementAccountDrift(ctx.supabase, ctx.companyId, '2026-12-25' as never)],
    ['the moms key figure', async ({ ctx, fiscalPeriodId }) => calculateVatLiability((await generateTrialBalance(ctx.supabase, ctx.companyId, fiscalPeriodId, { closingEntry: 'include' })).rows)],
  ]

  it.each(readers)('%s', async (_name, reader) => {
    const [withDutch, without] = await Promise.all([dutch, swedish].map(async (of) => read(of, await reader(of))))
    expect(withDutch).toEqual(without)
  })

  it('counts the Dutch invoice verifikat in the period, as the only difference in the return', async () => {
    const [withDutch, without] = await Promise.all(
      [dutch, swedish].map(({ ctx }) => computeVatDeclaration(ctx.supabase, ctx.companyId, 'quarterly', 2026, 3)),
    )
    // In the third quarter: seven Dutch invoices and credit notes beside the Swedish one.
    expect([withDutch.declaration.invoiceCount, without.declaration.invoiceCount]).toEqual([8, 1])
  })

  // At the year's end 2 100 of Dutch VAT (October) and 2 500 of Swedish (1 000 on 2611, 1 500 on 2650) are owed.
  describe('the statements hold the Dutch VAT as a short-term debt', () => {
    it('in the balance sheet, which ties', async () => {
      const { ctx, fiscalPeriodId } = dutch
      const report = await generateBalanceSheet(ctx.supabase, ctx.companyId, fiscalPeriodId)
      const moms = report.equity_liability_sections.find(({ title }) => title === 'Moms och punktskatter')
      expect(moms?.rows.filter(({ amount }) => amount !== 0).map(({ account_number, amount }) => [account_number, amount])).toEqual([
        ['2611', 1_000], ['2650', 1_500], ['2680', 2_100],
      ])
      expect(report.total_assets).toBe(report.total_equity_liabilities)
    })

    it('in INK2, on Övriga skulder', async () => {
      const [withDutch, without] = await Promise.all(
        [dutch, swedish].map(({ ctx, fiscalPeriodId }) => generateINK2Declaration(ctx.supabase, ctx.companyId, fiscalPeriodId)),
      )
      expect([withDutch.ink2r['7369'], without.ink2r['7369']]).toEqual([4_600, 2_500])
      expect(withDutch.totals.totalAssets).toBe(withDutch.totals.totalEquityLiabilities)
    })

    it('in the cash flow, as a change in short-term debts', async () => {
      const [withDutch, without] = await Promise.all(
        [dutch, swedish].map(({ ctx, fiscalPeriodId }) => generateKassaflodesanalys(ctx.supabase, ctx.companyId, fiscalPeriodId)),
      )
      // 2 100 of VAT and what the two Dutch suppliers are owed: 15 105.58 + 34 503.
      expect([withDutch.lopande.delta_kortfristiga_skulder, without.lopande.delta_kortfristiga_skulder]).toEqual([54_208.58, 2_500])
      expect([withDutch.unclassified_accounts, withDutch.reconciliation.is_reconciled]).toEqual([[], true])
    })
  })

  it('asked PostgREST for nothing the shim could not answer', () => {
    expect(shim.rest!.unsupported).toEqual([])
  })
})
