/**
 * Supplier invoices reported under the company's VAT registration in another
 * country, against real Postgres.
 *
 * Covers 20261224014507_supplier_invoices_vat_registration and its validation
 * 20261224014523: a registration, its kind of purchase and vat_treatment
 * 'foreign_registration' go together and never with Swedish reverse charge or
 * a self-billing invoice; the registration is the company's own and stays
 * while a purchase names it; a row's VAT accounts are ones a registration can
 * have, and a rate that is not Swedish needs one beside it. Then the paths
 * that write them post through the real engine: VAT the supplier charged
 * (local_vat) and VAT the company owes itself (eu_acquisition), a credit note
 * of each that nets every account to zero, a payment of each through the v1
 * route, and a momsdeklaration that is the same with and without them.
 *
 * Worked out by hand at 11.4523 SEK/EUR: 1 000.00 EUR = 11 452.30 and
 * 210.00 EUR = 2 404.98 (2 404.983).
 *
 * What is not real: the HTTP hop to PostgREST, replaced by
 * tests/pg/postgrest-over-pg.ts. The v1 route runs on a real API key.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { POST as v1MarkPaid } from '@/app/api/v1/companies/[companyId]/supplier-invoices/[id]/mark-paid/route'
import { createServiceClientNoCookies, generateApiKey } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { calculateVatDeclaration } from '@/lib/reports/vat-declaration'
import { createSupplierInvoice, type CreateSupplierInvoiceInput } from '@/lib/supplier-invoices/create'
import { creditSupplierInvoice } from '@/lib/supplier-invoices/credit'
import { createVatRegistration } from '@/lib/vat/vat-registrations'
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
const TIMEOUT = 120_000

interface Seed {
  userId: string
  companyId: string
  dutch: string
  swedish: string
  /** The company's registration in the Netherlands, 21 and 9 %. */
  registrationId: string
  /** Its accounts, by what they are for. */
  account: Record<'input_vat' | 'output_vat_self', string>
  ctx: OperationContext
}

/**
 * An aktiebolag under faktureringsmetoden, VAT-registered in Sweden and the Netherlands, with a Dutch and a Swedish
 * supplier. `defer`: it registers its invoices first and books them in a step of their own.
 */
async function seed({ defer = false } = {}): Promise<Seed> {
  const { userId, companyId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered, defer_invoice_booking)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true, $3)`,
    [userId, companyId, defer],
  )
  const supplier = async (name: string, type: string, country: string, currency: string) => {
    const { rows } = await getPool().query<{ id: string }>(
      `INSERT INTO public.suppliers (user_id, company_id, name, supplier_type, country, default_currency)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text AS id`,
      [userId, companyId, name, type, country, currency],
    )
    return rows[0]!.id
  }
  const dutch = await supplier('Exempel Groothandel BV', 'eu_business', 'NL', 'EUR')
  const swedish = await supplier('Kontorsbolaget AB', 'swedish_business', 'SE', 'SEK')
  const ctx = { supabase: createServiceClientNoCookies(), companyId, userId, log } as OperationContext
  const created = await createVatRegistration(ctx, { country: 'NL', vat_number: 'NL123456789B01', rates: [21, 9] })
  if (!created.ok || 'dryRun' in created) throw new Error(JSON.stringify(created))
  const { registration } = created.data
  const account = (purpose: string) => registration.accounts.find((each) => each.purpose === purpose)!.account_number
  return {
    userId, companyId, dutch, swedish, registrationId: registration.vat_registration_id,
    account: { input_vat: account('input_vat'), output_vat_self: account('output_vat_self') }, ctx,
  }
}

const dutchInvoice = (s: Seed, number: string, overrides: Partial<CreateSupplierInvoiceInput> = {}) =>
  ({
    supplier_id: s.dutch,
    supplier_invoice_number: number,
    invoice_date: '2026-03-10',
    due_date: '2026-04-09',
    currency: 'EUR',
    exchange_rate: 11.4523,
    vat_registration_id: s.registrationId,
    items: [{ description: 'Varor till lagret', amount: 1000, account_number: '4010' }],
    ...overrides,
  }) as CreateSupplierInvoiceInput

async function register(s: Seed, input: CreateSupplierInvoiceInput) {
  const created = await runWithActor({ type: 'user' }, () => createSupplierInvoice(s.ctx, input))
  if (!created.ok || created.dryRun) throw new Error(JSON.stringify(created))
  return { id: created.invoice.id as string, entryId: created.registrationJournalEntryId! }
}

/** Debit minus credit per account on one verifikat, in kronor. */
async function netByAccount(entryId: string): Promise<Record<string, number>> {
  const { rows } = await getPool().query<{ account_number: string; net: string }>(
    `SELECT account_number, sum(debit_amount - credit_amount)::text AS net
       FROM public.journal_entry_lines
      WHERE journal_entry_id = $1
      GROUP BY account_number`,
    [entryId],
  )
  return Object.fromEntries(rows.map((row) => [row.account_number, Number(row.net)]))
}

const opposite = (lines: Record<string, number>) =>
  Object.fromEntries(Object.entries(lines).map(([account, net]) => [account, -net]))

describe('the columns of a purchase under a registration abroad', () => {
  let s: Seed
  let other: Seed
  beforeAll(async () => {
    s = await seed()
    other = await seed()
  }, TIMEOUT)

  const header = (columns: Record<string, unknown>) => {
    const row: Record<string, unknown> = {
      id: randomUUID(), user_id: s.userId, company_id: s.companyId, supplier_id: s.dutch,
      arrival_number: Math.floor(Math.random() * 2_000_000_000), supplier_invoice_number: `PG-${randomUUID()}`,
      invoice_date: '2026-03-10', due_date: '2026-04-09', subtotal: 1000, vat_amount: 0, total: 1000, remaining_amount: 1000,
      vat_treatment: 'foreign_registration', reverse_charge: false, vat_registration_id: s.registrationId,
      registration_purchase: 'eu_acquisition', ...columns,
    }
    const names = Object.keys(row)
    return getPool()
      .query(
        `INSERT INTO public.supplier_invoices (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(row),
      )
      .then(() => row.id as string)
  }

  it.each([
    ['a registration without the kind of purchase', { registration_purchase: null }, /supplier_invoices_vat_registration_check/],
    ['a kind of purchase that is not one', { registration_purchase: 'services' }, /supplier_invoices_registration_purchase_check/],
    ['a Swedish VAT treatment beside it', { vat_treatment: 'standard_25' }, /supplier_invoices_vat_registration_check/],
    ['Swedish reverse charge beside it', { reverse_charge: true }, /supplier_invoices_vat_registration_check/],
    ['the treatment without a registration', { vat_registration_id: null, registration_purchase: null }, /supplier_invoices_vat_registration_check/],
    ['a kind of purchase without a registration', { vat_registration_id: null, vat_treatment: 'standard_25' }, /supplier_invoices_vat_registration_check/],
  ])('refuses %s', async (_name, columns, message) => {
    await expect(header(columns)).rejects.toThrow(message)
  })

  it('refuses another company\'s registration, and keeps one a purchase names', async () => {
    await expect(header({ vat_registration_id: other.registrationId })).rejects.toThrow(/supplier_invoices_vat_registration_fkey/)
    await header({})
    await expect(
      getPool().query('DELETE FROM public.vat_registrations WHERE id = $1', [s.registrationId]),
    ).rejects.toThrow(/supplier_invoices_vat_registration_fkey/)
  })

  it('takes the accounts a registration can have, and another country\'s rate only beside one', async () => {
    const invoiceId = await header({})
    const row = (columns: { vat_account?: string; self_assessed_vat_account?: string; reverse_charge_rate?: number }) =>
      getPool().query(
        `INSERT INTO public.supplier_invoice_items
           (supplier_invoice_id, sort_order, description, quantity, unit, unit_price, line_total, account_number,
            vat_rate, vat_amount, vat_account, self_assessed_vat_account, reverse_charge_rate)
         VALUES ($1, 1, 'Varor', 1, 'st', 100, 100, '4010', 0, 0, $2, $3, $4)`,
        [invoiceId, columns.vat_account ?? null, columns.self_assessed_vat_account ?? null, columns.reverse_charge_rate ?? null],
      )
    for (const account of ['2641', '2650', '2670', '2645', '1510']) {
      await expect(row({ vat_account: account }), account).rejects.toThrow(/supplier_invoice_items_vat_accounts_check/)
      await expect(row({ self_assessed_vat_account: account }), account).rejects.toThrow(/supplier_invoice_items_vat_accounts_check/)
    }
    await expect(row({ reverse_charge_rate: 0.21 })).rejects.toThrow(/supplier_invoice_items_reverse_charge_rate_check/)
    await expect(row({ reverse_charge_rate: 0.21, vat_account: '2682' })).rejects.toThrow(/supplier_invoice_items_reverse_charge_rate_check/)
    await expect(row({ reverse_charge_rate: 1, self_assessed_vat_account: '2681' })).rejects.toThrow(/supplier_invoice_items_reverse_charge_rate_check/)
    await expect(row({ reverse_charge_rate: 0.21, vat_account: '2682', self_assessed_vat_account: '2681' })).resolves.toBeDefined()
    // A Swedish row keeps its three rates.
    await expect(row({ reverse_charge_rate: 0.25 })).resolves.toBeDefined()
  })
})

describe('a purchase under a registration abroad, through the engine', () => {
  it('books and credits both kinds of VAT, and leaves the momsdeklaration as it was', { timeout: TIMEOUT }, async () => {
    const s = await seed()
    const { input_vat: input, output_vat_self: owed } = s.account
    const declaration = async () =>
      (await calculateVatDeclaration(s.ctx.supabase, s.companyId, 'monthly', 2026, 3)).rutor

    // An ordinary Swedish purchase: 800.00 + 200.00 moms, in ruta 48.
    const swedish = await register(s, {
      supplier_id: s.swedish, supplier_invoice_number: 'SE-1', invoice_date: '2026-03-10', due_date: '2026-04-09',
      items: [{ description: 'Pärmar', amount: 800, account_number: '6110', vat_rate: 0.25 }],
    } as CreateSupplierInvoiceInput)
    expect(await netByAccount(swedish.entryId)).toEqual({ '6110': 800, '2641': 200, '2440': -1000 })
    const before = await declaration()
    expect(before.ruta48).toBe(200)

    const charged = await register(s, dutchInvoice(s, 'NL-1'))
    const chargedLines = { '4010': 11452.3, [input]: 2404.98, '2440': -13857.28 }
    expect(await netByAccount(charged.entryId)).toEqual(chargedLines)

    const acquired = await register(s, dutchInvoice(s, 'NL-2', { registration_purchase: 'eu_acquisition' }))
    const acquiredLines = { '4010': 11452.3, [owed]: -2404.98, [input]: 2404.98, '2440': -11452.3 }
    expect(await netByAccount(acquired.entryId)).toEqual(acquiredLines)
    expect(await declaration()).toEqual(before)

    const { rows: stored } = await getPool().query(
      `SELECT i.registration_purchase, i.vat_treatment, i.reverse_charge, i.total::float8 AS total,
              r.vat_rate::float8 AS vat_rate, r.reverse_charge_rate::float8 AS reverse_charge_rate,
              r.vat_account, r.self_assessed_vat_account
         FROM public.supplier_invoices i JOIN public.supplier_invoice_items r ON r.supplier_invoice_id = i.id
        WHERE i.id = ANY($1) ORDER BY i.supplier_invoice_number`,
      [[charged.id, acquired.id]],
    )
    expect(stored).toEqual([
      {
        registration_purchase: 'local_vat', vat_treatment: 'foreign_registration', reverse_charge: false, total: 1210,
        vat_rate: 0.21, reverse_charge_rate: null, vat_account: input, self_assessed_vat_account: null,
      },
      {
        registration_purchase: 'eu_acquisition', vat_treatment: 'foreign_registration', reverse_charge: false, total: 1000,
        vat_rate: 0, reverse_charge_rate: 0.21, vat_account: input, self_assessed_vat_account: owed,
      },
    ])

    for (const [invoice, lines, number] of [
      [charged, chargedLines, 'KF-1'],
      [acquired, acquiredLines, 'KF-2'],
    ] as const) {
      const credited = await runWithActor({ type: 'user' }, () =>
        creditSupplierInvoice(s.ctx, invoice.id, { credit_date: '2026-03-20', supplier_credit_note_number: number }),
      )
      if (!credited.ok || 'dryRun' in credited) throw new Error(JSON.stringify(credited))
      expect(await netByAccount(credited.data.journal_entry_id!)).toEqual(opposite(lines))
    }
    expect(await declaration()).toEqual(before)
  })

  /** Pays all that is owed through the v1 route, with this many kronor from the bank. */
  async function pay(s: Seed, invoiceId: string, paidSek: number) {
    const key = generateApiKey('live')
    await getPool().query(
      `INSERT INTO public.api_keys (user_id, company_id, key_hash, key_prefix, name, scopes) VALUES ($1, $2, $3, $4, 'Betalningar', $5)`,
      [s.userId, s.companyId, key.hash, key.prefix, ['suppliers:read', 'suppliers:write']],
    )
    const response = await v1MarkPaid(
      new Request(`http://localhost/api/v1/companies/${s.companyId}/supplier-invoices/${invoiceId}/mark-paid`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key.key}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ payment_date: '2026-04-09', amount_sek: paidSek }),
      }),
      { params: Promise.resolve({ companyId: s.companyId, id: invoiceId }) },
    )
    expect(response.status, await response.clone().text()).toBe(200)
    const { rows } = await getPool().query<{ status: string; remaining: number; registration: string; payment: string }>(
      `SELECT status, remaining_amount::float8 AS remaining, registration_journal_entry_id::text AS registration, payment_journal_entry_id::text AS payment
         FROM public.supplier_invoices WHERE id = $1`,
      [invoiceId],
    )
    const { status, remaining, registration, payment } = rows[0]!
    return { status, remaining, registration: await netByAccount(registration), payment: await netByAccount(payment) }
  }

  it('is paid as any invoice is: the debt at its booked SEK, the rate difference, and no VAT account', { timeout: TIMEOUT }, async () => {
    const s = await seed()
    const { input_vat: input, output_vat_self: owed } = s.account
    const charged = await register(s, dutchInvoice(s, 'NL-1'))
    // 13 857.28 owed, 13 900.00 paid: 42.72 lost.
    expect(await pay(s, charged.id, 13900)).toEqual({
      status: 'paid', remaining: 0,
      registration: { '4010': 11452.3, [input]: 2404.98, '2440': -13857.28 },
      payment: { '2440': 13857.28, '7960': 42.72, '1930': -13900 },
    })
    const acquired = await register(s, dutchInvoice(s, 'NL-2', { registration_purchase: 'eu_acquisition' }))
    // 11 452.30 owed, 11 400.00 paid: 52.30 gained.
    expect(await pay(s, acquired.id, 11400)).toEqual({
      status: 'paid', remaining: 0,
      registration: { '4010': 11452.3, [owed]: -2404.98, [input]: 2404.98, '2440': -11452.3 },
      payment: { '2440': 11452.3, '3960': -52.3, '1930': -11400 },
    })
  })

  it('books an invoice that waits for its verifikat under the registration before the payment', { timeout: TIMEOUT }, async () => {
    const s = await seed({ defer: true })
    const { input_vat: input, output_vat_self: owed } = s.account
    const waiting = await register(s, dutchInvoice(s, 'NL-1', { registration_purchase: 'eu_acquisition' }))
    expect(waiting.entryId ?? null).toBeNull()
    expect(await pay(s, waiting.id, 11452.3)).toEqual({
      status: 'paid', remaining: 0,
      registration: { '4010': 11452.3, [owed]: -2404.98, [input]: 2404.98, '2440': -11452.3 },
      payment: { '2440': 11452.3, '1930': -11452.3 },
    })
  })
})
