/**
 * A supplier match that replaces the bank row's own categorization, against
 * the real engine and the real commit (bookSupplierBankMatch, stornoExisting):
 *
 *   - what commit_journal_entry or the engine refuses the payment for, and
 *     that can be read beforehand, leaves the categorization posted on its
 *     row: an archived dimension value, a booking review rule when a key
 *     books, own lines that do not credit the bank account;
 *   - a refusal only the commit can give (a trigger here) comes after the
 *     storno: the answer says so, the row is unbooked and the invoice open,
 *     and the same match again books the payment with no second storno;
 *   - a row in another currency with no bank account linked settles on the
 *     company's account in that currency, where the commit looks for it.
 *
 * The HTTP hop to PostgREST is replaced by tests/pg/postgrest-over-pg.ts, as
 * in posting-parity-supplier-payments.pg.test.ts.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import type { CommitActor } from '@/lib/bookkeeping/actor-context'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { bookSupplierBankMatch, type SupplierBankMatchTransactionRow } from '@/lib/invoices/book-supplier-bank-match'
import type { OperationContext } from '@/lib/operations/types'
import { createSupplierInvoice, type CreateSupplierInvoiceInput } from '@/lib/supplier-invoices/create'
import { categorizeTransaction } from '@/lib/transactions/categorize-core'
import type { CreateJournalEntryLineInput, SupplierInvoice } from '@/types'
import { insertCashAccount, seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))

/** supabase-js resolves a WebSocket constructor eagerly; nothing here subscribes. */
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

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

interface Seed {
  userId: string
  companyId: string
  supplierId: string
  invoiceId: string
  transactionId: string
  /** The row's own categorization, posted. */
  ownEntryId: string
  supabase: ReturnType<typeof createServiceClientNoCookies>
}

let seed: Seed

/** Kontantmetoden: a registered, never-booked invoice and a categorized bank row that pays it. */
async function seedAll(): Promise<Seed> {
  const { userId, companyId } = await seedCompany()
  const db = getPool()
  await db.query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered, dimensions_enabled)
     VALUES ($1, $2, 'aktiebolag', 'cash', true, true)`,
    [userId, companyId],
  )
  const dimension = await db.query<{ id: string }>(
    `INSERT INTO public.dimensions (company_id, sie_dim_no, name, resets_annually, is_system, is_active)
     VALUES ($1, 6, 'Projekt', true, false, true)
     ON CONFLICT (company_id, sie_dim_no) DO UPDATE SET is_active = true
     RETURNING id::text AS id`,
    [companyId],
  )
  await db.query(
    `INSERT INTO public.dimension_values (company_id, dimension_id, code, name, is_active) VALUES ($1, $2, 'P1', 'P1', true)`,
    [companyId, dimension.rows[0]!.id],
  )
  const supplier = await db.query<{ id: string }>(
    `INSERT INTO public.suppliers (user_id, company_id, name, supplier_type, default_currency)
     VALUES ($1, $2, 'Kontorsbolaget', 'swedish_business', 'SEK') RETURNING id::text AS id`,
    [userId, companyId],
  )
  const supabase = createServiceClientNoCookies()
  const created = await runWithActor({ type: 'user', userId }, () =>
    createSupplierInvoice({ supabase, companyId, userId, log } as unknown as OperationContext, {
      supplier_id: supplier.rows[0]!.id,
      supplier_invoice_number: 'F-1',
      invoice_date: '2026-04-03',
      due_date: '2026-12-31',
      items: [{ description: 'Skärmar', amount: 1200, account_number: '5410', vat_rate: 0.25, dimensions: { '6': 'P1' } }],
    } as unknown as CreateSupplierInvoiceInput),
  )
  if (!created.ok || created.dryRun) throw new Error(JSON.stringify(created))
  const transactionId = randomUUID()
  await db.query(
    `INSERT INTO public.transactions (id, company_id, user_id, date, description, amount, currency, category)
     VALUES ($1, $2, $3, '2026-06-22', 'Kontorsbolaget F-1', -1500, 'SEK', 'uncategorized')`,
    [transactionId, companyId, userId],
  )
  const categorized = await runWithActor({ type: 'user', userId }, () =>
    categorizeTransaction(supabase, userId, companyId, transactionId, { is_business: true, category: 'expense_office' }, {
      onBooked: 'refuse',
      invoiceMatchIntercept: false,
    }),
  )
  expect(categorized.ok, JSON.stringify(categorized)).toBe(true)
  const row = await db.query<{ journal_entry_id: string }>(`SELECT journal_entry_id::text FROM public.transactions WHERE id = $1`, [transactionId])
  return { userId, companyId, supplierId: supplier.rows[0]!.id, invoiceId: created.invoice.id as string, transactionId, ownEntryId: row.rows[0]!.journal_entry_id, supabase }
}

/** The match as the two routes call it: the row and the invoice read now. */
async function match(actor: CommitActor, customLines?: CreateJournalEntryLineInput[]) {
  const { supabase, companyId, userId, transactionId, invoiceId } = seed
  const [{ data: transaction }, { data: invoice }] = await Promise.all([
    supabase.from('transactions').select('*').eq('id', transactionId).eq('company_id', companyId).single(),
    supabase.from('supplier_invoices').select('*, supplier:suppliers(*), items:supplier_invoice_items(*)').eq('id', invoiceId).eq('company_id', companyId).single(),
  ])
  return runWithActor(actor, () =>
    bookSupplierBankMatch(supabase, {
      transaction: transaction as unknown as SupplierBankMatchTransactionRow,
      invoice: invoice as unknown as SupplierInvoice,
      userId,
      companyId,
      log,
      customLines: customLines ?? null,
      match: { action: 'matched', method: 'manual_confirm', confidence: 1 },
      linkBasis: { basis: 'user_confirmed' },
      stornoExisting: true,
    }),
  )
}

async function state() {
  const db = getPool()
  const [entries, row, invoice] = await Promise.all([
    db.query<{ source_type: string; status: string; n: number }>(
      `SELECT source_type, status, count(*)::int AS n FROM public.journal_entries
        WHERE company_id = $1 AND status IN ('posted', 'reversed') GROUP BY 1, 2 ORDER BY 1, 2`,
      [seed.companyId],
    ),
    db.query<{ journal_entry_id: string | null; supplier_invoice_id: string | null }>(
      `SELECT journal_entry_id::text, supplier_invoice_id::text FROM public.transactions WHERE id = $1`,
      [seed.transactionId],
    ),
    db.query<{ status: string }>(`SELECT status FROM public.supplier_invoices WHERE id = $1`, [seed.invoiceId]),
  ])
  return {
    entries: entries.rows.map((e) => `${e.source_type} ${e.status} ${e.n}`),
    row: row.rows[0]!,
    invoice: invoice.rows[0]!.status,
  }
}

beforeEach(async () => {
  vi.stubEnv('POSTING_EVENTS', '')
  seed = await seedAll()
})

afterEach(() => {
  vi.unstubAllEnvs()
  expect(shim.rest?.unsupported.splice(0) ?? []).toEqual([])
})

const person = (): CommitActor => ({ type: 'user', userId: seed.userId })
const key = (): CommitActor => ({ type: 'api_key', label: 'key', userId: seed.userId })

describe('supplier match with the storno of the row\'s own categorization', () => {
  async function expectUntouched() {
    const after = await state()
    expect(after.entries).toEqual(['bank_transaction posted 1'])
    expect(after.row).toEqual({ journal_entry_id: seed.ownEntryId, supplier_invoice_id: null })
    expect(after.invoice).not.toBe('paid')
  }

  it('leaves the categorization when the invoice carries an archived dimension value', async () => {
    await getPool().query(`UPDATE public.dimension_values SET is_active = false WHERE company_id = $1 AND code = 'P1'`, [seed.companyId])
    expect(await match(person())).toMatchObject({ ok: false, code: 'DIMENSION_VALIDATION_FAILED' })
    await expectUntouched()
  })

  it('leaves the categorization when a booking review rule holds the payment for a person and a key books', async () => {
    await getPool().query(
      `INSERT INTO public.booking_review_rules (id, company_id, rule_id, version, accounts, created_by)
       VALUES ($1, $2, $1, 1, ARRAY['5410'], $3)`,
      [randomUUID(), seed.companyId, seed.userId],
    )
    expect(await match(key())).toMatchObject({ ok: false, code: 'BOOKING_REVIEW_REQUIRED' })
    await expectUntouched()
    // The person's own confirmation is the review: the storno and the payment post.
    expect(await match(person())).toMatchObject({ ok: true })
  })

  it('leaves the categorization when own lines do not credit the bank account', async () => {
    const result = await match(person(), [
      { account_number: '5410', debit_amount: 1500, credit_amount: 0 },
      { account_number: '2893', debit_amount: 0, credit_amount: 1500 },
    ])
    expect(result).toMatchObject({ ok: false, code: 'BANK_BOOKING_SETTLEMENT_CHANGED' })
    await expectUntouched()
  })

  it('a refusal at the commit answers that the storno stands, and the same match again completes it', async () => {
    const fn = `pg_test_refuse_payment_${randomUUID().replace(/-/g, '')}`
    await getPool().query(`
      CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.company_id = '${seed.companyId}'::uuid AND NEW.status = 'posted' AND NEW.source_type = 'supplier_invoice_cash_payment' THEN
          RAISE EXCEPTION 'Cannot write to locked/closed fiscal period';
        END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER ${fn} BEFORE UPDATE ON public.journal_entries FOR EACH ROW EXECUTE FUNCTION public.${fn}();`)
    try {
      expect(await match(person())).toMatchObject({
        ok: false,
        code: 'MATCH_SI_PAYMENT_FAILED_AFTER_STORNO',
        details: { reversed_journal_entry_id: seed.ownEntryId, cause: { code: 'PERIOD_LOCKED' } },
      })
    } finally {
      await getPool().query(`DROP TRIGGER IF EXISTS ${fn} ON public.journal_entries; DROP FUNCTION IF EXISTS public.${fn}();`)
    }
    const stopped = await state()
    expect(stopped.entries).toEqual(['bank_transaction reversed 1', 'storno posted 1'])
    expect(stopped.row).toEqual({ journal_entry_id: null, supplier_invoice_id: null })
    expect(stopped.invoice).not.toBe('paid')

    const again = await match(person())
    expect(again).toMatchObject({ ok: true })
    const done = await state()
    expect(done.entries).toEqual(['bank_transaction reversed 1', 'storno posted 1', 'supplier_invoice_cash_payment posted 1'])
    expect(done.row).toEqual({ journal_entry_id: again.ok ? again.journalEntryId : null, supplier_invoice_id: seed.invoiceId })
    expect(done.invoice).toBe('paid')
  })

  it('reverses and books a EUR row with no linked account on the EUR account', async () => {
    const { supabase, userId, companyId, supplierId } = seed
    await insertCashAccount({ companyId, ledgerAccount: '1930', currency: 'SEK' })
    await insertCashAccount({ companyId, ledgerAccount: '1932', currency: 'EUR' })
    await getPool().query(
      `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_group, account_type, normal_balance, is_active)
       VALUES ($1, $2, '1932', 'Valutakonto EUR', 1, '19', 'asset', 'debit', true)
       ON CONFLICT (company_id, account_number) DO UPDATE SET is_active = true`,
      [userId, companyId],
    )
    const created = await runWithActor({ type: 'user', userId }, () =>
      createSupplierInvoice({ supabase, companyId, userId, log } as unknown as OperationContext, {
        supplier_id: supplierId,
        supplier_invoice_number: 'F-2',
        invoice_date: '2026-04-03',
        due_date: '2026-12-31',
        currency: 'EUR',
        exchange_rate: 11,
        items: [{ description: 'Skärmar', amount: 100, account_number: '5410', vat_rate: 0.25 }],
      } as unknown as CreateSupplierInvoiceInput),
    )
    if (!created.ok || created.dryRun) throw new Error(JSON.stringify(created))
    const transactionId = randomUUID()
    await getPool().query(
      `INSERT INTO public.transactions (id, company_id, user_id, date, description, amount, currency, amount_sek, exchange_rate, category)
       VALUES ($1, $2, $3, '2026-06-23', 'Kontorsbolaget F-2', -125, 'EUR', -1375, 11, 'uncategorized')`,
      [transactionId, companyId, userId],
    )
    const categorized = await runWithActor({ type: 'user', userId }, () =>
      categorizeTransaction(supabase, userId, companyId, transactionId, { is_business: true, category: 'expense_office' }, {
        onBooked: 'refuse',
        invoiceMatchIntercept: false,
      }),
    )
    expect(categorized.ok, JSON.stringify(categorized)).toBe(true)

    seed = { ...seed, invoiceId: created.invoice.id as string, transactionId }
    const result = await match(person())
    expect(result).toMatchObject({ ok: true })
    const { rows } = await getPool().query<{ account_number: string; credit: string }>(
      `SELECT account_number, credit_amount::numeric(14,2)::text AS credit FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND credit_amount > 0`,
      [result.ok ? result.journalEntryId : null],
    )
    expect(rows).toEqual([{ account_number: '1932', credit: '1375.00' }])
  })
})
