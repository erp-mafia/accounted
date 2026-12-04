/**
 * Begränsat avdrag under omvänd skattskyldighet, against real Postgres.
 *
 * Covers 20261204140000_supplier_invoice_items_reverse_charge_deduction_share:
 * the column holds a share from 0 up to (not including) 1 or NULL, and the
 * registration that reads it posts through the real engine: the self-assessed
 * output moms whole (2614, ruta 30), the input moms only the share (2645,
 * ruta 48), the rest on the row's cost account, the basis pair whole and the
 * payable the net, accepted by commit_journal_entry and its balance triggers.
 * The credit note books the same lines on the other side, so the two net to
 * zero on every account, and its rows keep the share. A share on an invoice
 * without reverse charge, and one on a row whose account reports ruta 20-24
 * itself, are refused before anything is written.
 *
 * What is not real: the HTTP hop to PostgREST, replaced by
 * tests/pg/postgrest-over-pg.ts as in posting-parity-supplier-invoices.pg.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { createSupplierInvoice, type CreateSupplierInvoiceInput } from '@/lib/supplier-invoices/create'
import { creditSupplierInvoice } from '@/lib/supplier-invoices/credit'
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
  vi.unstubAllEnvs()
  const unsupported = shim.rest?.unsupported.splice(0) ?? []
  expect(unsupported).toEqual([])
})

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never
const TIMEOUT = 120_000

interface Seed {
  userId: string
  companyId: string
  eu: string
  domestic: string
  ctx: OperationContext
}

/** An aktiebolag under faktureringsmetoden, VAT-registered, with an EU and a Swedish supplier. */
async function seed(): Promise<Seed> {
  const { userId, companyId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  const supplier = async (name: string, type: string) => {
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.suppliers (user_id, company_id, name, supplier_type, default_currency)
       VALUES ($1, $2, $3, $4, 'SEK') RETURNING id::text AS id`,
      [userId, companyId, name, type],
    )
    return rows[0]!.id
  }
  const eu = await supplier('Plattform GmbH', 'eu_business')
  const domestic = await supplier('Kontorsbolaget AB', 'swedish_business')
  const supabase = createServiceClientNoCookies()
  return { userId, companyId, eu, domestic, ctx: { supabase, companyId, userId, log } as OperationContext }
}

/** A service from an EU supplier: 10 000 kr used 40 % in the taxed business, 2 000 kr fully. */
function euInvoice(s: Seed, number: string, items?: CreateSupplierInvoiceInput['items']): CreateSupplierInvoiceInput {
  return {
    supplier_id: s.eu,
    supplier_invoice_number: number,
    invoice_date: '2026-03-10',
    due_date: '2026-04-09',
    reverse_charge: true,
    items: items ?? [
      { description: 'Plattformsavgift', amount: 10000, account_number: '6540', vat_rate: 0, reverse_charge_rate: 0.25, reverse_charge_deduction_share: 0.4 },
      { description: 'Support', amount: 2000, account_number: '6550', vat_rate: 0, reverse_charge_rate: 0.25 },
    ],
  } as CreateSupplierInvoiceInput
}

/** Debit minus credit per account on one verifikat, in kronor. */
async function netByAccount(entryId: string): Promise<Record<string, number>> {
  const { rows } = await getPool().query<{ account_number: string; net: string }>(
    `SELECT account_number, sum(debit_amount - credit_amount)::text AS net
       FROM public.journal_entry_lines
      WHERE journal_entry_id = $1
      GROUP BY account_number
      ORDER BY account_number`,
    [entryId],
  )
  return Object.fromEntries(rows.map((row) => [row.account_number, Number(row.net)]))
}

describe('begränsat avdrag under omvänd skattskyldighet (pg)', () => {
  it('keeps the share from 0 up to 1 and nothing else', { timeout: TIMEOUT }, async () => {
    const s = await seed()
    const created = await runWithActor({ type: 'user' }, () => createSupplierInvoice(s.ctx, euInvoice(s, 'RC-CHECK')))
    expect(created.ok, JSON.stringify(created)).toBe(true)
    if (!created.ok || created.dryRun) throw new Error('unreachable')
    const invoiceId = created.invoice.id as string
    const insert = (share: number | null) =>
      getPool().query(
        `INSERT INTO public.supplier_invoice_items
           (supplier_invoice_id, sort_order, description, quantity, unit, unit_price, line_total, account_number,
            vat_rate, vat_amount, reverse_charge_deduction_share)
         VALUES ($1, 9, 'Prov', 1, 'st', 100, 100, '6540', 0, 0, $2)`,
        [invoiceId, share],
      )
    await expect(insert(1)).rejects.toThrow(/supplier_invoice_items_reverse_charge_deduction_share_range/)
    await expect(insert(-0.1)).rejects.toThrow(/supplier_invoice_items_reverse_charge_deduction_share_range/)
    await expect(insert(1.5)).rejects.toThrow(/supplier_invoice_items_reverse_charge_deduction_share_range/)
    await expect(insert(0)).resolves.toBeDefined()
    await expect(insert(0.999)).resolves.toBeDefined()
    await expect(insert(null)).resolves.toBeDefined()
  })

  it('books the output moms whole, the share on 2645 and the rest as cost, and the credit nets it to zero', { timeout: TIMEOUT }, async () => {
    const s = await seed()
    const created = await runWithActor({ type: 'user' }, () => createSupplierInvoice(s.ctx, euInvoice(s, 'RC-2026-1')))
    expect(created.ok, JSON.stringify(created)).toBe(true)
    if (!created.ok || created.dryRun) throw new Error('unreachable')
    const invoiceId = created.invoice.id as string
    expect(created.invoice.total).toBe(12000)

    const { rows: items } = await getPool().query<{ account_number: string; reverse_charge_deduction_share: string | null }>(
      `SELECT account_number, reverse_charge_deduction_share::text AS reverse_charge_deduction_share
         FROM public.supplier_invoice_items WHERE supplier_invoice_id = $1 ORDER BY sort_order`,
      [invoiceId],
    )
    expect(items).toEqual([
      { account_number: '6540', reverse_charge_deduction_share: '0.4' },
      { account_number: '6550', reverse_charge_deduction_share: null },
    ])

    // 12 000 kr at 25 %: 3 000 kr self-assessed. The first row deducts 40 % of
    // its 2 500 (1 000), the second all of its 500: 1 500 on 2645, 1 500 on
    // 6540 beside its 10 000, and 2440 the net the supplier is owed.
    const registration = created.registrationJournalEntryId!
    expect(await netByAccount(registration)).toEqual({
      '2440': -12000,
      '2614': -3000,
      '2645': 1500,
      '4535': 12000,
      '4598': -12000,
      '6540': 11500,
      '6550': 2000,
    })
    const { rows: [entry] } = await getPool().query<{ status: string }>(
      'SELECT status FROM public.journal_entries WHERE id = $1',
      [registration],
    )
    expect(entry.status).toBe('posted')

    const credited = await runWithActor({ type: 'user' }, () =>
      creditSupplierInvoice(s.ctx, invoiceId, { credit_date: '2026-03-20', supplier_credit_note_number: 'KF-1' }),
    )
    expect(credited.ok, JSON.stringify(credited)).toBe(true)
    if (!credited.ok || 'dryRun' in credited) throw new Error('unreachable')
    const creditNote = { id: credited.data.credit_note.id as string, entryId: credited.data.journal_entry_id! }
    const { rows: creditItems } = await getPool().query<{ reverse_charge_deduction_share: string | null }>(
      `SELECT reverse_charge_deduction_share::text AS reverse_charge_deduction_share
         FROM public.supplier_invoice_items WHERE supplier_invoice_id = $1 ORDER BY sort_order`,
      [creditNote.id],
    )
    expect(creditItems.map((row) => row.reverse_charge_deduction_share)).toEqual(['0.4', null])
    const reversal = await netByAccount(creditNote.entryId)
    const original = await netByAccount(registration)
    for (const account of Object.keys(original)) {
      expect(Math.round((original[account] + (reversal[account] ?? 0)) * 100), account).toBe(0)
    }
  })

  it('refuses a share on an invoice without reverse charge, and on a row whose account reports ruta 20-24 itself', { timeout: TIMEOUT }, async () => {
    const s = await seed()
    const domestic = await createSupplierInvoice(s.ctx, {
      supplier_id: s.domestic,
      supplier_invoice_number: 'SE-1',
      invoice_date: '2026-03-10',
      due_date: '2026-04-09',
      items: [{ description: 'Pärmar', amount: 1000, account_number: '6110', vat_rate: 0.25, reverse_charge_deduction_share: 0.5 }],
    } as CreateSupplierInvoiceInput)
    expect(domestic).toMatchObject({
      ok: false,
      code: 'SI_CREATE_INVALID_INPUT',
      details: { reason: 'reverse_charge_deduction_share_without_reverse_charge' },
    })

    const onBasis = await createSupplierInvoice(s.ctx, euInvoice(s, 'RC-BOX', [
      { description: 'Tjänst', amount: 1000, account_number: '4535', vat_rate: 0, reverse_charge_deduction_share: 0.5 },
    ] as CreateSupplierInvoiceInput['items']))
    expect(onBasis).toMatchObject({
      ok: false,
      code: 'SI_CREATE_INVALID_INPUT',
      details: { reason: 'reverse_charge_deduction_share_row', why: 'box_account' },
    })

    const { rows } = await getPool().query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.supplier_invoices WHERE company_id = $1',
      [s.companyId],
    )
    expect(rows[0].n).toBe('0')
  })
})
