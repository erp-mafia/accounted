/**
 * A payment to the skattekonto whose bank text is only the company's own OCR
 * (lib/bookkeeping/own-skattekonto-ocr.ts) is told from another payment whose
 * text looks the same: it is proposed and booked on the skattekonto, refuses
 * moms, teaches nothing, and counts as a payment on its way to Skatteverket.
 *
 * The proposals and the booking run as they do in the app
 * (proposeForTransactions, categorizeTransaction), on a real supabase-js
 * client over the pool (postgrest-over-pg.ts), signed in as the company's
 * owner.
 */
import { describe, expect, it } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { getPool } from './setup'
import { createPgRest } from './postgrest-over-pg'
import { insertCashAccount, insertTransaction, seedCompany, setActiveCompany } from './fixtures'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { categorizeBodyFor } from '@/lib/bookkeeping/proposal'
import { readSkattekontoBankRows } from '@/lib/payments/orders/skattekonto-underway'
import { companySkattekontoOcr } from '@/lib/bookkeeping/own-skattekonto-ocr'
import { categorizeTransaction } from '@/lib/transactions/categorize-core'
import { proposeForTransactions } from '@/lib/transactions/propose'
import type { Transaction } from '@/types'

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

const DAY = '2026-03-16'
const OWN_OCR = '1655446688087'
const OTHER_OCR = '1655771133592'

async function books() {
  const { userId, companyId } = await seedCompany()
  await setActiveCompany(userId, companyId)
  const pool = getPool()
  await pool.query(`UPDATE public.companies SET org_number = '554466-8808', entity_type = 'aktiebolag' WHERE id = $1`, [companyId])
  await pool.query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     VALUES ($1, $2, '1930', 'Företagskonto', 1, 'asset', 'debit', true),
            ($1, $2, '1630', 'Skattekonto', 1, 'asset', 'debit', true),
            ($1, $2, '2641', 'Ingående moms', 2, 'liability', 'credit', true),
            ($1, $2, '5890', 'Övriga resekostnader', 5, 'expense', 'debit', true)`,
    [userId, companyId],
  )
  // What an earlier booking of a line with the same words taught.
  await pool.query(
    `INSERT INTO public.categorization_templates
       (company_id, user_id, counterparty_name, counterparty_aliases, debit_account, credit_account, vat_treatment, vat_account,
        occurrence_count, confidence, source, is_active)
     VALUES ($1, $2, 'inbet', ARRAY['inbet'], '5890', '1930', 'standard_25', '2641', 5, 0.8, 'user_approved', true)`,
    [companyId, userId],
  )
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930', isPrimary: true })
  const rest = createPgRest({ role: 'authenticated', userId })
  const client: SupabaseClient = createClient('http://pg-real.invalid', 'pg-real-anon', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
  const pay = (ocr: string, amount: number) =>
    insertTransaction({ companyId, userId, date: DAY, amount, cashAccountId, description: `Inbet ${ocr}` })
  return { userId, companyId, client, unsupported: rest.unsupported, own: await pay(OWN_OCR, -12225), other: await pay(OTHER_OCR, -500) }
}

describe("a bank line that carries only the company's own skattekonto OCR", () => {
  it('is proposed on the skattekonto, while the same words with another number keep what was learned', async () => {
    const b = await books()
    const { data, error } = await b.client.from('transactions').select('*').eq('company_id', b.companyId)
    if (error) throw error
    const { proposals } = await proposeForTransactions(b.client, b.companyId, data as Transaction[])
    expect(proposals[b.own]![0]).toMatchObject({ template_id: 'financial_tax_account', debit_account: '1630' })
    expect(proposals[b.own]!.some((p) => p.source === 'counterparty')).toBe(false)
    expect(proposals[b.other]![0]).toMatchObject({ source: 'counterparty', debit_account: '5890' })
    expect(b.unsupported).toEqual([])
  }, 60_000)

  it('refuses moms, books on the skattekonto and teaches nothing', async () => {
    const b = await books()
    const { data, error } = await b.client.from('transactions').select('*').eq('company_id', b.companyId)
    if (error) throw error
    const { proposals } = await proposeForTransactions(b.client, b.companyId, data as Transaction[])
    const book = (body: Parameters<typeof categorizeTransaction>[4]) =>
      runWithActor({ type: 'user' }, () =>
        categorizeTransaction(b.client, b.userId, b.companyId, b.own, body, { onBooked: 'refuse', invoiceMatchIntercept: false }),
      )

    const travel = await book({ is_business: true, category: 'expense_travel', vat_treatment: 'standard_25' })
    expect(travel, JSON.stringify(travel)).toMatchObject({ ok: false, code: 'TX_CATEGORIZE_SKATTEVERKET_VAT' })

    const booked = await book(categorizeBodyFor(proposals[b.own]![0]!))
    expect(booked, JSON.stringify(booked)).toMatchObject({ ok: true, dryRun: false })
    const { rows: lines } = await getPool().query(
      `SELECT l.account_number, l.debit_amount::float8 AS debit, l.credit_amount::float8 AS credit
         FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id
        WHERE e.company_id = $1 AND e.status = 'posted' ORDER BY l.account_number`,
      [b.companyId],
    )
    expect(lines).toEqual([
      { account_number: '1630', debit: 12225, credit: 0 },
      { account_number: '1930', debit: 0, credit: 12225 },
    ])
    const { rows: templates } = await getPool().query(
      'SELECT counterparty_name, debit_account, occurrence_count FROM public.categorization_templates WHERE company_id = $1',
      [b.companyId],
    )
    expect(templates).toEqual([{ counterparty_name: 'inbet', debit_account: '5890', occurrence_count: 5 }])
    expect(b.unsupported).toEqual([])
  }, 60_000)

  it('is read as a payment on its way to Skatteverket, and the other is not', async () => {
    const b = await books()
    const ownOcr = await companySkattekontoOcr(b.client, b.companyId)
    expect(ownOcr).toBe(OWN_OCR)
    const rows = await readSkattekontoBankRows(b.client, b.companyId, DAY, ownOcr)
    expect(rows.map((r) => Number(r.amount))).toEqual([-12225])
    expect(b.unsupported).toEqual([])
  }, 60_000)
})
