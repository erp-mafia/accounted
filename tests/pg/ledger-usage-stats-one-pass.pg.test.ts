/**
 * pg-real: get_ledger_usage_stats reads the window's lines once
 * (20261221093000_ledger_usage_stats_one_pass.sql) and answers exactly as the
 * 20261109090100 body did.
 *
 * The 20261109090100 definition is installed beside the new one, in a schema
 * of its own, and both are called on generated books: imported verifikat
 * with the wrappers previous systems write, payments, accruals, card and
 * reverse-charge purchases, sales, bank bookings with their transactions,
 * drafts, stornos and reversed originals, supplier invoices and account
 * names, in two companies, for several window starts. The two answers must be
 * the same jsonb, as the database owner and as the company's own user (RLS).
 * The new body reads an imported verifikat's lines and any other verifikat's
 * lines in two halves, so the books mix both.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { getPool, withUserContext } from './setup'
import {
  seedCompany,
  setActiveCompany,
  insertDraftJournalEntry,
  insertPostedJournalEntry,
  insertPostedBankJournalEntry,
} from './fixtures'

const BEFORE_SCHEMA = 'ledger_stats_before'

/** The 20261109090100 get_ledger_usage_stats, renamed into BEFORE_SCHEMA. */
function beforeDefinition(): string {
  const sql = readFileSync(
    join(process.cwd(), 'supabase/migrations/20261109090100_ledger_imported_counterparty_patterns.sql'),
    'utf8',
  )
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION public.get_ledger_usage_stats(')
  const bodyStart = sql.indexOf('AS $$', start)
  const end = sql.indexOf('$$;', bodyStart + 'AS $$'.length)
  if (start < 0 || bodyStart < 0 || end < 0) throw new Error('20261109090100 definition not found')
  return sql
    .slice(start, end + '$$;'.length)
    .replace('public.get_ledger_usage_stats(', `${BEFORE_SCHEMA}.get_ledger_usage_stats(`)
}

/** mulberry32: the same books on every run. */
function prng(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Line = [account: string, debit: number, credit: number]

const NAMES = ['Telia Sverige AB', 'Acme Konsult AB', 'Bygg Partner AB', 'Restaurang Kungen', 'SPOTIFY', 'Speditören AB', 'Kontorsvaror i Norden AB', 'Elbolaget AB']
const COSTS = ['4010', '4425', '5010', '5410', '5831', '6110', '6212', '6540', '6570']
const SALES = ['3001', '3041', '3051']
const CATEGORIES = ['expense_other', 'expense_travel', 'expense_bank_fees', 'uncategorized', 'income_services']
// Input VAT on the cost, as rate or reverse-charge leg; null: none.
const VAT_IN: Array<{ rate: number; lines: (net: number) => Line[] } | null> = [
  { rate: 0.25, lines: (n) => [['2641', Math.round(n * 0.25), 0]] },
  { rate: 0.12, lines: (n) => [['2641', Math.round(n * 0.12), 0]] },
  { rate: 0.06, lines: (n) => [['2640', Math.round(n * 0.06), 0]] },
  { rate: 0, lines: (n) => [['2645', Math.round(n * 0.25), 0], ['2614', 0, Math.round(n * 0.25)]] },
  { rate: 0, lines: (n) => [['2647', Math.round(n * 0.25), 0], ['2614', 0, Math.round(n * 0.25)]] },
  { rate: 0, lines: (n) => [['2641', Math.round(n * 0.25), 0], ['2615', 0, Math.round(n * 0.25)]] },
  null,
]
const VAT_OUT = [['2611', 0.25], ['2621', 0.12], ['2631', 0.06]] as const

/** Generated books for one company; returns the company and its user. */
async function generateBooks(seed: number): Promise<{ companyId: string; userId: string }> {
  const rand = prng(seed)
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  let voucher = 1
  const day = (): string => {
    const d = new Date(Date.UTC(2026, 0, 2) + Math.floor(rand() * 350) * 86_400_000)
    return d.toISOString().slice(0, 10)
  }

  await getPool().query(
    `INSERT INTO public.cash_accounts
       (id, company_id, ledger_account, currency, name, kind, card_issuer, card_last4,
        invoice_payee, is_primary, iban, source)
     VALUES ($1, $2, '2890', 'SEK', 'Företagskort', 'card', 'eurocard', ARRAY['3667'], false, false, NULL, 'manual')`,
    [randomUUID(), companyId],
  )
  // Names for some accounts only: the others answer account_name null.
  for (const account of ['1930', '2440', '2641', '4010', '5410', '6540', '3041']) {
    await getPool().query(
      `INSERT INTO public.chart_of_accounts
         (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
       VALUES ($1, $2, $3, 'Konto ' || $3, left($3, 1)::int,
               CASE WHEN $3 < '2000' THEN 'asset' WHEN $3 < '3000' THEN 'liability' WHEN $3 < '4000' THEN 'revenue' ELSE 'expense' END,
               CASE WHEN $3 < '2000' OR $3 >= '4000' THEN 'debit' ELSE 'credit' END)`,
      [userId, companyId, account],
    )
  }

  const purchase = (settle: string): Line[] => {
    const net = 100 + Math.floor(rand() * 5000)
    const vat = pick(VAT_IN)
    const vatLines = vat ? vat.lines(net) : []
    const owed = net + vatLines.reduce((s, [, d, c]) => s + d - c, 0)
    return [[pick(COSTS), net, 0], ...vatLines, [settle, 0, owed]]
  }
  const sale = (settle: string): Line[] => {
    const net = 100 + Math.floor(rand() * 8000)
    const [vatAccount, rate] = pick(VAT_OUT)
    const vat = Math.round(net * rate)
    return [[settle, net + vat, 0], [pick(SALES), 0, net], [vatAccount, 0, vat]]
  }
  const shapes: Array<() => { description: string; lines: Line[] }> = [
    () => ({ description: `Levfakt ${pick(NAMES)} (${voucher})`, lines: purchase('2440') }),
    () => ({ description: `Leverantörsfaktura från ${voucher} ${pick(NAMES)}, F-${voucher}`, lines: purchase('2440') }),
    () => ({ description: `Leverantörsfaktura: ${pick(NAMES)} - ${voucher} - text`, lines: purchase('2440') }),
    () => ({ description: pick(NAMES), lines: purchase('1930') }),
    () => ({ description: pick(NAMES), lines: purchase('2890') }),
    () => ({ description: `Kundfaktura ${pick(NAMES)} (${voucher})`, lines: sale('1510') }),
    () => ({ description: `Faktura ${voucher} ${pick(NAMES)}`, lines: sale('1930') }),
    () => {
      const amount = 100 + Math.floor(rand() * 3000)
      return { description: `Levbet ${pick(NAMES)} (${voucher})`, lines: [['2440', amount, 0], ['1930', 0, amount]] }
    },
    () => {
      const amount = 100 + Math.floor(rand() * 3000)
      return { description: `Kundbet ${pick(NAMES)} (${voucher})`, lines: [['1930', amount, 0], ['1510', 0, amount]] }
    },
    () => ({ description: 'Periodisering hyra', lines: [['1790', 500, 0], ['5010', 0, 500]] }),
    () => ({ description: `Levfakt  (${voucher})`, lines: purchase('2440') }),
    () => ({ description: pick(NAMES), lines: [...purchase('2440').slice(0, -1), ['3740', 0, 0.4], ['2440', 0, 0]].filter(([, d, c]) => d !== 0 || c !== 0) as Line[] }),
  ]
  const asLines = (lines: Line[]) =>
    lines.map(([accountNumber, debitAmount, creditAmount]) => ({ accountNumber, debitAmount, creditAmount }))
  const balance = (lines: Line[]): Line[] => {
    const diff = Math.round(lines.reduce((s, [, d, c]) => s + d - c, 0) * 100) / 100
    if (diff === 0) return lines
    return [...lines, diff > 0 ? ['1930', 0, diff] : ['1930', -diff, 0]]
  }

  for (let i = 0; i < 160; i++) {
    const { description, lines } = pick(shapes)()
    const entryDate = day()
    const roll = rand()
    const balanced = balance(lines)
    if (roll < 0.62) {
      await insertPostedJournalEntry({
        userId, companyId, fiscalPeriodId, entryDate, description,
        sourceType: 'import', voucherSeries: 'I', voucherNumber: voucher++, lines: asLines(balanced),
      })
    } else if (roll < 0.72) {
      await insertPostedJournalEntry({
        userId, companyId, fiscalPeriodId, entryDate, description,
        sourceType: 'manual', voucherSeries: 'A', voucherNumber: voucher++, lines: asLines(balanced),
      })
    } else if (roll < 0.88) {
      // A bank booking with the transaction that names the counterparty.
      const transactionId = randomUUID()
      const merchant = rand() < 0.5 ? pick(NAMES) : null
      await getPool().query(
        `INSERT INTO public.transactions
           (id, company_id, user_id, currency, amount, date, description,
            journal_entry_id, merchant_name, category, original_description)
         VALUES ($1, $2, $3, 'SEK', $9, $4, $5, NULL, $6, $7, $8)`,
        // The amount differs per row: an identical row is a duplicate import.
        [transactionId, companyId, userId, entryDate, `KORTKÖP ${pick(NAMES)}`, merchant, pick(CATEGORIES), rand() < 0.5 ? pick(NAMES) : null, -(500 + voucher)],
      )
      const cost = pick(COSTS)
      const entryId = await insertPostedBankJournalEntry({
        userId, companyId, fiscalPeriodId, entryDate, description, transactionId,
        voucherSeries: 'B', voucherNumber: voucher++,
        committedAt: new Date(Date.parse(`${entryDate}T00:00:00Z`) + Math.floor(rand() * 20) * 86_400_000).toISOString(),
        lines: asLines([[cost, 400, 0], ['2641', 100, 0], ['1930', 0, 500]]),
      })
      await getPool().query('UPDATE public.transactions SET journal_entry_id = $2 WHERE id = $1', [transactionId, entryId])
    } else if (roll < 0.93) {
      // A draft: never counted.
      const draftId = await insertDraftJournalEntry({
        userId, companyId, fiscalPeriodId, entryDate, status: 'draft', voucherNumber: 0, sourceType: 'import',
      })
      for (const [account, debit, credit] of balanced) {
        await getPool().query(
          `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
           VALUES ($1, $2, $3, $4)`,
          [draftId, account, debit, credit],
        )
      }
    } else {
      // Reversed as reverseEntry does it: a posted storno with the lines
      // swapped, the original flipped to 'reversed'.
      const undone = await insertPostedJournalEntry({
        userId, companyId, fiscalPeriodId, entryDate, description,
        sourceType: 'import', voucherSeries: 'I', voucherNumber: voucher++, lines: asLines(balanced),
      })
      const reversal = randomUUID()
      await getPool().query(
        `INSERT INTO public.journal_entries
           (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
            entry_date, description, source_type, status, reverses_id)
         VALUES ($1, $2, $3, $4, $5, 'A', $6, 'Makulering', 'storno', 'draft', $7)`,
        [reversal, userId, companyId, fiscalPeriodId, voucher++, entryDate, undone],
      )
      await getPool().query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
         SELECT $1, account_number, credit_amount, debit_amount FROM public.journal_entry_lines WHERE journal_entry_id = $2`,
        [reversal, undone],
      )
      await getPool().query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [reversal])
      await getPool().query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [undone, reversal])
    }
  }

  // Supplier invoices for supplier_patterns and vat_treatments_used.
  let arrival = 1
  for (const name of NAMES.slice(0, 4)) {
    const supplierId = randomUUID()
    await getPool().query(
      `INSERT INTO public.suppliers (id, user_id, company_id, name) VALUES ($1, $2, $3, $4)`,
      [supplierId, userId, companyId, name],
    )
    for (let k = 0; k < 4; k++) {
      const invoiceId = randomUUID()
      const isCreditNote = rand() < 0.15
      await getPool().query(
        `INSERT INTO public.supplier_invoices
           (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number,
            invoice_date, due_date, status, vat_treatment, is_credit_note, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, 1000, 250, 1250)`,
        [
          invoiceId, userId, companyId, supplierId, arrival++, `SI-${arrival}`, day(),
          isCreditNote ? 'credited' : pick(['registered', 'registered', 'reversed']),
          pick(['standard_25', 'reduced_12', 'reverse_charge']),
          isCreditNote,
        ],
      )
      for (const account of [pick(COSTS), pick(['2641', '1930', '3740', pick(COSTS)])]) {
        await getPool().query(
          `INSERT INTO public.supplier_invoice_items
             (supplier_invoice_id, description, quantity, unit_price, line_total, account_number, vat_rate, vat_amount)
           VALUES ($1, 'Rad', 1, 1000, 1000, $2, 0.25, 250)`,
          [invoiceId, account],
        )
      }
    }
  }
  return { companyId, userId }
}

type Pair = { before: Record<string, unknown>; after: Record<string, unknown>; same: boolean }

async function bothAsOwner(companyId: string, fromDate: string): Promise<Pair> {
  const { rows } = await getPool().query(
    `SELECT b.v AS before, a.v AS after, b.v = a.v AS same
     FROM (SELECT ${BEFORE_SCHEMA}.get_ledger_usage_stats($1, $2) AS v) b,
          (SELECT public.get_ledger_usage_stats($1, $2) AS v) a`,
    [companyId, fromDate],
  )
  return rows[0] as Pair
}

const WINDOW_STARTS = ['2025-12-21', '2026-03-15', '2026-07-01', '2026-11-30', '2027-01-01']

describe('get_ledger_usage_stats: the one-pass body answers as the 20261109090100 body', () => {
  const companies: Array<{ companyId: string; userId: string }> = []

  beforeAll(async () => {
    await getPool().query(`CREATE SCHEMA IF NOT EXISTS ${BEFORE_SCHEMA}`)
    await getPool().query(beforeDefinition())
    await getPool().query(`GRANT USAGE ON SCHEMA ${BEFORE_SCHEMA} TO authenticated`)
    await getPool().query(`GRANT EXECUTE ON FUNCTION ${BEFORE_SCHEMA}.get_ledger_usage_stats(uuid, date) TO authenticated`)
    companies.push(await generateBooks(20261221), await generateBooks(5150))
  }, 120_000)

  afterAll(async () => {
    await getPool().query(`DROP SCHEMA IF EXISTS ${BEFORE_SCHEMA} CASCADE`)
  })

  it('runs the new body, not the one installed beside it', async () => {
    const { rows } = await getPool().query(
      `SELECT p.prosrc LIKE '%window_lines AS MATERIALIZED%' AS one_pass
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = $1 AND p.proname = 'get_ledger_usage_stats'`,
      ['public'],
    )
    expect(rows).toEqual([{ one_pass: true }])
  })

  it('gives the same jsonb on generated books for every window start', async () => {
    for (const { companyId } of companies) {
      for (const fromDate of WINDOW_STARTS) {
        const { before, after, same } = await bothAsOwner(companyId, fromDate)
        expect(after).toEqual(before)
        expect(same).toBe(true)
      }
    }
  })

  it('compares books that fill every section, so the equality says something', async () => {
    for (const { companyId } of companies) {
      const { before } = await bothAsOwner(companyId, '2025-12-21')
      expect((before.account_usage as unknown[]).length).toBe(20)
      expect((before.imported_counterparty_patterns as unknown[]).length).toBeGreaterThan(3)
      expect((before.counterparty_patterns as unknown[]).length).toBeGreaterThan(0)
      expect((before.supplier_patterns as unknown[]).length).toBeGreaterThan(0)
      expect((before.vat_treatments_used as unknown[]).length).toBeGreaterThan(0)
      expect(before.median_booking_lag_days).not.toBeNull()
    }
  })

  it('gives the same jsonb as the company user, through RLS', async () => {
    const { companyId, userId } = companies[0]
    await setActiveCompany(userId, companyId)
    const pair = await withUserContext(userId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${BEFORE_SCHEMA}.get_ledger_usage_stats($1, '2026-03-15') AS before,
                public.get_ledger_usage_stats($1, '2026-03-15') AS after`,
        [companyId],
      )
      return rows[0] as { before: Record<string, unknown>; after: Record<string, unknown> }
    })
    expect((pair.after.account_usage as unknown[]).length).toBeGreaterThan(0)
    expect(pair.after).toEqual(pair.before)
  })

  it('answers empty sections for a company without books, as before', async () => {
    const { companyId } = await seedCompany()
    const { before, after } = await bothAsOwner(companyId, '2025-12-21')
    expect(after).toEqual(before)
    expect(after.account_usage).toEqual([])
    expect(after.imported_counterparty_patterns).toEqual([])
  })
})
