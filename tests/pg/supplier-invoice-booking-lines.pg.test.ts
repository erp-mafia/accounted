/**
 * The kontering a supplier invoice shows before it is booked
 * (lib/supplier-invoices/booking-lines.ts), against real Postgres: an invoice
 * registered without a verifikat (defer_invoice_booking) previews exactly the
 * lines the Bokför step then posts, each with the currency and the amount in
 * it that journal_entry_lines then holds (a EUR invoice's skuld shows its EUR
 * amount before booking as after), the preview itself writes nothing (no
 * verifikat, no line, the invoice row as it was, no voucher number drawn), and
 * once booked the invoice shows the posted lines on their verifikat.
 *
 * What is not real: the HTTP hop to PostgREST, replaced by
 * tests/pg/postgrest-over-pg.ts as in posting-parity-supplier-invoices.pg.test.ts
 * (every request must stay inside the shim's grammar, asserted after each test).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { bookSupplierInvoice } from '@/lib/supplier-invoices/book-service'
import { readSupplierInvoiceBookingLines, type BookingLine } from '@/lib/supplier-invoices/booking-lines'
import { createSupplierInvoice, type CreateSupplierInvoiceInput } from '@/lib/supplier-invoices/create'
import type { OperationContext } from '@/lib/operations/types'
import { seedCompany } from './fixtures'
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
vi.mock('@/lib/supabase/server', async (importOriginal) => {
  const serviceClient = await import('@/lib/supabase/service-client')
  return {
    ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
    createServiceClient: () => serviceClient.createServiceRoleClient('', ''),
    createClient: async () => {
      throw new Error('pg-real: no request scope (cookie session) in this test')
    },
  }
})

afterEach(() => {
  const unsupported = shim.rest?.unsupported.splice(0) ?? []
  expect(unsupported).toEqual([])
})

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never
const asUser = <T,>(fn: () => Promise<T>) => runWithActor({ type: 'user' }, fn)

/** An aktiebolag under faktureringsmetoden that registers supplier invoices without booking them (Bokför later). */
async function seed() {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered, defer_invoice_booking)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true, true)`,
    [userId, companyId],
  )
  const supplier = async (name: string, type: string, currency: string) => {
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.suppliers (user_id, company_id, name, supplier_type, default_currency)
       VALUES ($1, $2, $3, $4, $5) RETURNING id::text AS id`,
      [userId, companyId, name, type, currency],
    )
    return rows[0]!.id
  }
  const ctx = { supabase: createServiceClientNoCookies(), companyId, userId, log } as OperationContext
  return {
    ctx,
    companyId,
    fiscalPeriodId,
    domestic: await supplier('Kontorsbolaget AB', 'swedish_business', 'SEK'),
    eu: await supplier('Hosting GmbH', 'eu_business', 'EUR'),
  }
}

/** Every verifikat of the company with its lines: what a preview must leave as it was. */
async function books(companyId: string) {
  const { rows } = await getPool().query(
    `SELECT je.id, je.voucher_series, je.voucher_number, je.status,
            (SELECT jsonb_agg(jsonb_build_object('account', l.account_number, 'debit', l.debit_amount, 'credit', l.credit_amount) ORDER BY l.sort_order)
               FROM public.journal_entry_lines l WHERE l.journal_entry_id = je.id) AS lines
       FROM public.journal_entries je
      WHERE je.company_id = $1
      ORDER BY je.created_at, je.id`,
    [companyId],
  )
  return rows
}

async function invoiceRow(id: string) {
  const { rows } = await getPool().query(`SELECT to_jsonb(si) AS row FROM public.supplier_invoices si WHERE si.id = $1`, [id])
  return rows[0]?.row
}

/** A verifikat's lines as journal_entry_lines holds them, in line order: what the preview must have shown. */
async function storedLines(journalEntryId: string): Promise<BookingLine[]> {
  const { rows } = await getPool().query<{
    account_number: string
    debit_amount: string
    credit_amount: string
    currency: string
    amount_in_currency: string | null
  }>(
    `SELECT account_number, debit_amount, credit_amount, currency, amount_in_currency
       FROM public.journal_entry_lines
      WHERE journal_entry_id = $1
      ORDER BY sort_order`,
    [journalEntryId],
  )
  return rows.map((row) => ({
    account_number: row.account_number,
    debit_amount: Number(row.debit_amount),
    credit_amount: Number(row.credit_amount),
    currency: row.currency,
    amount_in_currency: row.amount_in_currency === null ? null : Number(row.amount_in_currency),
  }))
}

/** The lines that say an amount in another currency than the ledger's: what the kontering draws beside the kronor. */
const originalAmounts = (lines: BookingLine[]) =>
  lines
    .filter((line) => !isLedgerCurrency(line.currency) || line.amount_in_currency != null)
    .map(({ account_number, currency, amount_in_currency }) => ({ account_number, currency, amount_in_currency }))

describe('supplier invoice kontering: the preview is what Bokför posts (pg-real)', () => {
  it('previews exactly the lines Bokför then posts, writes nothing itself, and shows the posted lines after', async () => {
    const s = await seed()
    const invoices: Array<{ body: CreateSupplierInvoiceInput; original: ReturnType<typeof originalAmounts> }> = [
      // A domestic invoice at 25 %: 1 000 on förbrukningsinventarier and 200 on kontorsmaterial.
      // Every line is kronor: none says an amount beside it.
      {
        body: {
          supplier_id: s.domestic,
          supplier_invoice_number: 'F-2001',
          invoice_date: '2026-04-02',
          due_date: '2026-05-02',
          items: [
            { description: 'Skärmar', amount: 1000, account_number: '5410', vat_rate: 0.25 },
            { description: 'Pärmar', amount: 200, account_number: '6110', vat_rate: 0.25 },
          ],
        } as CreateSupplierInvoiceInput,
        original: [],
      },
      // An EU supplier's EUR invoice under reverse charge: the self-assessed moms pair is part of the kontering.
      // The skuld is what is owed in EUR, 150 + 50; the cost and moms lines are kronor only.
      {
        body: {
          supplier_id: s.eu,
          supplier_invoice_number: 'EU-2026-31',
          invoice_date: '2026-04-10',
          due_date: '2026-05-10',
          currency: 'EUR',
          exchange_rate: 11.5,
          items: [
            { description: 'Hosting', amount: 150, account_number: '6540', vat_rate: 0, reverse_charge_rate: 0.25 },
            { description: 'Support', amount: 50, account_number: '6550', vat_rate: 0 },
          ],
        } as CreateSupplierInvoiceInput,
        original: [{ account_number: '2440', currency: 'EUR', amount_in_currency: 200 }],
      },
    ]

    for (const { body, original } of invoices) {
      const label = `${body.supplier_invoice_number}`
      const created = await asUser(() => createSupplierInvoice(s.ctx, body))
      expect(created.ok, JSON.stringify(created)).toBe(true)
      if (!created.ok || created.dryRun) throw new Error('unreachable')
      const id = created.invoice.id as string

      const booksBefore = await books(s.companyId)
      const invoiceBefore = await invoiceRow(id)
      expect(invoiceBefore.registration_journal_entry_id).toBeNull()

      const preview = await asUser(() => readSupplierInvoiceBookingLines(s.ctx, id))
      if (!preview.ok || preview.view.state !== 'preview') throw new Error(`${body.supplier_invoice_number}: ${JSON.stringify(preview)}`)
      expect(preview.view.balanced).toBe(true)
      expect(preview.view.entry_date).toBe(body.invoice_date)
      expect(preview.view.lines.length).toBeGreaterThan(0)
      // The amount in the invoice's currency is there before anything is booked.
      expect(originalAmounts(preview.view.lines), label).toEqual(original)
      // The preview wrote nothing: the books and the invoice are as they were.
      expect(await books(s.companyId)).toEqual(booksBefore)
      expect(await invoiceRow(id)).toEqual(invoiceBefore)

      const booked = await asUser(() => bookSupplierInvoice(s.ctx, id))
      expect(booked.ok, JSON.stringify(booked)).toBe(true)

      const after = await asUser(() => readSupplierInvoiceBookingLines(s.ctx, id))
      if (!after.ok || after.view.state !== 'booked') throw new Error(`${body.supplier_invoice_number}: ${JSON.stringify(after)}`)
      // What was shown before is what was posted: the same accounts and amounts, in the same order,
      // and on each line the currency and the amount in it that journal_entry_lines now holds.
      expect(preview.view.lines, label).toEqual(await storedLines(after.view.journal_entry.id))
      // The booked kontering reads those same lines: the two states draw the same figures.
      expect(after.view.lines, label).toEqual(preview.view.lines)
      expect(after.view.journal_entry).toMatchObject({ entry_date: body.invoice_date, reversed: false })
      expect((await invoiceRow(id)).registration_journal_entry_id).toBe(after.view.journal_entry.id)
    }

    // No preview drew a voucher number: the two bookings left no gap in their series.
    const { rows: series } = await getPool().query<{ voucher_series: string }>(
      `SELECT DISTINCT voucher_series FROM public.journal_entries WHERE company_id = $1`,
      [s.companyId],
    )
    expect(series.length).toBeGreaterThan(0)
    for (const { voucher_series } of series) {
      const gaps = await getPool().query(`SELECT * FROM public.detect_voucher_gaps($1, $2, $3)`, [s.companyId, s.fiscalPeriodId, voucher_series])
      expect(gaps.rows, `series ${voucher_series}`).toEqual([])
    }
  })
})
