import { randomBytes, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { insertCashAccount, seedCompany, setActiveCompany } from './fixtures'
import { getClient, getPool, runAsServiceRole, withUserContext } from './setup'

// pg-real coverage for 20261216190000_supplier_invoice_provider_handoffs.sql:
//
//   * one invoice is never paid through two channels: a hand-over refuses an
//     invoice a bank payment or a payment file carries, and they refuse one
//     that is handed over, also when both happen in the same instant;
//   * the auto_debit mark is refused on a handed-over invoice;
//   * an invoice settled any way ends its hand-over and makes the connection due;
//   * members read their own company's hand-overs, never what was sent, and
//     write nothing.

const DEBTOR = { iban: 'SE4550000000058398257466', bic: 'ESSESESS', name: 'Företagskonto', currency: 'SEK', bank_name: 'SEB' }
const FILE_DEBTOR = { name: 'Test AB', org_number: '556677-8899', iban: DEBTOR.iban, bic: DEBTOR.bic, bankgiro: null, city: null }

/** The plain pool, as a client: the calls outside a transaction of their own. */
const pool = () => getPool() as unknown as PoolClient

interface Seed {
  userId: string
  companyId: string
  supplierId: string
  invoiceId: string
  cashAccountId: string
  connectionId: string
}

async function seed(invoice: { status?: string; remaining?: number; autoDebit?: boolean; creditNote?: boolean } = {}): Promise<Seed> {
  const { userId, companyId } = await seedCompany()
  const supplierId = randomUUID()
  await getPool().query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, bankgiro) VALUES ($1, $2, $3, 'Exempel Bygg AB', '5050-1055')`,
    [supplierId, userId, companyId],
  )
  const invoiceId = randomUUID()
  await getPool().query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date,
        subtotal, vat_amount, total, remaining_amount, status, auto_debit, is_credit_note)
     VALUES ($1, $2, $3, $4, floor(random() * 2000000000)::int, $5, '2026-12-01', '2099-12-31',
             590, 147.5, 737.5, $6, $7, $8, $9)`,
    [
      invoiceId,
      userId,
      companyId,
      supplierId,
      `PH-${invoiceId.slice(0, 8)}`,
      invoice.remaining ?? 737.5,
      invoice.status ?? 'approved',
      invoice.autoDebit ?? false,
      invoice.creditNote ?? false,
    ],
  )
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930', iban: DEBTOR.iban, source: 'enable_banking' })
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.payment_feed_connections
       (company_id, provider, provider_name, merchant_ref, feeds, accepts, connection_handle, next_run_at)
     VALUES ($1, 'examplepay', 'Examplepay', $2, ARRAY['transactions'], ARRAY['supplier_invoices'], $3, now() + interval '6 hours')
     RETURNING id`,
    [companyId, randomUUID().slice(0, 16), `pf_${randomBytes(30).toString('base64url')}`],
  )
  return { userId, companyId, supplierId, invoiceId, cashAccountId, connectionId: rows[0]!.id }
}

function handOver(
  runner: PoolClient,
  s: Seed,
  overrides: { companyId?: string; connectionId?: string; amount?: number; currency?: string } = {},
): Promise<string> {
  const id = randomUUID()
  return runner
    .query(
      `INSERT INTO public.supplier_invoice_provider_handoffs
         (id, company_id, connection_id, supplier_invoice_id, provider_name, amount, currency, request, created_by)
       VALUES ($1, $2, $3, $4, 'Examplepay', $7, $8, $6::jsonb, $5)`,
      [id, overrides.companyId ?? s.companyId, overrides.connectionId ?? s.connectionId, s.invoiceId, s.userId, JSON.stringify({ ref: id }), overrides.amount ?? 737.5, overrides.currency ?? 'SEK'],
    )
    .then(() => id)
}

async function createOrder(runner: PoolClient, s: Seed): Promise<{ ok: boolean }> {
  const order = {
    supplier_invoice_id: s.invoiceId,
    amount: 737.5,
    currency: 'SEK',
    requested_execution_date: '2026-12-20',
    cash_account_id: s.cashAccountId,
    debtor_snapshot: DEBTOR,
    payee_type: 'bankgiro',
    payee_bankgiro: '50501055',
    payee_name: 'Exempel Bygg AB',
    payee_source: 'supplier',
    reference_type: 'ocr',
    reference: '4400112233',
    idempotency_key: randomUUID(),
  }
  const { rows } = await runner.query<{ result: { ok: boolean } }>(`SELECT public.create_payment_orders($1, $2::jsonb, $3) AS result`, [
    s.companyId,
    JSON.stringify([order]),
    s.userId,
  ])
  return rows[0]!.result
}

async function createFile(runner: PoolClient, s: Seed): Promise<{ ok: boolean }> {
  const batchId = randomUUID()
  const item = {
    supplier_invoice_id: s.invoiceId,
    supplier_id: s.supplierId,
    amount: 737.5,
    payment_date: '2099-12-30',
    payee_type: 'bankgiro',
    payee_bankgiro: '50501055',
    payee_plusgiro: null,
    payee_clearing: null,
    payee_account: null,
    payee_name: 'Exempel Bygg AB',
    payee_city: null,
    reference_type: 'invoice_number',
    reference: 'PH3014794407',
  }
  const { rows } = await runner.query<{ result: { ok: boolean } }>(
    `SELECT public.create_supplier_payment_batch($1, $2, 'pain001', $3, $4::jsonb, $5::jsonb, false, $6) AS result`,
    [s.companyId, batchId, `ACCOUNTED-5566778899-B${batchId.slice(0, 8).toUpperCase()}`, JSON.stringify(FILE_DEBTOR), JSON.stringify([item]), s.userId],
  )
  return rows[0]!.result
}

const PAYMENTS = [
  { name: 'a bank payment', create: createOrder, reason: 'in_bank_payment' },
  { name: 'a payment file', create: createFile, reason: 'in_payment_file' },
] as const

async function refusalOf(pending: Promise<unknown>): Promise<{ code?: string; message?: string; reason?: unknown }> {
  const error = (await pending.then(
    () => null,
    (err: unknown) => err,
  )) as { code?: string; message?: string; detail?: string } | null
  if (!error) throw new Error('it was not refused')
  let reason: unknown
  try {
    reason = (JSON.parse(error.detail ?? '{}') as { reason?: unknown }).reason
  } catch {
    reason = undefined
  }
  return { code: error.code, message: error.message, reason }
}

async function handoffOf(id: string) {
  const { rows } = await getPool().query<{ status: string; end_reason: string | null; ended_at: Date | null }>(
    `SELECT status, end_reason, ended_at FROM public.supplier_invoice_provider_handoffs WHERE id = $1`,
    [id],
  )
  return rows[0]!
}

async function dueNow(connectionId: string): Promise<boolean> {
  const { rows } = await getPool().query<{ due: boolean }>(`SELECT next_run_at <= now() AS due FROM public.payment_feed_connections WHERE id = $1`, [connectionId])
  return rows[0]!.due
}

/** Poll until the backend is parked on a heavyweight lock: a deterministic "it waits", where a sleep would be a guess. */
async function waitUntilBlockedOnLock(client: PoolClient, run: () => Promise<unknown>): Promise<{ pending: Promise<unknown> }> {
  const { rows: pids } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
  const pending = run()
  pending.catch(() => undefined)
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const { rows } = await getPool().query<{ wait_event_type: string | null }>(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`, [pids[0]!.pid])
    // In an object, so the caller awaits the wait and not the call's outcome.
    if (rows[0]?.wait_event_type === 'Lock') return { pending }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('it never waited on a lock')
}

describe('what can be handed over', () => {
  it('a payable invoice, once at a time', async () => {
    const s = await seed()
    const id = await handOver(pool(), s)
    expect(await handoffOf(id)).toEqual({ status: 'sending', end_reason: null, ended_at: null })
    await expect(handOver(pool(), s)).rejects.toMatchObject({ code: '23505' })

    await getPool().query(`UPDATE public.supplier_invoice_provider_handoffs SET status = 'ended', end_reason = 'withdrawn', ended_at = now() WHERE id = $1`, [id])
    await expect(handOver(pool(), s)).resolves.toBeTruthy()
  })

  const REFUSED = [
    ['a paid invoice', { status: 'paid', remaining: 0 }, 'not_payable'],
    ['an invoice with nothing left', { remaining: 0 }, 'not_payable'],
    ['a credit note', { status: 'credited', creditNote: true }, 'not_payable'],
    ['an invoice the supplier debits', { autoDebit: true }, 'auto_debit'],
  ] as const
  for (const [name, invoice, reason] of REFUSED) {
    it(`not ${name}`, async () => {
      const s = await seed(invoice)
      expect(await refusalOf(handOver(pool(), s))).toEqual({ code: '23514', message: 'SI_HANDOFF_REFUSED', reason })
    })
  }

  it('not for an amount or a currency that is no longer what is owed', async () => {
    const s = await seed()
    expect(await refusalOf(handOver(pool(), s, { amount: 800 }))).toMatchObject({ reason: 'amount_changed' })
    expect(await refusalOf(handOver(pool(), s, { amount: 700 }))).toMatchObject({ reason: 'amount_changed' })
    expect(await refusalOf(handOver(pool(), s, { currency: 'EUR' }))).toMatchObject({ reason: 'amount_changed' })
  })

  it('not through a connection that is not active', async () => {
    for (const status of ['reconnect_required', 'disconnected']) {
      const s = await seed()
      await getPool().query(
        `UPDATE public.payment_feed_connections SET status = $2, ended_at = CASE WHEN $2 = 'disconnected' THEN now() END,
                connection_handle = CASE WHEN $2 = 'disconnected' THEN NULL ELSE connection_handle END WHERE id = $1`,
        [s.connectionId, status],
      )
      expect(await refusalOf(handOver(pool(), s))).toEqual({ code: '23514', message: 'SI_HANDOFF_REFUSED', reason: 'connection_not_active' })
    }
  })

  it('in the same instant as a disconnect: the hand-over waits for it and is refused once it commits', async () => {
    const s = await seed()
    const [ender, hander] = [await getClient(), await getClient()]
    try {
      await ender.query('BEGIN')
      await ender.query(`UPDATE public.payment_feed_connections SET status = 'disconnected', ended_at = now(), connection_handle = NULL WHERE id = $1`, [s.connectionId])
      const { pending } = await waitUntilBlockedOnLock(hander, () => handOver(hander, s))
      await ender.query('COMMIT')
      expect(await refusalOf(pending)).toMatchObject({ reason: 'connection_not_active' })
    } finally {
      await ender.query('ROLLBACK').catch(() => undefined)
      ender.release()
      hander.release()
    }
  })

  it('not another company’s invoice, nor through another company’s connection', async () => {
    const [mine, theirs] = [await seed(), await seed()]
    expect(await refusalOf(handOver(pool(), theirs, { companyId: mine.companyId, connectionId: mine.connectionId }))).toMatchObject({ reason: 'not_found' })
    // Another company's connection is not this company's live one: refused before the key is even asked.
    expect(await refusalOf(handOver(pool(), mine, { connectionId: theirs.connectionId }))).toMatchObject({ reason: 'connection_not_active' })
  })
})

describe('one channel per invoice', () => {
  for (const payment of PAYMENTS) {
    it(`an invoice in ${payment.name} is not handed over`, async () => {
      const s = await seed()
      expect((await payment.create(pool(), s)).ok).toBe(true)
      expect(await refusalOf(handOver(pool(), s))).toEqual({ code: '23514', message: 'SI_HANDOFF_REFUSED', reason: payment.reason })
    })

    it(`a handed-over invoice takes no ${payment.name.slice(2)} until the provider has let it go`, async () => {
      const s = await seed()
      const id = await handOver(pool(), s)
      for (const [status, reason] of [['sending', null], ['sent', null], ['ending', 'withdrawn']] as const) {
        await getPool().query(`UPDATE public.supplier_invoice_provider_handoffs SET status = $2, end_reason = $3 WHERE id = $1`, [id, status, reason])
        await expect(payment.create(pool(), s), status).rejects.toMatchObject({ code: '23514' })
      }
      await getPool().query(`UPDATE public.supplier_invoice_provider_handoffs SET status = 'ended', ended_at = now() WHERE id = $1`, [id])
      expect((await payment.create(pool(), s)).ok).toBe(true)
    })

    it(`in the same instant: the hand-over waits for ${payment.name} and is refused once it commits`, async () => {
      const s = await seed()
      const [payer, hander] = [await getClient(), await getClient()]
      try {
        await payer.query('BEGIN')
        expect((await payment.create(payer, s)).ok).toBe(true)
        const { pending } = await waitUntilBlockedOnLock(hander, () => handOver(hander, s))
        await payer.query('COMMIT')
        expect(await refusalOf(pending)).toMatchObject({ reason: payment.reason })
      } finally {
        await payer.query('ROLLBACK').catch(() => undefined)
        payer.release()
        hander.release()
      }
    })

    it(`in the same instant: ${payment.name} waits for the hand-over and is refused once it commits`, async () => {
      const s = await seed()
      const [hander, payer] = [await getClient(), await getClient()]
      try {
        await hander.query('BEGIN')
        await handOver(hander, s)
        const { pending } = await waitUntilBlockedOnLock(payer, () => payment.create(payer, s))
        await hander.query('COMMIT')
        await expect(pending).rejects.toMatchObject({ code: '23514' })
      } finally {
        await hander.query('ROLLBACK').catch(() => undefined)
        hander.release()
        payer.release()
      }
    })
  }

  it('the auto_debit mark is refused, naming the hand-over, also in a member’s session', async () => {
    const s = await seed()
    const id = await handOver(pool(), s)
    const mark = (client: PoolClient) => client.query(`UPDATE public.supplier_invoices SET auto_debit = true WHERE id = $1`, [s.invoiceId])
    const error = (await runAsServiceRole(mark).catch((err: unknown) => err)) as { code: string; message: string; detail: string }
    expect(error).toMatchObject({ code: '23514', message: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY' })
    expect(JSON.parse(error.detail)).toEqual({ reason: 'payment_provider', handoff_id: id, supplier_invoice_id: s.invoiceId })
    await setActiveCompany(s.userId, s.companyId)
    await expect(withUserContext(s.userId, mark)).rejects.toMatchObject({ code: '23514' })
  })
})

describe('a settled invoice', () => {
  for (const status of ['paid', 'credited', 'reversed']) {
    it(`${status}: its hand-over is to be ended and the connection is due`, async () => {
      const s = await seed()
      const id = await handOver(pool(), s)
      expect(await dueNow(s.connectionId)).toBe(false)
      await getPool().query(`UPDATE public.supplier_invoices SET status = $2, remaining_amount = 0 WHERE id = $1`, [s.invoiceId, status])
      expect(await handoffOf(id)).toMatchObject({ status: 'ending', end_reason: 'settled' })
      expect(await dueNow(s.connectionId)).toBe(true)
    })
  }

  it('paid while a take-back is out: closed as settled, not withdrawn', async () => {
    const s = await seed()
    const id = await handOver(pool(), s)
    await getPool().query(`UPDATE public.supplier_invoice_provider_handoffs SET status = 'ending', end_reason = 'withdrawn' WHERE id = $1`, [id])
    await getPool().query(`UPDATE public.supplier_invoices SET status = 'paid', remaining_amount = 0 WHERE id = $1`, [s.invoiceId])
    expect(await handoffOf(id)).toMatchObject({ status: 'ending', end_reason: 'settled' })
  })

  it('an amount left that changes, or a dispute, takes it back: the provider would pay what was sent', async () => {
    for (const change of [`remaining_amount = 500`, `status = 'disputed'`]) {
      const s = await seed()
      const id = await handOver(pool(), s)
      await getPool().query(`UPDATE public.supplier_invoice_provider_handoffs SET status = 'sent', sent_at = now(), refusal = 'payment_under_way' WHERE id = $1`, [id])
      await getPool().query(`UPDATE public.supplier_invoices SET ${change} WHERE id = $1`, [s.invoiceId])
      expect(await handoffOf(id), change).toMatchObject({ status: 'ending', end_reason: 'withdrawn' })
      expect(await dueNow(s.connectionId), change).toBe(true)
    }
  })

  it('one that becomes overdue or part paid is still to be paid there, and an ended one is left alone', async () => {
    const s = await seed()
    const id = await handOver(pool(), s)
    for (const status of ['overdue', 'partially_paid']) {
      await getPool().query(`UPDATE public.supplier_invoices SET status = $2 WHERE id = $1`, [s.invoiceId, status])
      expect((await handoffOf(id)).status).toBe('sending')
    }
    await getPool().query(`UPDATE public.supplier_invoice_provider_handoffs SET status = 'ended', end_reason = 'withdrawn', ended_at = now() WHERE id = $1`, [id])
    await getPool().query(`UPDATE public.supplier_invoices SET status = 'paid', remaining_amount = 0 WHERE id = $1`, [s.invoiceId])
    expect(await handoffOf(id)).toMatchObject({ status: 'ended', end_reason: 'withdrawn' })
    expect(await dueNow(s.connectionId)).toBe(false)
  })
})

describe('who reads and writes', () => {
  it('a member reads the company’s own, without what was sent, and writes nothing', async () => {
    const [mine, theirs] = [await seed(), await seed()]
    const id = await handOver(pool(), mine)
    await handOver(pool(), theirs)
    await setActiveCompany(mine.userId, mine.companyId)
    const rows = await withUserContext(mine.userId, (client) =>
      client.query<{ id: string }>(`SELECT id, status, provider_name FROM public.supplier_invoice_provider_handoffs`).then((r) => r.rows),
    )
    expect(rows.map((row) => row.id)).toEqual([id])
    const denied = { code: '42501' }
    await expect(withUserContext(mine.userId, (c) => c.query(`SELECT request FROM public.supplier_invoice_provider_handoffs`))).rejects.toMatchObject(denied)
    await expect(withUserContext(mine.userId, (c) => c.query(`UPDATE public.supplier_invoice_provider_handoffs SET status = 'sent'`))).rejects.toMatchObject(denied)
    await expect(withUserContext(mine.userId, (c) => c.query(`DELETE FROM public.supplier_invoice_provider_handoffs`))).rejects.toMatchObject(denied)
    await expect(withUserContext(mine.userId, (c) => handOver(c, mine))).rejects.toMatchObject(denied)
    await expect(withUserContext(mine.userId, (c) => c.query(`SELECT accepts FROM public.payment_feed_connections`))).resolves.toBeTruthy()
  })

  it('holds its states together', async () => {
    const s = await seed()
    const id = await handOver(pool(), s)
    const set = (values: string) => getPool().query(`UPDATE public.supplier_invoice_provider_handoffs SET ${values} WHERE id = $1`, [id])
    await expect(set(`status = 'ended', end_reason = 'settled'`)).rejects.toMatchObject({ code: '23514' })
    await expect(set(`status = 'ending'`)).rejects.toMatchObject({ code: '23514' })
    await expect(set(`status = 'refused', ended_at = now()`)).rejects.toMatchObject({ code: '23514' })
    await expect(set(`status = 'refused', ended_at = now(), refusal = 'payee_differs'`)).resolves.toBeTruthy()
  })
})
