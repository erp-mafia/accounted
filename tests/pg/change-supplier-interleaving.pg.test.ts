/**
 * Byt leverantör against the writes that land while it runs, on real
 * Postgres. Each case is a window the move used to leave open while it was
 * three requests (a guarded update of the invoice, a read again of the
 * payment facts, the rättelse of the verifikat text):
 *
 *   1. a payment file worked out for the old supplier, created after the move;
 *   2. an approval given while the invoice already stands on the new supplier;
 *   3. a second move of the same invoice, during the first;
 *   4. a payment recorded after the read again and before the rättelse, worked
 *      out for the old supplier;
 *   5. a lock date that commits after the period check and before the write,
 *      when the verifikat text needs no correction.
 *
 * And three more of the same class: a Bokför of the registration worked out
 * for the old supplier that claims the invoice after the move (6), a hand
 * correction of the verifikat text between the move's checks and its write
 * (7), and a second move in that same moment (8).
 *
 * The competing write is started from inside the move: the fetch the
 * services talk to PostgREST through runs it once, before or after the
 * request named (the move's write is the update of the invoice, or the
 * change_supplier_invoice_supplier call that makes the move one
 * transaction). A request the move does not make runs nothing, and the case
 * then lands its write after the move: what the window would have let
 * through must be refused either way.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts).
 */
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { eventBus } from '@/lib/events/bus'
import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { createSupplierInvoice } from '@/lib/supplier-invoices/create'
import { changeSupplierInvoiceSupplier } from '@/lib/supplier-invoices/change-supplier'
import { bookSupplierInvoice } from '@/lib/supplier-invoices/book-service'
import { correctJournalEntryMetadata } from '@/lib/core/bookkeeping/journal-entry-corrections'
import {
  bookSupplierSettlement,
  planSupplierSettlement,
  type SettleableSupplierInvoice,
} from '@/lib/invoices/settle-supplier-payment'
import { seedCompany } from './fixtures'
import { getClient, getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))

/** One request a step waits for, and when it runs: before the request is sent, or once it is answered. */
interface Step {
  at: 'before' | 'after'
  matches: (request: { method: string; path: string }) => boolean
  run: () => Promise<void>
}
const steps = vi.hoisted(() => ({ next: null as Step | null, fired: false }))

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  shim.rest ??= createPgRest({ role: 'service_role' })
  // The step runs once, on the first request it matches; its own requests
  // pass through untouched.
  const fetchWithSteps = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const step = steps.next
    const due = step !== null && !steps.fired && step.matches({ method, path: url.pathname })
    if (due) steps.fired = true
    if (due && step.at === 'before') await step.run()
    const response = await shim.rest!.fetch(input, init)
    if (due && step.at === 'after') await step.run()
    return response
  }
  return {
    ...actual,
    createServiceRoleClient: (_url: string, _key: string, options?: Parameters<typeof actual.createServiceRoleClient>[2]) =>
      actual.createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
        ...options,
        global: { ...options?.global, fetch: fetchWithSteps as typeof fetch },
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

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, child: () => log } as never

/** The move's write: the update of the invoice, or the database function that makes the move one transaction. */
const MOVE_WRITE = (request: { method: string; path: string }) =>
  (request.method === 'PATCH' && request.path === '/rest/v1/supplier_invoices') ||
  request.path === '/rest/v1/rpc/change_supplier_invoice_supplier'
/** The rättelse of the verifikat text, when the move asks for it as a request of its own. */
const RATTELSE = (request: { path: string }) => request.path === '/rest/v1/rpc/correct_entry_metadata'

/** Runs `step` once, on the first request it matches, until the case ends. */
function when(step: Step): void {
  steps.next = step
  steps.fired = false
}

interface Seed {
  userId: string
  companyId: string
  wrong: string
  right: string
  supabase: ReturnType<typeof createServiceClientNoCookies>
}

const WRONG_NAME = 'Fel Leverantör AB'
const RIGHT_NAME = 'Rätt Leverantör AB'

async function seed(): Promise<Seed> {
  const { userId, companyId } = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered, company_name, org_number)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true, 'Konsultbolaget AB', '556677-8899')`,
    [userId, companyId],
  )
  for (const [number, name, cls, type, normal] of [
    ['1930', 'Företagskonto', 1, 'asset', 'debit'],
    ['2440', 'Leverantörsskulder', 2, 'liability', 'credit'],
    ['2641', 'Ingående moms', 2, 'asset', 'debit'],
    ['6200', 'Tele och post', 6, 'expense', 'debit'],
  ] as const) {
    await getPool().query(
      `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [userId, companyId, number, name, cls, type, normal],
    )
  }
  return {
    userId,
    companyId,
    wrong: await supplier({ userId, companyId }, WRONG_NAME, '559900-1234'),
    right: await supplier({ userId, companyId }, RIGHT_NAME, '559900-5678'),
    supabase: createServiceClientNoCookies(),
  }
}

async function supplier(s: { userId: string; companyId: string }, name: string, org: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.suppliers (user_id, company_id, name, org_number, supplier_type, default_currency, bankgiro)
     VALUES ($1, $2, $3, $4, 'swedish_business', 'SEK', '5050-1055') RETURNING id::text AS id`,
    [s.userId, s.companyId, name, org],
  )
  return rows[0]!.id
}

const ctx = (s: Seed) => ({ supabase: s.supabase, companyId: s.companyId, userId: s.userId, log })

/** Registered and booked on the wrong supplier: 1 000 kr and 25 % moms, F-2041, dated 2026-03-02. */
async function registeredOnTheWrongSupplier(s: Seed): Promise<{ invoiceId: string; entryId: string }> {
  const body = CreateSupplierInvoiceSchema.parse({
    supplier_id: s.wrong,
    supplier_invoice_number: 'F-2041',
    invoice_date: '2026-03-02',
    due_date: '2099-04-01',
    items: [{ description: 'Abonnemang', amount: 1000, account_number: '6200', vat_rate: 0.25 }],
  })
  const created = await runWithActor({ type: 'user' }, () => createSupplierInvoice(ctx(s), body))
  expect(created.ok, JSON.stringify(created)).toBe(true)
  const invoiceId = created.ok && !created.dryRun ? (created.invoice.id as string) : ''
  const { rows } = await getPool().query<{ registration_journal_entry_id: string }>(
    `SELECT registration_journal_entry_id::text FROM public.supplier_invoices WHERE id = $1`,
    [invoiceId],
  )
  expect(rows[0]!.registration_journal_entry_id).toBeTruthy()
  return { invoiceId, entryId: rows[0]!.registration_journal_entry_id }
}

/** Registered on the wrong supplier without a verifikat: the company books supplier invoices in a step of its own. */
async function registeredUnbookedOnTheWrongSupplier(s: Seed): Promise<string> {
  await getPool().query(`UPDATE public.company_settings SET defer_invoice_booking = true WHERE company_id = $1`, [s.companyId])
  const body = CreateSupplierInvoiceSchema.parse({
    supplier_id: s.wrong,
    supplier_invoice_number: 'F-2041',
    invoice_date: '2026-03-02',
    due_date: '2099-04-01',
    items: [{ description: 'Abonnemang', amount: 1000, account_number: '6200', vat_rate: 0.25 }],
  })
  const created = await runWithActor({ type: 'user' }, () => createSupplierInvoice(ctx(s), body))
  expect(created.ok, JSON.stringify(created)).toBe(true)
  const invoiceId = created.ok && !created.dryRun ? (created.invoice.id as string) : ''
  expect((await invoiceRow(invoiceId)).registration_journal_entry_id).toBeNull()
  return invoiceId
}

function move(s: Seed, invoiceId: string, supplierId: string) {
  return runWithActor({ type: 'user' }, () => changeSupplierInvoiceSupplier(ctx(s), invoiceId, supplierId))
}

async function invoiceRow(invoiceId: string) {
  const { rows } = await getPool().query<{
    supplier_id: string
    status: string
    paid_amount: number
    approved_at: string | null
    payment_journal_entry_id: string | null
    registration_journal_entry_id: string | null
  }>(
    `SELECT supplier_id::text, status, paid_amount::float8 AS paid_amount, approved_at::text, payment_journal_entry_id::text,
            registration_journal_entry_id::text
       FROM public.supplier_invoices WHERE id = $1`,
    [invoiceId],
  )
  return rows[0]!
}

async function textOf(entryId: string): Promise<string> {
  const { rows } = await getPool().query<{ description: string }>(`SELECT description FROM public.journal_entries WHERE id = $1`, [entryId])
  return rows[0]!.description
}

async function arrivalNumberOf(invoiceId: string): Promise<number> {
  const { rows } = await getPool().query<{ arrival_number: number }>(`SELECT arrival_number FROM public.supplier_invoices WHERE id = $1`, [invoiceId])
  return rows[0]!.arrival_number
}

/** The registration verifikat's text as it names `name`. */
async function registrationText(invoiceId: string, name: string): Promise<string> {
  return `Leverantörsfaktura F-2041, ${name} (ankomstnr ${await arrivalNumberOf(invoiceId)})`
}

type BatchAnswer = { ok: true; batch: { id: string } } | { ok: false; code: string; details?: unknown }

/** A payment file line as createSupplierPaymentBatch works it out: the payee from `supplierId`'s card, and that supplier named. */
function createPaymentFile(s: Seed, invoiceId: string, supplierId: string, payeeName: string) {
  return s.supabase.rpc('create_supplier_payment_batch', {
    p_company_id: s.companyId,
    p_batch_id: randomUUID(),
    p_format: 'pain001',
    p_msg_id: `ACCOUNTED-5566778899-B${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`,
    p_debtor_snapshot: { name: 'Konsultbolaget AB', org_number: '556677-8899', iban: 'SE4550000000058398257466', bic: 'ESSESESS', bankgiro: null, city: null },
    p_items: [
      {
        supplier_invoice_id: invoiceId,
        supplier_id: supplierId,
        amount: 1250,
        payment_date: '2099-04-01',
        payee_type: 'bankgiro',
        payee_bankgiro: '50501055',
        payee_plusgiro: null,
        payee_clearing: null,
        payee_account: null,
        payee_name: payeeName,
        payee_city: null,
        reference_type: 'invoice_number',
        reference: 'F-2041',
      },
    ],
    p_confirm_already_batched: false,
    p_user_id: s.userId,
  }) as unknown as Promise<{ data: BatchAnswer | null; error: { message: string } | null }>
}

async function fileLinesOf(invoiceId: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.supplier_payment_batch_items WHERE supplier_invoice_id = $1`,
    [invoiceId],
  )
  return rows[0]!.n
}

beforeEach(() => {
  vi.stubEnv('POSTING_EVENTS', '')
  eventBus.clear()
  steps.next = null
  steps.fired = false
})

afterEach(() => {
  steps.next = null
  vi.unstubAllEnvs()
  eventBus.clear()
  expect(shim.rest?.unsupported.splice(0) ?? []).toEqual([])
})

describe('Byt leverantör against what lands while it runs', () => {
  it('1. a payment file worked out for the old supplier, created after the move, is refused: the file never pays a supplier the invoice no longer has', { timeout: 90_000 }, async () => {
    const s = await seed()
    const { invoiceId } = await registeredOnTheWrongSupplier(s)

    const moved = await move(s, invoiceId, s.right)
    expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, data: { changed: true } })

    // The payee was worked out for the old supplier, before the move.
    const { data, error } = await createPaymentFile(s, invoiceId, s.wrong, WRONG_NAME)
    expect(error).toBeNull()
    expect(data).toEqual({ ok: false, code: 'supplier_changed', details: [{ id: invoiceId, supplier_id: s.right }] })
    expect(await fileLinesOf(invoiceId)).toBe(0)
    expect((await invoiceRow(invoiceId)).supplier_id).toBe(s.right)
  })

  it('2. an approval given while the invoice already stands on the new supplier stays with that supplier: the move is not taken back under it', { timeout: 90_000 }, async () => {
    const s = await seed()
    const { invoiceId, entryId } = await registeredOnTheWrongSupplier(s)

    let approval: unknown = null
    when({
      at: 'after',
      matches: MOVE_WRITE,
      run: async () => {
        // A person opens the invoice, sees the new supplier and attests it.
        expect((await invoiceRow(invoiceId)).supplier_id).toBe(s.right)
        const { data, error } = await s.supabase.rpc('attest_supplier_invoice', {
          p_company_id: s.companyId,
          p_invoice_id: invoiceId,
          p_user_id: s.userId,
          p_source: 'api',
        })
        approval = error ?? data
      },
    })
    const moved = await move(s, invoiceId, s.right)

    expect(steps.fired).toBe(true)
    expect(approval).toMatchObject({ ok: true, approved: true })
    expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, data: { changed: true, supplier_id: s.right } })
    const after = await invoiceRow(invoiceId)
    expect(after.supplier_id).toBe(s.right)
    expect(after.approved_at).not.toBeNull()
    // The verifikat names the supplier the invoice and its approval stand on.
    expect(await textOf(entryId)).toBe(await registrationText(invoiceId, RIGHT_NAME))
  })

  it('3. a second move during the first: the verifikat text names the supplier the invoice ends on', { timeout: 90_000 }, async () => {
    const s = await seed()
    const { invoiceId, entryId } = await registeredOnTheWrongSupplier(s)
    const third = await supplier(s, 'Tredje Leverantör AB', '559900-9012')

    let second: unknown = null
    when({
      at: 'after',
      matches: MOVE_WRITE,
      run: async () => {
        second = await move(s, invoiceId, third)
      },
    })
    const first = await move(s, invoiceId, s.right)

    expect(steps.fired).toBe(true)
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true })
    expect(second, JSON.stringify(second)).toMatchObject({ ok: true, data: { supplier_id: third } })
    expect((await invoiceRow(invoiceId)).supplier_id).toBe(third)
    expect(await textOf(entryId)).toBe(await registrationText(invoiceId, 'Tredje Leverantör AB'))
  })

  it('4. a payment worked out for the old supplier, recorded while the verifikat text is being corrected, is refused and leaves nothing', { timeout: 90_000 }, async () => {
    const s = await seed()
    const { invoiceId, entryId } = await registeredOnTheWrongSupplier(s)

    // "Markera som betald", read and planned on the old supplier before the move.
    const { data: read } = await s.supabase
      .from('supplier_invoices')
      .select('*, supplier:suppliers(*), items:supplier_invoice_items(*)')
      .eq('id', invoiceId)
      .eq('company_id', s.companyId)
      .single()
    const planned = await planSupplierSettlement(ctx(s), read as unknown as SettleableSupplierInvoice, { paymentDate: '2026-03-20' })
    expect(planned.ok, JSON.stringify(planned)).toBe(true)
    if (!planned.ok) throw new Error('unreachable')

    let payment: unknown = null
    const pay = async () => {
      payment = await runWithActor({ type: 'user' }, () =>
        bookSupplierSettlement(ctx(s), planned.plan, { user_id: s.userId, actor_type: 'user' }),
      )
    }
    when({ at: 'before', matches: RATTELSE, run: pay })
    const moved = await move(s, invoiceId, s.right)
    expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, data: { supplier_id: s.right } })
    // A move that asks for no rättelse of its own has no moment between: the payment lands after it.
    if (!steps.fired) await pay()

    expect(payment, JSON.stringify(payment)).toMatchObject({
      ok: false,
      code: 'SI_SUPPLIER_CHANGED',
      details: { supplier_id: s.right, planned_supplier_id: s.wrong },
    })
    expect(await invoiceRow(invoiceId)).toMatchObject({
      supplier_id: s.right,
      status: 'registered',
      paid_amount: 0,
      payment_journal_entry_id: null,
    })
    const { rows: paymentRows } = await getPool().query(`SELECT 1 FROM public.supplier_invoice_payments WHERE supplier_invoice_id = $1`, [invoiceId])
    expect(paymentRows).toEqual([])
    const { rows: posted } = await getPool().query(
      `SELECT 1 FROM public.journal_entries WHERE company_id = $1 AND source_type = 'supplier_invoice_paid' AND source_id = $2 AND status = 'posted'`,
      [s.companyId, invoiceId],
    )
    expect(posted).toEqual([])
    expect(await textOf(entryId)).toBe(await registrationText(invoiceId, RIGHT_NAME))
  })

  it('5. a lock date that commits after the period check and before the write keeps the supplier, also when the text needs no correction', { timeout: 90_000 }, async () => {
    const s = await seed()
    const { invoiceId, entryId } = await registeredOnTheWrongSupplier(s)
    // The right card has the wrong card's name: the verifikat text already reads right.
    await getPool().query(`UPDATE public.suppliers SET name = $2 WHERE id = $1`, [s.right, WRONG_NAME])
    const before = await textOf(entryId)

    when({
      at: 'before',
      matches: MOVE_WRITE,
      run: async () => {
        await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2026-03-31' WHERE company_id = $1`, [s.companyId])
      },
    })
    const moved = await move(s, invoiceId, s.right)

    expect(steps.fired).toBe(true)
    expect(moved, JSON.stringify(moved)).toMatchObject({ ok: false, code: 'SI_CHANGE_SUPPLIER_PERIOD_LOCKED' })
    expect((await invoiceRow(invoiceId)).supplier_id).toBe(s.wrong)
    expect(await textOf(entryId)).toBe(before)
    const { rows: logged } = await getPool().query(`SELECT 1 FROM public.journal_entry_rattelse_log WHERE journal_entry_id = $1`, [entryId])
    expect(logged).toEqual([])
  })

  it('5b. a lock date being written while the move runs is waited for and read: the move refuses once it commits', { timeout: 90_000 }, async () => {
    const s = await seed()
    const { invoiceId, entryId } = await registeredOnTheWrongSupplier(s)
    const before = await textOf(entryId)

    const locker = await getClient()
    let released = false
    try {
      await locker.query('BEGIN')
      await locker.query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2026-03-31' WHERE company_id = $1`, [s.companyId])

      let settled = false
      const moving = move(s, invoiceId, s.right).finally(() => {
        settled = true
      })
      // The move holds the verifikat's period and the lock date until it
      // commits, so it cannot pass the lock date that is being written.
      await new Promise((resolve) => setTimeout(resolve, 1500))
      expect(settled).toBe(false)

      await locker.query('COMMIT')
      released = true
      const outcome = await moving
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: false, code: 'SI_CHANGE_SUPPLIER_PERIOD_LOCKED' })
    } finally {
      if (!released) await locker.query('ROLLBACK').catch(() => {})
      locker.release()
    }
    expect((await invoiceRow(invoiceId)).supplier_id).toBe(s.wrong)
    expect(await textOf(entryId)).toBe(before)
  })

  it('6. a Bokför worked out on the old supplier that claims the invoice after the move is cancelled: the invoice never stands with a verifikat naming another supplier', { timeout: 90_000 }, async () => {
    const s = await seed()
    const invoiceId = await registeredUnbookedOnTheWrongSupplier(s)

    let moved: unknown = null
    // Bokför has posted the registration verifikat, naming the old supplier,
    // and is about to claim the invoice with it.
    when({
      at: 'before',
      matches: (request) => request.method === 'PATCH' && request.path === '/rest/v1/supplier_invoices',
      run: async () => {
        moved = await move(s, invoiceId, s.right)
      },
    })
    const booked = await runWithActor({ type: 'user' }, () => bookSupplierInvoice(ctx(s), invoiceId))

    expect(steps.fired).toBe(true)
    expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, data: { supplier_id: s.right } })
    expect(booked, JSON.stringify(booked)).toMatchObject({
      ok: false,
      code: 'SI_SUPPLIER_CHANGED',
      details: { supplier_id: s.right, planned_supplier_id: s.wrong },
    })
    expect(await invoiceRow(invoiceId)).toMatchObject({ supplier_id: s.right, registration_journal_entry_id: null })
    const { rows: posted } = await getPool().query(
      `SELECT 1 FROM public.journal_entries WHERE company_id = $1 AND source_id = $2 AND status = 'posted'`,
      [s.companyId, invoiceId],
    )
    expect(posted).toEqual([])
  })

  it('7. a verifikat text corrected by hand between the checks and the write: the move refuses and the hand correction stands', { timeout: 90_000 }, async () => {
    const s = await seed()
    const { invoiceId, entryId } = await registeredOnTheWrongSupplier(s)
    const handText = `Leverantörsfaktura F-2041, ${WRONG_NAME}, bestridd enligt avtal (ankomstnr ${await arrivalNumberOf(invoiceId)})`

    when({
      at: 'before',
      matches: MOVE_WRITE,
      run: async () => {
        const corrected = await runWithActor({ type: 'user' }, () => correctJournalEntryMetadata(ctx(s), entryId, { description: handText }))
        expect(corrected.ok, JSON.stringify(corrected)).toBe(true)
      },
    })
    const moved = await move(s, invoiceId, s.right)

    expect(steps.fired).toBe(true)
    expect(moved, JSON.stringify(moved)).toMatchObject({ ok: false, code: 'SI_CHANGE_SUPPLIER_CONFLICT', details: { reason: 'verifikat_text' } })
    expect((await invoiceRow(invoiceId)).supplier_id).toBe(s.wrong)
    expect(await textOf(entryId)).toBe(handText)
  })

  it('8. a second move that lands between the checks and the write: the first refuses, and the invoice and its text stay with the second', { timeout: 90_000 }, async () => {
    const s = await seed()
    const { invoiceId, entryId } = await registeredOnTheWrongSupplier(s)
    const third = await supplier(s, 'Tredje Leverantör AB', '559900-9012')

    let second: unknown = null
    when({
      at: 'before',
      matches: MOVE_WRITE,
      run: async () => {
        second = await move(s, invoiceId, third)
      },
    })
    const first = await move(s, invoiceId, s.right)

    expect(steps.fired).toBe(true)
    expect(second, JSON.stringify(second)).toMatchObject({ ok: true, data: { supplier_id: third } })
    expect(first, JSON.stringify(first)).toMatchObject({ ok: false, code: 'SI_CHANGE_SUPPLIER_CONFLICT', details: { reason: 'race' } })
    expect((await invoiceRow(invoiceId)).supplier_id).toBe(third)
    expect(await textOf(entryId)).toBe(await registrationText(invoiceId, 'Tredje Leverantör AB'))
  })

  it('a payment file that lands between the checks and the move is found under the lock: nothing moves', { timeout: 90_000 }, async () => {
    const s = await seed()
    const { invoiceId, entryId } = await registeredOnTheWrongSupplier(s)
    const before = await textOf(entryId)

    let file: unknown = null
    when({
      at: 'before',
      matches: MOVE_WRITE,
      run: async () => {
        file = (await createPaymentFile(s, invoiceId, s.wrong, WRONG_NAME)).data
      },
    })
    const moved = await move(s, invoiceId, s.right)

    expect(file).toMatchObject({ ok: true })
    expect(moved, JSON.stringify(moved)).toMatchObject({
      ok: false,
      code: 'SI_CHANGE_SUPPLIER_PAYMENT_UNDER_WAY',
      details: { reason: 'payment_file' },
    })
    expect((await invoiceRow(invoiceId)).supplier_id).toBe(s.wrong)
    expect(await textOf(entryId)).toBe(before)
  })

  it('the move is the service role\'s alone, runs as its caller and with an empty search_path', async () => {
    const sig = 'public.change_supplier_invoice_supplier(uuid,uuid,uuid,uuid,uuid,jsonb,text,text,text,text)'
    const { rows } = await getPool().query<{
      anon_can: boolean
      authenticated_can: boolean
      service_role_can: boolean
      definer: boolean
      config: string[] | null
    }>(
      `SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon_can,
              has_function_privilege('authenticated', $1, 'EXECUTE') AS authenticated_can,
              has_function_privilege('service_role', $1, 'EXECUTE') AS service_role_can,
              p.prosecdef AS definer,
              p.proconfig AS config
         FROM pg_proc p
        WHERE p.oid = $1::regprocedure`,
      [sig],
    )
    expect(rows[0]).toEqual({
      anon_can: false,
      authenticated_can: false,
      service_role_can: true,
      definer: false,
      config: ['search_path=""'],
    })
  })

  it('refuses a person who does not keep the books in the company, before anything is read', async () => {
    const s = await seed()
    const { error } = await s.supabase.rpc('change_supplier_invoice_supplier', {
      p_company_id: s.companyId,
      p_supplier_invoice_id: randomUUID(),
      p_user_id: randomUUID(),
      p_from_supplier_id: s.wrong,
      p_to_supplier_id: s.right,
      p_expected: {},
    })
    expect(error).toMatchObject({ code: '42501' })
  })
})
