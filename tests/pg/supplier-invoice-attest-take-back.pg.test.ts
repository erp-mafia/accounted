/**
 * pg-real coverage for 20261230190600_supplier_invoice_attest_take_back.sql:
 *
 *   1. withdraw_supplier_invoice_attest takes back the person's own yes, clears
 *      the marker payments read and leaves the verifikat alone; it refuses
 *      another's yes, one from before a rejection, and an invoice that is paid
 *      or whose payment is under way whatever carries it;
 *   2. a yes taken back counts for nothing in the ruling, and may be given again;
 *   3. a rejection is marked sent again by the service role only, and no other
 *      column of the trail can be changed;
 *   4. a line moved to another account is logged with who and when;
 *   5. the services over it: a yes keeps its accounts, the move is read back,
 *      and the attester is told once.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { runAttestAccountMails } from '@/lib/supplier-invoices/attest-account-mail'
import { approveSupplierInvoice, getSupplierInvoiceAttestState, rejectSupplierInvoice } from '@/lib/supplier-invoices/attest-service'
import { sendForAttestAgain, withdrawSupplierInvoiceAttest } from '@/lib/supplier-invoices/attest-take-back'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { insertAuthUser, insertCompanyMember, seedCompany } from './fixtures'
import { getClient, getPool, runAsServiceRole, withUserContext } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))
const mails = vi.hoisted(() => ({ sent: [] as Array<{ email: string; data: { invoices: unknown[] } }> }))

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
vi.mock('@/lib/email/send-attest-batch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/send-attest-batch')>()),
  sendAttestAccountMail: async (mail: (typeof mails.sent)[number]) => {
    mails.sent.push(mail)
    return { outcome: 'sent' }
  },
}))

afterEach(() => {
  mails.sent.length = 0
  expect(shim.rest?.unsupported.splice(0) ?? []).toEqual([])
})

interface World {
  companyId: string
  ownerId: string
  annaId: string
  boId: string
  cillaId: string
  supplierId: string
}

/** Faktureringsmetoden with the attest step on: Anna and Bo attest, Cilla registers. */
async function world(policy: { mode?: 'any' | 'all' } = {}): Promise<World> {
  const { userId: ownerId, companyId } = await seedCompany()
  const [annaId, boId, cillaId] = await Promise.all([insertAuthUser(), insertAuthUser(), insertAuthUser()])
  for (const userId of [annaId, boId, cillaId]) await insertCompanyMember({ companyId, userId, role: 'member' })
  await getPool().query(
    `INSERT INTO public.company_settings (company_id, user_id, accounting_method) VALUES ($1, $2, 'accrual')
     ON CONFLICT (company_id) DO UPDATE SET accounting_method = 'accrual'`,
    [companyId, ownerId],
  )
  await getPool().query(`INSERT INTO public.company_attest_policies (company_id, enabled, mode, attesters) VALUES ($1, true, $2, $3)`, [
    companyId,
    policy.mode ?? 'any',
    [annaId, boId],
  ])
  const supplierId = randomUUID()
  await getPool().query(`INSERT INTO public.suppliers (id, user_id, company_id, name) VALUES ($1, $2, $3, 'Exempel Bygg AB')`, [supplierId, ownerId, companyId])
  return { companyId, ownerId, annaId, boId, cillaId, supplierId }
}

async function invoiceIn(w: World, due = '2099-12-31'): Promise<{ id: string; itemId: string }> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, subtotal, vat_amount, total, remaining_amount, status)
     VALUES ($1, $2, $3, $4, floor(random() * 2000000000)::int, $5, '2026-12-01', $6, 1000, 250, 1250, 1250, 'registered')`,
    [id, w.cillaId, w.companyId, w.supplierId, `TB-${id.slice(0, 8)}`, due],
  )
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.supplier_invoice_items (supplier_invoice_id, sort_order, description, quantity, unit_price, line_total, account_number, vat_rate, vat_amount)
     VALUES ($1, 0, 'Varor', 1, 1000, 1000, '5410', 0.25, 250) RETURNING id`,
    [id],
  )
  return { id, itemId: rows[0]!.id }
}

/** Call a service-role door and keep what it did (runAsServiceRole rolls back). */
async function door<T>(sql: string, params: unknown[]): Promise<T> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true)`)
    await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true)`)
    await client.query('SET LOCAL ROLE service_role')
    const { rows } = await client.query<{ r: T }>(sql, params)
    await client.query('COMMIT')
    return rows[0]!.r
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

const attest = (w: World, invoiceId: string, userId: string) =>
  door<{ ok: boolean; approved?: boolean; code?: string }>(`SELECT public.attest_supplier_invoice($1, $2, $3, 'app') AS r`, [w.companyId, invoiceId, userId])

const withdraw = (w: World, invoiceId: string, userId: string) =>
  door<Record<string, unknown>>(`SELECT public.withdraw_supplier_invoice_attest($1, $2, $3) AS r`, [w.companyId, invoiceId, userId])

const read = (invoiceId: string) =>
  getPool()
    .query<{ status: string; approved_at: Date | null; approved_by: string | null }>(`SELECT status, approved_at, approved_by FROM public.supplier_invoices WHERE id = $1`, [invoiceId])
    .then(({ rows }) => rows[0]!)

const trail = (invoiceId: string) =>
  getPool()
    .query<{ user_id: string; decision: string; withdrawn: boolean }>(
      `SELECT user_id, decision, withdrawn_at IS NOT NULL AS withdrawn FROM public.supplier_invoice_attestations WHERE supplier_invoice_id = $1 ORDER BY decided_at, id`,
      [invoiceId],
    )
    .then(({ rows }) => rows)

describe('taking a yes back', () => {
  it('clears the marker, keeps the yes in the trail as withdrawn, and the same person may say yes again', async () => {
    const w = await world()
    const { id } = await invoiceIn(w)
    expect(await attest(w, id, w.annaId)).toMatchObject({ ok: true, approved: true })
    expect(await withdraw(w, id, w.annaId)).toMatchObject({ ok: true, status: 'registered' })
    expect(await read(id)).toEqual({ status: 'registered', approved_at: null, approved_by: null })
    expect(await trail(id)).toEqual([{ user_id: w.annaId, decision: 'withdrawn', withdrawn: true }])
    // It counts for nothing: Anna is asked again, and nothing is left to take back.
    expect(await withdraw(w, id, w.annaId)).toMatchObject({ ok: false, code: 'ATTEST_NOTHING_TO_WITHDRAW' })
    expect(await attest(w, id, w.annaId)).toMatchObject({ ok: true, approved: true })
    expect((await read(id)).approved_by).toBe(w.annaId)
  })

  it('is overdue again past its due date', async () => {
    const w = await world()
    const { id } = await invoiceIn(w, '2026-01-15')
    await attest(w, id, w.annaId)
    expect(await withdraw(w, id, w.annaId)).toMatchObject({ ok: true, status: 'overdue' })
    expect((await read(id)).status).toBe('overdue')
  })

  it('takes back one of two yeses without touching the other', async () => {
    const w = await world({ mode: 'all' })
    const { id } = await invoiceIn(w)
    expect(await attest(w, id, w.annaId)).toMatchObject({ ok: true, approved: false })
    expect(await attest(w, id, w.boId)).toMatchObject({ ok: true, approved: true })
    expect(await withdraw(w, id, w.annaId)).toMatchObject({ ok: true, status: 'registered' })
    expect((await read(id)).approved_at).toBeNull()
    expect(await trail(id)).toEqual([
      { user_id: w.annaId, decision: 'withdrawn', withdrawn: true },
      { user_id: w.boId, decision: 'approved', withdrawn: false },
    ])
    expect(await attest(w, id, w.annaId)).toMatchObject({ ok: true, approved: true })
  })

  it("refuses another person's yes, a yes from before a rejection, and a company one is not in", async () => {
    const w = await world({ mode: 'all' })
    const { id } = await invoiceIn(w)
    await attest(w, id, w.annaId)
    expect(await withdraw(w, id, w.boId)).toMatchObject({ code: 'ATTEST_NOTHING_TO_WITHDRAW' })
    expect(await withdraw(w, id, w.cillaId)).toMatchObject({ code: 'ATTEST_NOTHING_TO_WITHDRAW' })
    expect(await withdraw(w, id, (await seedCompany()).userId)).toMatchObject({ code: 'SI_NOT_FOUND' })
    expect(await withdraw(w, randomUUID(), w.annaId)).toMatchObject({ code: 'SI_NOT_FOUND' })
    await getPool().query(
      `INSERT INTO public.supplier_invoice_attestations (company_id, supplier_invoice_id, user_id, decision, source) VALUES ($1, $2, $3, 'rejected', 'app')`,
      [w.companyId, id, w.boId],
    )
    expect(await withdraw(w, id, w.annaId)).toMatchObject({ code: 'ATTEST_NOTHING_TO_WITHDRAW' })
  })

  it('is refused once the invoice is paid, in part too', async () => {
    const w = await world()
    for (const set of [`status = 'paid', paid_amount = 1250, remaining_amount = 0`, `status = 'partially_paid', paid_amount = 500, remaining_amount = 750`]) {
      const { id } = await invoiceIn(w)
      await attest(w, id, w.annaId)
      await getPool().query(`UPDATE public.supplier_invoices SET ${set} WHERE id = $1`, [id])
      expect(await withdraw(w, id, w.annaId)).toMatchObject({ ok: false, code: 'ATTEST_WITHDRAW_PAID' })
      expect((await read(id)).approved_at).not.toBeNull()
    }
  })

  it('is refused while a payment is under way: the bank tick or an open payment file', async () => {
    const w = await world()
    const ticked = await invoiceIn(w)
    await attest(w, ticked.id, w.annaId)
    await getPool().query(`UPDATE public.supplier_invoices SET bank_entered_at = now() WHERE id = $1`, [ticked.id])
    expect(await withdraw(w, ticked.id, w.annaId)).toMatchObject({ code: 'ATTEST_WITHDRAW_PAYMENT_UNDER_WAY' })

    const filed = await invoiceIn(w)
    await attest(w, filed.id, w.annaId)
    const batchId = randomUUID()
    await getPool().query(
      `INSERT INTO public.supplier_payment_batches (id, company_id, user_id, format, total_amount, item_count, msg_id, debtor_snapshot)
       VALUES ($1, $2, $3, 'pain001', 1250, 1, $4, '{"name":"Test AB"}')`,
      [batchId, w.companyId, w.ownerId, `B-${batchId.slice(0, 8)}`],
    )
    await getPool().query(
      `INSERT INTO public.supplier_payment_batch_items
         (batch_id, company_id, supplier_invoice_id, amount, payment_date, payee_type, payee_bankgiro, payee_name, reference_type, reference)
       VALUES ($1, $2, $3, 1250, '2026-12-31', 'bankgiro', '50501055', 'Exempel Bygg AB', 'invoice_number', 'F1')`,
      [batchId, w.companyId, filed.id],
    )
    expect(await withdraw(w, filed.id, w.annaId)).toMatchObject({ code: 'ATTEST_WITHDRAW_PAYMENT_UNDER_WAY' })
    // The file is cancelled: nothing carries the invoice any more.
    await getPool().query(`UPDATE public.supplier_payment_batches SET status = 'cancelled' WHERE id = $1`, [batchId])
    expect(await withdraw(w, filed.id, w.annaId)).toMatchObject({ ok: true })
  })

  it('is a door for the service role only', async () => {
    const w = await world()
    const { id } = await invoiceIn(w)
    await attest(w, id, w.annaId)
    await expect(
      withUserContext(w.annaId, (client) => client.query(`SELECT public.withdraw_supplier_invoice_attest($1, $2, $3)`, [w.companyId, id, w.annaId])),
    ).rejects.toThrow(/permission denied/)
  })
})

describe('the trail', () => {
  it('lets the service role mark a rejection sent again and keep the accounts, and change nothing else', async () => {
    const w = await world()
    const { id } = await invoiceIn(w)
    await getPool().query(
      `INSERT INTO public.supplier_invoice_attestations (company_id, supplier_invoice_id, user_id, decision, source) VALUES ($1, $2, $3, 'rejected', 'app')`,
      [w.companyId, id, w.annaId],
    )
    const asService = (set: string) =>
      runAsServiceRole((client) => client.query(`UPDATE public.supplier_invoice_attestations SET ${set} WHERE supplier_invoice_id = $1`, [id]))
    await expect(asService(`resubmitted_at = now(), resubmitted_by = '${w.cillaId}'`)).resolves.toBeDefined()
    await expect(asService(`resubmitted_by = NULL`)).rejects.toThrow(/resubmitted_check/)
    await expect(asService(`decision = 'approved'`)).rejects.toThrow(/permission denied/)
    await expect(asService(`comment = 'x'`)).rejects.toThrow(/permission denied/)
  })

  it('refuses a yes that says it was sent again, and a withdrawal without its time', async () => {
    const w = await world()
    const { id } = await invoiceIn(w)
    const insert = (decision: string, column: string, value: string) =>
      getPool().query(
        `INSERT INTO public.supplier_invoice_attestations (company_id, supplier_invoice_id, user_id, decision, source, ${column}) VALUES ($1, $2, $3, $4, 'app', ${value})`,
        [w.companyId, id, w.annaId, decision],
      )
    await expect(insert('withdrawn', 'withdrawn_at', 'NULL')).rejects.toThrow(/withdrawn_check/)
    await expect(insert('approved', 'withdrawn_at', 'now()')).rejects.toThrow(/withdrawn_check/)
    await expect(insert('approved', 'resubmitted_at, resubmitted_by', `now(), '${w.annaId}'`)).rejects.toThrow(/resubmitted_check/)
  })
})

describe('a line moved to another account', () => {
  it('is logged with who and when, and only when the account changes', async () => {
    const w = await world()
    const { id, itemId } = await invoiceIn(w)
    // Read as the member: the row names its company, so they see it.
    await withUserContext(w.cillaId, async (client) => {
      const logged = () =>
        client
          .query<{ actor_id: string | null; before: string; after: string; invoice: string }>(
            `SELECT actor_id, old_state->>'account_number' AS before, new_state->>'account_number' AS after, new_state->>'supplier_invoice_id' AS invoice
               FROM public.audit_log WHERE company_id = $1 AND record_id = $2 AND description = 'Moved supplier invoice line to another account'`,
            [w.companyId, itemId],
          )
          .then(({ rows }) => rows)
      await client.query(`UPDATE public.supplier_invoice_items SET account_number = '5410', description = 'Varor igen' WHERE id = $1`, [itemId])
      expect(await logged()).toEqual([])
      await client.query(`UPDATE public.supplier_invoice_items SET account_number = '5070' WHERE id = $1`, [itemId])
      expect(await logged()).toEqual([{ actor_id: w.cillaId, before: '5410', after: '5070', invoice: id }])
    })
  })
})

describe('the services', () => {
  const log = createLogger('pg-test')
  const service = () => createServiceClientNoCookies() as unknown as SupabaseClient
  const as = (w: World, userId: string) => ({ supabase: service(), companyId: w.companyId, userId, log })
  const stateFor = async (w: World, invoiceId: string, userId: string) => {
    const outcome = await getSupplierInvoiceAttestState(as(w, userId), invoiceId, { writer: service() })
    if (!outcome.ok || outcome.dryRun) throw new Error('no state')
    return outcome.data
  }

  it('a yes stands when the account changes: the invoice says so and the attester is told once', async () => {
    const w = await world()
    const { id, itemId } = await invoiceIn(w)
    expect(await approveSupplierInvoice(as(w, w.annaId), { invoiceId: id, source: 'app', writer: service() })).toMatchObject({ ok: true })
    const { rows } = await getPool().query<{ accounts: string[] }>(`SELECT accounts FROM public.supplier_invoice_attestations WHERE supplier_invoice_id = $1`, [id])
    expect(rows).toEqual([{ accounts: ['5410'] }])
    expect((await stateFor(w, id, w.annaId)).account_change).toBeNull()

    await getPool().query(`UPDATE public.supplier_invoice_items SET account_number = '5070' WHERE id = $1`, [itemId])
    const state = await stateFor(w, id, w.annaId)
    expect(state).toMatchObject({ satisfied: true, account_change: { from: ['5410'], to: ['5070'] }, viewer: { may_withdraw: true } })

    const mine = () => mails.sent.filter((mail) => JSON.stringify(mail.data.invoices).includes(`TB-${id.slice(0, 8)}`))
    await runAttestAccountMails(service(), log)
    expect(mine()).toMatchObject([{ data: { invoices: [{ from: ['5410'], to: ['5070'] }] } }])
    await runAttestAccountMails(service(), log)
    expect(mine()).toHaveLength(1)
  })

  it('a rejected invoice waits on whoever registered it until it is sent again', async () => {
    const w = await world()
    const { id } = await invoiceIn(w)
    expect(await rejectSupplierInvoice(as(w, w.annaId), { invoiceId: id, comment: 'Fel konto', source: 'app', writer: service() })).toMatchObject({ ok: true })
    expect(await stateFor(w, id, w.cillaId)).toMatchObject({ latest_rejection: { comment: 'Fel konto', stands: true, by_viewer: false }, viewer: { may_resubmit: true } })
    expect(await sendForAttestAgain(as(w, w.cillaId), { invoiceId: id, writer: service() })).toMatchObject({ ok: true })
    expect(await stateFor(w, id, w.annaId)).toMatchObject({ latest_rejection: { stands: false }, viewer: { may_approve: true, may_resubmit: false } })
    expect(await sendForAttestAgain(as(w, w.cillaId), { invoiceId: id, writer: service() })).toMatchObject({ ok: false, code: 'ATTEST_NOT_REJECTED' })
    const { rows } = await getPool().query<{ waiting: boolean }>(`SELECT asked_at IS NULL AS waiting FROM public.supplier_invoice_attest_mail_state WHERE supplier_invoice_id = $1`, [id])
    expect(rows).toEqual([{ waiting: true }])
  })

  it('takes a yes back through the service, and says why when it cannot', async () => {
    const w = await world()
    const { id } = await invoiceIn(w)
    await approveSupplierInvoice(as(w, w.annaId), { invoiceId: id, source: 'app', writer: service() })
    expect(await withdrawSupplierInvoiceAttest(as(w, w.boId), { invoiceId: id, writer: service() })).toMatchObject({ ok: false, code: 'ATTEST_NOTHING_TO_WITHDRAW' })
    expect(await withdrawSupplierInvoiceAttest(as(w, w.annaId), { invoiceId: id, writer: service() })).toMatchObject({ ok: true, data: { status: 'registered' } })
    expect(await stateFor(w, id, w.annaId)).toMatchObject({ satisfied: false, attestations: [{ decision: 'withdrawn' }], viewer: { may_approve: true, may_withdraw: false } })
  })
})
