import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool, runAsServiceRole, withUserContext } from './setup'
import { insertCashAccount, seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for 20261216100000_auto_debit_and_payment_exclusive.sql:
// "dras automatiskt" (supplier_invoices.auto_debit) and a payment never both
// carry one invoice, whichever lands first.
//
//   * create_payment_orders and create_supplier_payment_batch refuse an
//     invoice marked auto_debit (ineligible, reason auto_debit);
//   * guard_supplier_invoice_auto_debit refuses turning the mark on while an
//     open bank payment or an open payment file carries the invoice, as the
//     service role and under a member's session; a cancelled payment carries
//     nothing, and taking the mark off is never refused;
//   * both orders of events in the same instant, on two connections: the
//     mark holds the invoice row first and the payment waits on it, or the
//     payment holds it first and the mark waits. The one that waited is
//     refused once the other commits.

const DEBTOR_ORDER = {
  iban: 'SE4550000000058398257466',
  bic: 'ESSESESS',
  name: 'Företagskonto',
  currency: 'SEK',
  bank_name: 'SEB',
}

const DEBTOR_FILE = {
  name: 'Test AB',
  org_number: '556677-8899',
  iban: 'SE4550000000058398257466',
  bic: 'ESSESESS',
  bankgiro: null,
  city: null,
}

/** The plain pool, as a client: the calls outside a transaction of their own. */
const pool = () => getPool() as unknown as PoolClient

const MARK_REFUSED = { code: '23514', message: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY' }

type RpcResult = { ok: boolean; code?: string; details?: unknown; orders?: Array<{ id: string }>; batch?: { id: string } }

interface Seed {
  userId: string
  companyId: string
  supplierId: string
  invoiceId: string
  cashAccountId: string
}

async function seed(invoice: { status?: string; remaining?: number; autoDebit?: boolean } = {}): Promise<Seed> {
  const { userId, companyId } = await seedCompany()
  const supplierId = randomUUID()
  await getPool().query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, bankgiro)
     VALUES ($1, $2, $3, 'Derome Bygg AB', '5050-1055')`,
    [supplierId, userId, companyId],
  )
  const invoiceId = randomUUID()
  await getPool().query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number,
        supplier_invoice_number, invoice_date, due_date,
        subtotal, vat_amount, total, remaining_amount, status, auto_debit)
     VALUES ($1, $2, $3, $4, floor(random() * 2000000000)::int,
             $5, '2026-12-01', '2099-12-31',
             590, 147.5, 737.5, $6, $7, $8)`,
    [
      invoiceId,
      userId,
      companyId,
      supplierId,
      `AD-${invoiceId.slice(0, 8)}`,
      invoice.remaining ?? 737.5,
      invoice.status ?? 'approved',
      invoice.autoDebit ?? false,
    ],
  )
  const cashAccountId = await insertCashAccount({
    companyId,
    ledgerAccount: '1930',
    iban: DEBTOR_ORDER.iban,
    source: 'enable_banking',
  })
  return { userId, companyId, supplierId, invoiceId, cashAccountId }
}

function createOrder(runner: PoolClient, s: Seed): Promise<RpcResult> {
  const order = {
    supplier_invoice_id: s.invoiceId,
    amount: 737.5,
    currency: 'SEK',
    requested_execution_date: '2026-10-20',
    cash_account_id: s.cashAccountId,
    debtor_snapshot: DEBTOR_ORDER,
    payee_type: 'bankgiro',
    payee_bankgiro: '50501055',
    payee_name: 'Derome Bygg AB',
    payee_source: 'supplier',
    reference_type: 'ocr',
    reference: '4400112233',
    idempotency_key: randomUUID(),
  }
  return runner
    .query<{ result: RpcResult }>(`SELECT public.create_payment_orders($1, $2::jsonb, $3) AS result`, [
      s.companyId,
      JSON.stringify([order]),
      s.userId,
    ])
    .then(({ rows }) => rows[0]!.result)
}

function createFile(runner: PoolClient, s: Seed): Promise<RpcResult> {
  const batchId = randomUUID()
  const items = [
    {
      supplier_invoice_id: s.invoiceId,
      supplier_id: s.supplierId,
      amount: 737.5,
      payment_date: '2099-12-30',
      payee_type: 'bankgiro',
      payee_bankgiro: '50501055',
      payee_plusgiro: null,
      payee_clearing: null,
      payee_account: null,
      payee_name: 'Derome Bygg AB',
      payee_city: null,
      reference_type: 'invoice_number',
      reference: 'AD3014794407',
    },
  ]
  return runner
    .query<{ result: RpcResult }>(
      `SELECT public.create_supplier_payment_batch($1, $2, 'pain001', $3, $4::jsonb, $5::jsonb, false, $6) AS result`,
      [
        s.companyId,
        batchId,
        `ACCOUNTED-5566778899-B${batchId.replace(/-/g, '').slice(0, 8).toUpperCase()}`,
        JSON.stringify(DEBTOR_FILE),
        JSON.stringify(items),
        s.userId,
      ],
    )
    .then(({ rows }) => rows[0]!.result)
}

const PAYMENTS = [
  { name: 'a bank payment (create_payment_orders)', create: createOrder },
  { name: 'a payment file (create_supplier_payment_batch)', create: createFile },
] as const

function mark(runner: PoolClient, invoiceId: string, on = true) {
  return runner.query(`UPDATE public.supplier_invoices SET auto_debit = $2 WHERE id = $1`, [invoiceId, on])
}

async function markOf(invoiceId: string): Promise<boolean> {
  const { rows } = await getPool().query<{ auto_debit: boolean }>(`SELECT auto_debit FROM public.supplier_invoices WHERE id = $1`, [invoiceId])
  return rows[0]!.auto_debit
}

/** Open payments of the invoice: bank payments not cancelled, and items of a file still 'created'. */
async function paymentsOf(invoiceId: string): Promise<number> {
  const { rows } = await getPool().query<{ n: number }>(
    `SELECT (SELECT count(*) FROM public.payment_orders WHERE supplier_invoice_id = $1 AND status <> 'cancelled')::int
          + (SELECT count(*) FROM public.supplier_payment_batch_items i
               JOIN public.supplier_payment_batches b ON b.id = i.batch_id
              WHERE i.supplier_invoice_id = $1 AND b.status = 'created')::int AS n`,
    [invoiceId],
  )
  return rows[0]!.n
}

/** Poll until the backend is parked on a heavyweight lock: a deterministic "it waits", where a sleep would be a guess. */
async function waitUntilBlockedOnLock(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const { rows } = await getPool().query<{ wait_event_type: string | null }>(
      `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
      [pid],
    )
    if (rows[0]?.wait_event_type === 'Lock') return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`backend ${pid} never waited on a lock`)
}

async function backendPid(client: PoolClient): Promise<number> {
  const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
  return rows[0]!.pid
}

describe('a payment refuses an invoice marked auto_debit', () => {
  for (const payment of PAYMENTS) {
    it(`${payment.name}: ineligible, reason auto_debit, nothing created`, async () => {
      const s = await seed()
      await mark(pool(), s.invoiceId)

      const result = await payment.create(pool(), s)

      expect(result).toEqual({ ok: false, code: 'ineligible', details: [{ id: s.invoiceId, reason: 'auto_debit' }] })
      expect(await paymentsOf(s.invoiceId)).toBe(0)
    })
  }

  it('an invoice without the mark is still paid, and a paid one keeps its own reason', async () => {
    const s = await seed()
    expect((await createOrder(pool(), s)).ok).toBe(true)

    const paid = await seed({ status: 'paid', remaining: 0, autoDebit: true })
    expect(await createFile(pool(), paid)).toMatchObject({
      ok: false,
      code: 'ineligible',
      details: [{ id: paid.invoiceId, reason: 'not_payable' }],
    })
  })
})

describe('the mark refuses an invoice a payment carries', () => {
  for (const payment of PAYMENTS) {
    it(`${payment.name}: refused as the service role and under a member's session, the payment named`, async () => {
      const s = await seed()
      const created = await payment.create(pool(), s)
      expect(created.ok).toBe(true)

      const refusal = await runAsServiceRole((service) => mark(service, s.invoiceId)).catch((error: unknown) => error)
      expect(refusal).toMatchObject(MARK_REFUSED)
      const detail = JSON.parse((refusal as { detail: string }).detail) as Record<string, unknown>
      expect(detail).toEqual(
        payment.create === createOrder
          ? { reason: 'bank_payment', payment_order_id: created.orders![0]!.id, supplier_invoice_id: s.invoiceId }
          : { reason: 'payment_file', batch_id: created.batch!.id, supplier_invoice_id: s.invoiceId },
      )

      await setActiveCompany(s.userId, s.companyId)
      await expect(withUserContext(s.userId, (client) => mark(client, s.invoiceId))).rejects.toMatchObject(MARK_REFUSED)
      expect(await markOf(s.invoiceId)).toBe(false)
    })
  }

  it('a cancelled payment carries nothing; taking the mark off and writing the value it has are never refused', async () => {
    const order = await seed()
    const created = await createOrder(pool(), order)
    await getPool().query(`UPDATE public.payment_orders SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [
      created.orders![0]!.id,
    ])
    expect((await mark(pool(), order.invoiceId)).rowCount).toBe(1)
    expect(await markOf(order.invoiceId)).toBe(true)

    const file = await seed()
    const batch = await createFile(pool(), file)
    await getPool().query(`UPDATE public.supplier_payment_batches SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [batch.batch!.id])
    expect((await mark(pool(), file.invoiceId)).rowCount).toBe(1)

    // A mark already set while a payment file carries the invoice: a row
    // from before this rule, its file item written straight into the table.
    // Writing the mark again, another field, or taking it off goes through.
    const old = await seed({ autoDebit: true })
    const oldBatch = randomUUID()
    await getPool().query(
      `INSERT INTO public.supplier_payment_batches
         (id, company_id, user_id, format, total_amount, item_count, msg_id, debtor_snapshot)
       VALUES ($1, $2, $3, 'pain001', 737.5, 1, $4, $5::jsonb)`,
      [oldBatch, old.companyId, old.userId, `ACCOUNTED-5566778899-B${oldBatch.slice(0, 8)}`, JSON.stringify(DEBTOR_FILE)],
    )
    await getPool().query(
      `INSERT INTO public.supplier_payment_batch_items
         (id, batch_id, company_id, supplier_invoice_id, amount, payment_date,
          payee_type, payee_bankgiro, payee_name, reference_type, reference)
       VALUES ($1, $2, $3, $4, 737.5, '2099-12-30', 'bankgiro', '50501055', 'Derome Bygg AB', 'invoice_number', 'AD3014794407')`,
      [randomUUID(), oldBatch, old.companyId, old.invoiceId],
    )
    expect(await paymentsOf(old.invoiceId)).toBe(1)
    expect((await mark(pool(), old.invoiceId, true)).rowCount).toBe(1)
    expect((await getPool().query(`UPDATE public.supplier_invoices SET notes = 'Kollad' WHERE id = $1`, [old.invoiceId])).rowCount).toBe(1)
    expect((await mark(pool(), old.invoiceId, false)).rowCount).toBe(1)
    expect(await markOf(old.invoiceId)).toBe(false)
  })
})

describe('in the same instant, whichever holds the invoice first', () => {
  for (const payment of PAYMENTS) {
    it(`the mark first: ${payment.name} waits on the invoice and is refused once the mark commits`, async () => {
      const s = await seed()
      const marker = await getClient()
      const payer = await getClient()
      try {
        await marker.query('BEGIN')
        expect((await mark(marker, s.invoiceId)).rowCount).toBe(1)

        const pid = await backendPid(payer)
        const pending = payment.create(payer, s)
        await waitUntilBlockedOnLock(pid)
        await marker.query('COMMIT')

        expect(await pending).toEqual({ ok: false, code: 'ineligible', details: [{ id: s.invoiceId, reason: 'auto_debit' }] })
      } finally {
        await marker.query('ROLLBACK').catch(() => {})
        marker.release()
        payer.release()
      }
      expect(await markOf(s.invoiceId)).toBe(true)
      expect(await paymentsOf(s.invoiceId)).toBe(0)
    })

    it(`${payment.name} first: the mark waits on the invoice and is refused once the payment commits`, async () => {
      const s = await seed()
      const payer = await getClient()
      const marker = await getClient()
      try {
        await payer.query('BEGIN')
        expect((await payment.create(payer, s)).ok).toBe(true)

        const pid = await backendPid(marker)
        const pending = mark(marker, s.invoiceId).catch((error: unknown) => error)
        await waitUntilBlockedOnLock(pid)
        await payer.query('COMMIT')

        expect(await pending).toMatchObject(MARK_REFUSED)
      } finally {
        await payer.query('ROLLBACK').catch(() => {})
        payer.release()
        marker.release()
      }
      expect(await markOf(s.invoiceId)).toBe(false)
      expect(await paymentsOf(s.invoiceId)).toBe(1)
    })
  }
})
