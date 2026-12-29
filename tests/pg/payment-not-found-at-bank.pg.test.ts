import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCashAccount, insertCompanyMember, seedCompany } from './fixtures'

// pg-real coverage for 20261229072000_payment_the_bank_does_not_find.sql: which
// payments payments_not_found_at_bank() names; the refusal of another payment
// of the same amount to the same payee while nobody has looked, for each kind
// of bank payment, across kinds, for an amount added to an unsigned payment,
// at the claim for signing, before the next BankID of one that waits at the
// bank, in each of the three payment files, before a salary file made earlier
// is handed out again, and for an invoice handed over to a payment provider;
// what lets it through again (the person's answer, the bank's, the debit); and
// what resolve_payment_order takes and records of the person who looked.

const DEBTOR = { iban: 'SE4550000000058398257466', bic: 'ESSESESS', name: 'Företagskonto', currency: 'SEK', bank_name: 'SEB' }
const REFUSED = { code: '23514', hint: 'same_payment_not_found_at_bank' }

const KINDS = ['supplier_invoice', 'salary', 'skattekonto', 'expense_payout', 'manual'] as const
type Kind = (typeof KINDS)[number]

interface World {
  companyId: string
  userId: string
  cashAccountId: string
  supplierId: string
  annaId: string
  /** The last period a salary run was made for: one run a month. */
  month: number
}

const run = async <T extends object = Record<string, unknown>>(sql: string, params: unknown[]) => (await getPool().query(sql, params)).rows as T[]

/** The Stockholm day so many days from today, as the database counts it. */
async function dayFromToday(days: number): Promise<string> {
  const [row] = await run<{ day: string }>(`SELECT ((now() AT TIME ZONE 'Europe/Stockholm')::date + $1::int)::text AS day`, [days])
  return row!.day
}

async function seed(): Promise<World> {
  const ctx = await seedCompany()
  await run(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     SELECT $1, $2, n, n, left(n, 1)::int, t, b, true
       FROM (VALUES ('1930', 'asset', 'debit'), ('2393', 'liability', 'credit'), ('2820', 'liability', 'credit')) AS v(n, t, b)
     ON CONFLICT (company_id, account_number) DO UPDATE SET is_active = true`,
    [ctx.userId, ctx.companyId],
  )
  const cashAccountId = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1930', iban: DEBTOR.iban, source: 'enable_banking' })
  const supplierId = randomUUID()
  await run(`INSERT INTO public.suppliers (id, user_id, company_id, name, bankgiro) VALUES ($1, $2, $3, 'Derome Bygg AB', '5402-0102')`, [
    supplierId,
    ctx.userId,
    ctx.companyId,
  ])
  const annaId = randomUUID()
  await run(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start, clearing_number, bank_account_number)
     VALUES ($1, $2, $3, 'Anna', 'Andersson', $4, '0000', '2026-01-01', '6000', '123 456 789')`,
    [annaId, ctx.companyId, ctx.userId, `enc-${annaId}`],
  )
  return { ...ctx, cashAccountId, supplierId, annaId, month: 0 }
}

async function insertInvoice(w: World, amount: number): Promise<string> {
  const id = randomUUID()
  await run(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date,
        subtotal, vat_amount, total, remaining_amount, status, currency)
     VALUES ($1, $2, $3, $4, floor(random() * 2000000000)::int, $5, '2026-09-20', '2026-10-20', $6, 0, $6, $6, 'approved', 'SEK')`,
    [id, w.userId, w.companyId, w.supplierId, `CD-${id.slice(0, 8)}`, amount],
  )
  return id
}

/** A run of the next month that pays Anna the amount. */
async function insertSalaryRun(w: World, amount: number): Promise<string> {
  const id = randomUUID()
  w.month += 1
  await run(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
     VALUES ($1, $2, $3, 2026, $4, '2026-12-25', 'approved')`,
    [id, w.companyId, w.userId, w.month],
  )
  await run(
    `INSERT INTO public.salary_run_employees
       (id, salary_run_id, employee_id, company_id, salary_type, monthly_salary, employment_degree, gross_salary, net_salary, tax_withheld)
     VALUES (gen_random_uuid(), $1, $2, $3, 'monthly', 35000, 100, 35000, $4, 7000)`,
    [id, w.annaId, w.companyId, amount],
  )
  return id
}

interface Payment {
  amount?: number
  /** The payment day, in days from today. */
  day?: number
  /** Of a manual payment: who it pays. Anna's own account and name unless said. */
  name?: string
  account?: string
}

type Created = { ok: boolean; code?: string; order?: { id: string }; orders?: Array<{ id: string }> }

/** What create_payment_orders is asked for to pay a new invoice of the supplier's. */
const invoicePayment = async (w: World, amount: number, date: string) => ({
  supplier_invoice_id: await insertInvoice(w, amount),
  amount,
  currency: 'SEK',
  requested_execution_date: date,
  cash_account_id: w.cashAccountId,
  debtor_snapshot: DEBTOR,
  payee_type: 'bankgiro',
  payee_bankgiro: '54020102',
  payee_name: 'Derome Bygg AB',
  payee_source: 'supplier',
  reference_type: 'ocr',
  reference: '4400112233',
  idempotency_key: randomUUID(),
})
const payInvoices = async (w: World, orders: object[]) =>
  (await run<{ r: Created }>(`SELECT public.create_payment_orders($1, $2::jsonb, $3) AS r`, [w.companyId, JSON.stringify(orders), w.userId]))[0]!.r

/** A bank payment of the kind, prepared as the app prepares it: the id of its order. */
async function make(w: World, kind: Kind, { amount = 900, day = 3, name = 'Anna Andersson', account = '123456789' }: Payment = {}): Promise<string> {
  const date = await dayFromToday(day)
  const debtor = JSON.stringify(DEBTOR)
  const key = randomUUID()
  const call = async (sql: string, params: unknown[]) => (await run<{ r: Created }>(sql, params))[0]!.r
  let result: Created
  if (kind === 'supplier_invoice') {
    result = await payInvoices(w, [await invoicePayment(w, amount, date)])
  } else if (kind === 'salary') {
    const runId = await insertSalaryRun(w, amount)
    result = await call(`SELECT public.create_salary_payment_orders($1, $2, $3, $4::jsonb, $5::date, 'Lön', $6, false, $7) AS r`, [
      w.companyId,
      runId,
      w.cashAccountId,
      debtor,
      date,
      key,
      w.userId,
    ])
  } else if (kind === 'skattekonto') {
    result = await call(`SELECT public.create_skattekonto_payment_order($1, $2, $3::jsonb, $4, $5::date, '1655446688087', $6, $7) AS r`, [
      w.companyId,
      w.cashAccountId,
      debtor,
      amount,
      date,
      key,
      w.userId,
    ])
  } else if (kind === 'expense_payout') {
    const claimId = randomUUID()
    await run(
      `INSERT INTO public.expense_claims
         (id, company_id, user_id, employee_id, claimant_name, description, expense_date, amount_sek, vat_sek, expense_account, liability_account, status)
       VALUES ($1, $2, $3, $4, 'Anna Andersson', 'Kvitto', '2026-08-25', $5, 0, '5410', '2820', 'registered')`,
      [claimId, w.companyId, w.userId, w.annaId, amount],
    )
    result = await call(`SELECT public.create_expense_payout_payment_order($1, $2::uuid[], $3, $4::jsonb, $5::date, 'Utlägg', $6, $7) AS r`, [
      w.companyId,
      [claimId],
      w.cashAccountId,
      debtor,
      date,
      key,
      w.userId,
    ])
  } else {
    result = await call(
      `SELECT public.create_manual_payment_order($1, $2, $3::jsonb, $4, $5::date, 'bank_account', NULL, NULL, '6000', $6, $7, 'Lån', '2393', $8, $9) AS r`,
      [w.companyId, w.cashAccountId, debtor, amount, date, account, name, key, w.userId],
    )
  }
  expect(result).toMatchObject({ ok: true })
  return (result.order ?? result.orders![0]!).id
}

const setStatus = (orderId: string, status: string, extra = '') => run(`UPDATE public.payment_orders SET status = $2 ${extra} WHERE id = $1`, [orderId, status])

/** Approved and given to the bank, which answers about it until lose(). */
async function atBank(orderId: string, status = 'accepted') {
  await setStatus(orderId, 'approved')
  await setStatus(orderId, 'submitted', `, provider = 'open_payments', provider_payment_id = 'pay-' || id::text, provider_status_at = now() - interval '1 hour'`)
  if (status !== 'submitted') await setStatus(orderId, status)
}

const lose = (orderId: string) => run(`UPDATE public.payment_orders SET provider_not_found_at = now() WHERE id = $1`, [orderId])

/** One the bank was given and does not find. */
async function lost(w: World, kind: Kind, payment: Payment = {}): Promise<string> {
  const orderId = await make(w, kind, payment)
  await atBank(orderId)
  await lose(orderId)
  return orderId
}

async function resolve(w: Pick<World, 'companyId' | 'userId'>, orderId: string, resolution: string, options: { bankAnswer?: string; paymentId?: string } = {}) {
  const [row] = await run<{ r: { ok: boolean; status?: string; code?: string } }>(`SELECT public.resolve_payment_order($1, $2, $3, $4, $5, $6) AS r`, [
    w.companyId,
    orderId,
    resolution,
    w.userId,
    options.bankAnswer ?? null,
    options.paymentId ?? null,
  ])
  return row!.r
}

async function claim(w: World, ...orderIds: string[]) {
  const [row] = await run<{ r: { ok: boolean; batch?: { id: string } } }>(`SELECT public.claim_payment_orders_for_signing($1, $2::uuid[], 'open_payments', $3) AS r`, [
    w.companyId,
    orderIds,
    w.userId,
  ])
  return row!.r
}

const orderRow = async (orderId: string, columns: string) => (await run(`SELECT ${columns} FROM public.payment_orders WHERE id = $1`, [orderId]))[0]!

const notFound = (companyId: string) =>
  run<{ amount: string; seen: boolean }>(`SELECT amount, currency, payee_key, payee_name, seen FROM public.payments_not_found_at_bank($1) ORDER BY amount`, [companyId])

describe('payments_not_found_at_bank', () => {
  it('names every payment the bank was given and lost, signed or not, until the bank answers about it or it ends', async () => {
    const w = await seed()
    const held = ['submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted']
    const orders: string[] = []
    for (const [i, status] of held.entries()) {
      const orderId = await make(w, 'manual', { amount: 101 + i })
      await atBank(orderId, status)
      orders.push(orderId)
    }
    expect(await notFound(w.companyId)).toEqual([])

    for (const orderId of orders) await lose(orderId)
    expect((await notFound(w.companyId)).map((r) => [r.amount, r.seen])).toEqual(held.map((_, i) => [`${101 + i}.00`, false]))
    expect((await notFound(w.companyId))[0]).toMatchObject({ currency: 'SEK', payee_key: 'bank_account:6000:123456789', payee_name: 'anna andersson' })
    expect(await notFound((await seed()).companyId)).toEqual([])

    // A real answer since, no answer at all before, and one the bank carried out.
    await run(`UPDATE public.payment_orders SET provider_status_at = now() WHERE id = $1`, [orders[0]])
    await run(`UPDATE public.payment_orders SET provider_status_at = NULL WHERE id = $1`, [orders[1]])
    await setStatus(orders[3]!, 'executed', ', executed_at = now()')
    expect((await notFound(w.companyId)).map((r) => r.amount)).toEqual(['102.00', '103.00'])
  })

  it('is run by nobody but the database itself, and a member reads what it goes by on the payment', async () => {
    const functions = [
      'date_end_of_second_signature_wait',
      'is_like_payment_not_found_at_bank',
      'payments_not_found_at_bank',
      'refuse_handoff_like_payment_not_found_at_bank',
      'refuse_payment_like_one_not_found_at_bank',
      'refuse_salary_payment_file_like_not_found_at_bank',
      'refuse_supplier_payment_file_like_not_found_at_bank',
      'refuse_tax_payment_file_like_not_found_at_bank',
    ]
    const rows = await run<{ proname: string; can: boolean }>(
      `SELECT p.proname, bool_or(has_function_privilege(r.rolname, p.oid, 'EXECUTE')) AS can
         FROM pg_proc p CROSS JOIN pg_roles r
        WHERE p.proname = ANY($1) AND r.rolname IN ('anon', 'authenticated', 'service_role')
        GROUP BY p.proname ORDER BY p.proname`,
      [functions],
    )
    expect(rows).toEqual([...functions].sort().map((proname) => ({ proname, can: false })))
    // The questions before a BankID and before an earlier salary file are the server's alone.
    const asks = await run(
      `SELECT has_function_privilege('anon', f, 'EXECUTE') AS anon, has_function_privilege('authenticated', f, 'EXECUTE') AS authenticated, has_function_privilege('service_role', f, 'EXECUTE') AS service_role
         FROM (VALUES ('public.payment_orders_like_one_not_found_at_bank(uuid, uuid[])'), ('public.salary_run_like_one_not_found_at_bank(uuid, uuid, boolean)')) AS v(f)`,
      [],
    )
    expect(asks).toEqual(Array(2).fill({ anon: false, authenticated: false, service_role: true }))

    const w = await seed()
    const orderId = await lost(w, 'manual')
    await withUserContext(w.userId, async (client) => {
      const { rows: seen } = await client.query(`SELECT provider_not_found_at IS NOT NULL AS lost, seen_at_bank_at FROM public.payment_orders WHERE id = $1`, [orderId])
      expect(seen).toEqual([{ lost: true, seen_at_bank_at: null }])
      await expect(client.query(`UPDATE public.payment_orders SET seen_at_bank_at = now() WHERE id = $1`, [orderId])).rejects.toThrow(/permission denied/)
    })
  })
})

describe('a new bank payment like one the bank does not find', () => {
  it.each(KINDS)('is refused until a person has looked, and only of the same amount: %s', async (kind) => {
    const w = await seed()
    const first = await lost(w, kind, { day: 3 })

    await expect(make(w, kind, { day: 4 })).rejects.toMatchObject(REFUSED)
    expect((await run(`SELECT id FROM public.payment_orders WHERE company_id = $1`, [w.companyId])).map((r) => r.id)).toEqual([first])
    await make(w, kind, { day: 5, amount: 901 })

    expect(await resolve(w, first, 'at_bank')).toEqual({ ok: true, status: 'accepted' })
    await make(w, kind, { day: 4 })
  })

  it('knows the payee by the account or the name, whatever the payments pay, and holds nobody else up for the amount', async () => {
    const w = await seed()
    await lost(w, 'salary')
    await expect(make(w, 'manual', { name: 'A. Andersson' })).rejects.toMatchObject(REFUSED)
    await expect(make(w, 'manual', { name: ' anna ANDERSSON', account: '987654321' })).rejects.toMatchObject(REFUSED)
    await expect(make(w, 'expense_payout')).rejects.toMatchObject(REFUSED)
    await make(w, 'manual', { name: 'Bertil Berg', account: '987654321' })
    await make(w, 'supplier_invoice')
    // Another company's own payment to the same person.
    await make(await seed(), 'manual')
  })

  it('knows an employee whose name and account have changed since', async () => {
    const w = await seed()
    await lost(w, 'salary')
    await run(`UPDATE public.employees SET last_name = 'Berg', clearing_number = '6001', bank_account_number = '987 654 321' WHERE id = $1`, [w.annaId])
    await expect(make(w, 'salary')).rejects.toMatchObject(REFUSED)
    await expect(make(w, 'expense_payout')).rejects.toMatchObject(REFUSED)
    await make(w, 'salary', { amount: 901 })
  })

  it('is one in the same currency: kronor where none is said, as on a line of a payment file', async () => {
    const w = await seed()
    await lost(w, 'manual')
    const like = async (payment: object) =>
      (await run<{ r: boolean }>(`SELECT public.is_like_payment_not_found_at_bank($1, $2::jsonb, ARRAY[900]::numeric[]) AS r`, [w.companyId, JSON.stringify(payment)]))[0]!.r
    expect(await like({ payee_name: 'Anna Andersson', currency: 'SEK' })).toBe(true)
    expect(await like({ payee_name: 'Anna Andersson' })).toBe(true)
    expect(await like({ payee_name: 'Anna Andersson', currency: 'EUR' })).toBe(false)
  })

  it('takes the rest of the request it came in with it: nothing of it is made', async () => {
    const w = await seed()
    const first = await lost(w, 'supplier_invoice')
    const day = await dayFromToday(4)
    const both = [await invoicePayment(w, 500, day), await invoicePayment(w, 900, day)]
    await expect(payInvoices(w, both)).rejects.toMatchObject(REFUSED)
    expect((await run(`SELECT id FROM public.payment_orders WHERE company_id = $1`, [w.companyId])).map((r) => r.id)).toEqual([first])
    expect((await payInvoices(w, both.slice(0, 1))).orders).toHaveLength(1)
  })

  it('counts what is added to an unsigned payment, the sum it makes, and what it paid before', async () => {
    const w = await seed()
    const first = await make(w, 'skattekonto', { day: 3 })
    await atBank(first)
    const [open, same] = [await make(w, 'skattekonto', { day: 4, amount: 100 }), await make(w, 'skattekonto', { day: 5 })]
    await lose(first)

    await expect(make(w, 'skattekonto', { day: 4, amount: 900 })).rejects.toMatchObject(REFUSED)
    await expect(make(w, 'skattekonto', { day: 4, amount: 800 })).rejects.toMatchObject(REFUSED)
    expect(await orderRow(open, 'amount')).toEqual({ amount: '100.00' })
    expect(await make(w, 'skattekonto', { day: 4, amount: 50 })).toBe(open)
    // The same payment made before the other was lost: a sum of its own would hide it.
    await expect(make(w, 'skattekonto', { day: 5, amount: 50 })).rejects.toMatchObject(REFUSED)
    expect(await orderRow(same, 'amount')).toEqual({ amount: '900.00' })
  })

  it('made before the bank lost the other, is stopped when it is sent to be signed and stays approved', async () => {
    const w = await seed()
    const first = await make(w, 'salary')
    await atBank(first)
    const second = await make(w, 'manual')
    await setStatus(second, 'approved')
    await lose(first)

    await expect(claim(w, second)).rejects.toMatchObject(REFUSED)
    expect(await orderRow(second, 'status, batch_id')).toEqual({ status: 'approved', batch_id: null })
    expect(await run(`SELECT id FROM public.payment_order_batches WHERE company_id = $1`, [w.companyId])).toEqual([])
    // It can still be taken back, which pays nobody.
    await setStatus(second, 'draft')
    await setStatus(second, 'approved')

    await resolve(w, first, 'at_bank')
    expect(await claim(w, second)).toMatchObject({ ok: true })
  })

  it('made before the bank lost the other and waiting there for a signature, is named to the server before its next BankID', async () => {
    const w = await seed()
    const like = async (companyId: string, ...orderIds: string[]) =>
      (await run<{ r: boolean }>(`SELECT public.payment_orders_like_one_not_found_at_bank($1, $2::uuid[]) AS r`, [companyId, orderIds]))[0]!.r
    const first = await make(w, 'salary')
    await atBank(first)
    const older = await make(w, 'manual')
    await atBank(older, 'submitted')
    const another = await make(w, 'manual', { amount: 901 })
    expect(await like(w.companyId, older, another)).toBe(false)

    await lose(first)
    expect(await like(w.companyId, older)).toBe(true)
    expect(await like(w.companyId, another, older)).toBe(true)
    // Never the lost one for itself, nor what another company asks about.
    expect(await like(w.companyId, first, another)).toBe(false)
    expect(await like((await seed()).companyId, older)).toBe(false)
    // One that waits for its second signature too.
    await setStatus(older, 'awaiting_second_signer')
    expect(await like(w.companyId, older)).toBe(true)

    await resolve(w, first, 'at_bank')
    expect(await like(w.companyId, older)).toBe(false)
  })

  it('goes through once the bank answers about the other again, or its debit has come', async () => {
    const answered = await seed()
    const first = await lost(answered, 'manual')
    await run(`UPDATE public.payment_orders SET provider_status_at = now() WHERE id = $1`, [first])
    await make(answered, 'manual')

    const paid = await seed()
    await setStatus(await lost(paid, 'manual'), 'executed', ', executed_at = now()')
    await make(paid, 'manual')
  })
})

describe('a payment file with a payment like one the bank does not find', () => {
  /** A file of supplier invoices without lines yet. */
  async function supplierFile(w: World) {
    const batchId = randomUUID()
    await run(
      `INSERT INTO public.supplier_payment_batches (id, company_id, user_id, format, total_amount, item_count, msg_id, debtor_snapshot)
       VALUES ($1, $2, $3, 'pain001', 900, 1, $4, $5)`,
      [batchId, w.companyId, w.userId, `ACCOUNTED-B${batchId.slice(0, 8)}`, JSON.stringify(DEBTOR)],
    )
    return {
      line: async (amount: number) =>
        run(
          `INSERT INTO public.supplier_payment_batch_items
             (batch_id, company_id, supplier_invoice_id, amount, payment_date, payee_type, payee_bankgiro, payee_name, reference_type, reference)
           VALUES ($1, $2, $3, $4, '2026-10-20', 'bankgiro', '54020102', 'Derome Bygg AB', 'ocr', '4400112233')`,
          [batchId, w.companyId, await insertInvoice(w, amount), amount],
        ),
      /** The stamp each download writes before the file is given. */
      fetch: () => run(`UPDATE public.supplier_payment_batches SET file_generated_at = now(), download_count = download_count + 1 WHERE id = $1`, [batchId]),
      cancel: () => run(`UPDATE public.supplier_payment_batches SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2 WHERE id = $1`, [batchId, w.userId]),
    }
  }

  it('takes no line for it from the supplier invoices until a person has looked', async () => {
    const w = await seed()
    const first = await lost(w, 'supplier_invoice')
    const file = await supplierFile(w)

    await expect(file.line(900)).rejects.toMatchObject(REFUSED)
    await file.line(901)
    await resolve(w, first, 'at_bank')
    await file.line(900)
  })

  it('is not handed out again for supplier invoices when it was made before the bank lost the other', async () => {
    const w = await seed()
    const first = await make(w, 'supplier_invoice')
    await atBank(first)
    const [same, other] = [await supplierFile(w), await supplierFile(w)]
    await same.line(900)
    await other.line(901)
    await same.fetch()

    await lose(first)
    await expect(same.fetch()).rejects.toMatchObject(REFUSED)
    await other.fetch()
    await resolve(w, first, 'at_bank')
    await same.fetch()

    // It can always be cancelled, which pays nobody.
    await run(`UPDATE public.payment_orders SET provider_not_found_at = now() + interval '1 minute' WHERE id = $1`, [first])
    await expect(same.fetch()).rejects.toMatchObject(REFUSED)
    await same.cancel()
  })

  const FILE = '<?xml version="1.0" encoding="UTF-8"?><Document>lön</Document>'
  const archive = (w: World, runId: string) =>
    run(
      `INSERT INTO public.salary_payment_files
         (id, company_id, salary_run_id, user_id, format, filename, content_type, charset, content, sha256, byte_size, payment_date, employee_count, total_amount)
       VALUES (gen_random_uuid(), $1, $2, $3, 'pain001', 'pain001_lon.xml', 'application/xml', 'utf-8', $4, $5, $6, '2026-12-25', 1, 900)`,
      [w.companyId, runId, w.userId, FILE, createHash('sha256').update(FILE, 'utf8').digest('hex'), Buffer.byteLength(FILE, 'utf8')],
    )

  it.each([
    ['the salary of another run', 'salary', {}],
    ["a payment to the employee's account", 'manual', { name: 'A. Andersson' }],
    ["a payment in the employee's name", 'manual', { account: '987654321' }],
  ] as Array<[string, Kind, Payment]>)('is not handed out for a salary run until a person has looked: %s', async (_name, kind, payment) => {
    const w = await seed()
    const first = await lost(w, kind, payment)
    const runId = await insertSalaryRun(w, 900)

    await expect(archive(w, runId)).rejects.toMatchObject(REFUSED)
    await archive(w, await insertSalaryRun(w, 901))
    await resolve(w, first, 'at_bank')
    await archive(w, runId)
  })

  it('made for a salary run before the bank lost the other, is named to the server before it is handed out again', async () => {
    const w = await seed()
    const first = await make(w, 'manual')
    await atBank(first)
    const runId = await insertSalaryRun(w, 900)
    await archive(w, runId)
    const like = async (companyId: string, id: string) =>
      (await run<{ r: boolean }>(`SELECT public.salary_run_like_one_not_found_at_bank($1, $2, true) AS r`, [companyId, id]))[0]!.r
    expect(await like(w.companyId, runId)).toBe(false)

    await lose(first)
    expect(await like(w.companyId, runId)).toBe(true)
    // The run would pay another amount now, and the file still pays what it did when it was made.
    const changed = await insertSalaryRun(w, 901)
    expect(await like(w.companyId, changed)).toBe(true)
    await archive(w, changed)
    expect(await like((await seed()).companyId, runId)).toBe(false)

    await resolve(w, first, 'at_bank')
    expect(await like(w.companyId, runId)).toBe(false)
  })

  it('made earlier for a salary run is handed out while the payment the bank does not find is to somebody else', async () => {
    const w = await seed()
    const runId = await insertSalaryRun(w, 900)
    await lost(w, 'manual', { name: 'Bygg AB', account: '987654321' })
    const [row] = await run<{ r: boolean }>(`SELECT public.salary_run_like_one_not_found_at_bank($1, $2, true) AS r`, [w.companyId, runId])
    expect(row!.r).toBe(false)
  })

  it('is not handed out for the tax and contributions of a period until a person has looked', async () => {
    const w = await seed()
    const first = await lost(w, 'skattekonto')
    const declaration = async (month: number, tax: number, contributions: number) => {
      const [row] = await run<{ id: string }>(
        `INSERT INTO public.agi_declarations (company_id, user_id, period_year, period_month, xml_content, individuppgifter, total_tax, total_avgifter)
         VALUES ($1, $2, 2026, $3, '<agd/>', '[]'::jsonb, $4, $5) RETURNING id`,
        [w.companyId, w.userId, month, tax, contributions],
      )
      return row!.id
    }
    const stamp = (id: string) => run(`UPDATE public.agi_declarations SET tax_payment_file_generated_at = now(), tax_payment_file_format = 'pain001' WHERE id = $1`, [id])
    const same = await declaration(10, 600, 300)

    await expect(stamp(same)).rejects.toMatchObject(REFUSED)
    await stamp(await declaration(11, 600, 301))
    await resolve(w, first, 'at_bank')
    await stamp(same)
  })
})

describe('an invoice handed over to a payment provider that pays like one the bank does not find', () => {
  it('is refused until a person has looked, in the shape a hand-over is refused in', async () => {
    const w = await seed()
    const first = await lost(w, 'supplier_invoice')
    const [connection] = await run<{ id: string }>(
      `INSERT INTO public.payment_feed_connections
         (company_id, provider, provider_name, merchant_ref, feeds, accepts, connection_handle, next_run_at)
       VALUES ($1, 'examplepay', 'Examplepay', $2, ARRAY['transactions'], ARRAY['supplier_invoices'], $3, now() + interval '6 hours')
       RETURNING id`,
      [w.companyId, randomUUID().slice(0, 16), `pf_${randomBytes(30).toString('base64url')}`],
    )
    const handOver = async (invoiceId: string, amount: number, supplier: string, bankgiro: string) =>
      run(
        `INSERT INTO public.supplier_invoice_provider_handoffs
           (id, company_id, connection_id, supplier_invoice_id, provider_name, amount, currency, request, created_by)
         VALUES (gen_random_uuid(), $1, $2, $3, 'Examplepay', $4, 'SEK', $5::jsonb, $6)`,
        [w.companyId, connection!.id, invoiceId, amount, JSON.stringify({ supplier: { name: supplier }, payee: { type: 'bankgiro', bankgiro } }), w.userId],
      )
    const same = await insertInvoice(w, 900)
    const refused = { code: '23514', message: 'SI_HANDOFF_REFUSED', detail: expect.stringContaining('"same_payment_not_found_at_bank"') }

    await expect(handOver(same, 900, 'Derome', '54020102')).rejects.toMatchObject(refused)
    await expect(handOver(same, 900, 'Derome Bygg AB', '50501055')).rejects.toMatchObject(refused)
    await handOver(await insertInvoice(w, 901), 901, 'Derome Bygg AB', '54020102')
    await resolve(w, first, 'at_bank')
    await handOver(same, 900, 'Derome Bygg AB', '54020102')
  })
})

describe('resolve_payment_order for a payment the bank does not find', () => {
  const events = (orderId: string, type: string) =>
    run(`SELECT actor_user_id, from_status, to_status, detail FROM public.payment_order_events WHERE payment_order_id = $1 AND event_type = $2 ORDER BY occurred_at`, [orderId, type])

  /** Its signing made and started, and the bank's last answer given, so many days ago (created_at is immutable: written past the trigger). */
  async function quietFor(orderId: string, signingDays: number, answerDays: number) {
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL session_replication_role = replica`)
      await client.query(
        `UPDATE public.payment_order_batches SET created_at = now() - make_interval(days => $2), signing_started_at = now() - make_interval(days => $2)
          WHERE id = (SELECT batch_id FROM public.payment_orders WHERE id = $1)`,
        [orderId, signingDays],
      )
      await client.query(`UPDATE public.payment_orders SET provider_status_at = now() - make_interval(days => $2) WHERE id = $1`, [orderId, answerDays])
      await client.query('COMMIT')
    } finally {
      client.release()
    }
  }

  /** Signed in a signing of its own, and then lost. */
  async function signedAndLost(w: World, payment: Payment): Promise<string> {
    const orderId = await make(w, 'manual', payment)
    await setStatus(orderId, 'approved')
    expect(await claim(w, orderId)).toMatchObject({ ok: true })
    await run(`UPDATE public.payment_orders SET provider_payment_id = 'pay-' || id::text WHERE id = $1`, [orderId])
    await setStatus(orderId, 'accepted')
    await lose(orderId)
    return orderId
  }

  it('records who found it in the online bank and leaves the payment as it is, until the bank loses it anew', async () => {
    const w = await seed()
    const orderId = await lost(w, 'manual')
    const before = await orderRow(orderId, 'status, amount, provider_payment_id, cancelled_at')

    expect(await resolve(w, orderId, 'at_bank')).toEqual({ ok: true, status: 'accepted' })

    expect(await orderRow(orderId, 'status, amount, provider_payment_id, cancelled_at')).toEqual(before)
    expect(await events(orderId, 'seen_at_bank')).toEqual([
      {
        actor_user_id: w.userId,
        from_status: null,
        to_status: null,
        detail: { by: 'person', provider_payment_id: `pay-${orderId}`, not_found_at: expect.any(String) },
      },
    ])
    expect(await notFound(w.companyId)).toMatchObject([{ seen: true }])

    // The bank answers about it, then does not find it again: somebody has to look again.
    await run(`UPDATE public.payment_orders SET provider_status_at = now() + interval '1 minute' WHERE id = $1`, [orderId])
    expect(await resolve(w, orderId, 'at_bank')).toMatchObject({ ok: false, code: 'not_resolvable' })
    await run(`UPDATE public.payment_orders SET provider_not_found_at = now() + interval '2 minutes' WHERE id = $1`, [orderId])
    expect(await notFound(w.companyId)).toMatchObject([{ seen: false }])
    await expect(make(w, 'manual')).rejects.toMatchObject(REFUSED)
  })

  it('ends it as not at the bank only once its payment day has passed, and a day after the last sign of life', async () => {
    const w = await seed()
    const notThere = (orderId: string) => resolve(w, orderId, 'not_at_bank', { bankAnswer: 'not_found' })
    for (const day of [1, 0]) {
      const orderId = await signedAndLost(w, { day, amount: 100 + day })
      await quietFor(orderId, 9, 9)
      expect(await notThere(orderId)).toMatchObject({ ok: false, code: 'payment_day_ahead' })
    }

    const orderId = await signedAndLost(w, { day: -1 })
    await quietFor(orderId, 1, 9)
    expect(await notThere(orderId)).toMatchObject({ ok: false, code: 'signing_recent' })
    await quietFor(orderId, 9, 1)
    expect(await notThere(orderId)).toMatchObject({ ok: false, code: 'bank_answer_recent' })
    await quietFor(orderId, 2, 2)
    // A bank nobody can ask keeps the two weeks.
    expect(await resolve(w, orderId, 'not_at_bank', { bankAnswer: 'no_provider' })).toMatchObject({ ok: false, code: 'signing_recent' })
    await expect(make(w, 'manual')).rejects.toMatchObject(REFUSED)

    expect(await notThere(orderId)).toEqual({ ok: true, status: 'cancelled' })
    expect(await orderRow(orderId, 'status, cancelled_by')).toEqual({ status: 'cancelled', cancelled_by: w.userId })
    expect(await events(orderId, 'cancelled')).toEqual([
      {
        actor_user_id: w.userId,
        from_status: 'accepted',
        to_status: 'cancelled',
        detail: { resolution: 'not_at_bank', by: 'person', bank_answer: 'not_found', provider_payment_id: `pay-${orderId}` },
      },
    ])
    await make(w, 'manual')
  })

  /** As if the payments stopped waiting for their second signature that long ago. */
  const waitEnded = (days: number, ...orderIds: string[]) =>
    run(`UPDATE public.payment_orders SET second_signature_wait_ended_at = now() - make_interval(days => $2) WHERE id = ANY($1)`, [orderIds, days])

  /** Two payments of one signing, both quiet for nine days: the first, as far as said, not found by the bank, the other waiting for a second signer. */
  async function besideOneAwaitingSecond(w: World, status: string): Promise<[string, string]> {
    const [orderId, other] = [await make(w, 'manual', { day: -3 }), await make(w, 'manual', { day: -3, amount: 901 })]
    for (const id of [orderId, other]) await setStatus(id, 'approved')
    const { batch } = await claim(w, orderId, other)
    await run(`UPDATE public.payment_orders SET provider_payment_id = 'pay-' || id::text WHERE id = ANY($1)`, [[orderId, other]])
    await setStatus(orderId, status)
    await setStatus(other, 'awaiting_second_signer', `, signed_at = now() - interval '9 days'`)
    await run(`UPDATE public.payment_order_batches SET status = 'awaiting_second_signer' WHERE id = $1`, [batch!.id])
    for (const id of [orderId, other]) await quietFor(id, 9, 9)
    await lose(orderId)
    await waitEnded(9, orderId)
    return [orderId, other]
  }

  it.each(['submitted', 'awaiting_signature', 'awaiting_second_signer'])('goes by the others of its signing when it is %s: held back while one awaits a second signer, and a day from when that one is signed', async (status) => {
    const w = await seed()
    const [orderId, other] = await besideOneAwaitingSecond(w, status)
    const notThere = () => resolve(w, orderId, 'not_at_bank', { bankAnswer: 'not_found' })
    expect(await notThere()).toMatchObject({ ok: false, code: 'not_resolvable' })
    expect(await resolve(w, orderId, 'not_at_bank', { bankAnswer: 'no_answer' })).toMatchObject({ ok: false, code: 'not_resolvable' })

    // The second signature given in the online bank shows on the other alone;
    // the signing goes on awaiting it for the one the bank does not find.
    await setStatus(other, 'accepted', ', signed_at = now()')
    await waitEnded(9, other)
    expect(await notThere()).toMatchObject({ ok: false, code: 'signing_recent' })
    await run(`UPDATE public.payment_orders SET signed_at = now() - interval '2 days' WHERE id = $1`, [other])
    expect(await notThere()).toEqual({ ok: true, status: 'cancelled' })
  })

  // Whoever writes it says only what became of the other: the signature may have been given right before.
  it.each([
    ['is accepted', (id: string) => setStatus(id, 'accepted')],
    ['is paid', (id: string) => setStatus(id, 'executed', ', executed_at = now()')],
    ['is cancelled by the bank', (id: string) => setStatus(id, 'cancelled', `, provider_status = 'CANC', cancelled_at = now()`)],
    ['is refused by the bank', (id: string) => setStatus(id, 'rejected', `, provider_status = 'RJCT'`)],
    ['is not found by the bank either', (id: string) => lose(id)],
  ])('counts from when another of its signing stops waiting for the second signature, because it %s', async (_why, ends) => {
    const w = await seed()
    const [orderId, other] = await besideOneAwaitingSecond(w, 'awaiting_second_signer')
    const notThere = () => resolve(w, orderId, 'not_at_bank', { bankAnswer: 'not_found' })
    await ends(other)
    expect(await notThere()).toMatchObject({ ok: false, code: 'signing_recent' })
    await waitEnded(2, other)
    expect(await notThere()).toEqual({ ok: true, status: 'cancelled' })
  })

  it('counts from when the bank stopped finding it while it waited for the second signature itself', async () => {
    const w = await seed()
    const [orderId, other] = await besideOneAwaitingSecond(w, 'awaiting_second_signer')
    await setStatus(other, 'accepted')
    await waitEnded(9, other)
    // Found again, still waiting, and then lost: the signature may have come in between.
    await run(`UPDATE public.payment_orders SET provider_status_at = now() - interval '8 days', provider_not_found_at = now() - interval '9 days' WHERE id = $1`, [orderId])
    await waitEnded(9, orderId)
    await lose(orderId)
    expect(await resolve(w, orderId, 'not_at_bank', { bankAnswer: 'not_found' })).toMatchObject({ ok: false, code: 'bank_answer_recent' })
  })

  it('keeps the day a person was told when another of its signing, known to be signed, is paid on its own day', async () => {
    const w = await seed()
    const [orderId, other] = await besideOneAwaitingSecond(w, 'awaiting_second_signer')
    await setStatus(other, 'accepted')
    await waitEnded(9, other)
    await setStatus(other, 'executed', ', executed_at = now()')
    expect(await resolve(w, orderId, 'not_at_bank', { bankAnswer: 'not_found' })).toEqual({ ok: true, status: 'cancelled' })
  })

  it('ends one the bank gives no answer about any more only after two weeks, and only when it did not find it before', async () => {
    const w = await seed()
    const orderId = await signedAndLost(w, { day: -20 })
    const unanswered = () => resolve(w, orderId, 'not_at_bank', { bankAnswer: 'no_answer' })
    await quietFor(orderId, 14, 14)
    expect(await unanswered()).toMatchObject({ ok: false, code: 'signing_recent' })
    await quietFor(orderId, 15, 15)
    await run(`UPDATE public.payment_orders SET provider_not_found_at = NULL WHERE id = $1`, [orderId])
    expect(await unanswered()).toMatchObject({ ok: false, code: 'not_resolvable' })
    await lose(orderId)
    expect(await unanswered()).toEqual({ ok: true, status: 'cancelled' })
    expect(await events(orderId, 'cancelled')).toMatchObject([{ actor_user_id: w.userId, detail: { by: 'person', bank_answer: 'no_answer' } }])
  })

  it('never holds two of a signing by each other when the bank finds neither', async () => {
    const w = await seed()
    const both = await besideOneAwaitingSecond(w, 'awaiting_second_signer')
    await lose(both[1])
    await waitEnded(2, ...both)
    // Letting go of the first says nothing of a signature: the second keeps its day.
    for (const id of both) expect(await resolve(w, id, 'not_at_bank', { bankAnswer: 'not_found' })).toEqual({ ok: true, status: 'cancelled' })
  })

  it('settles one that still awaits its signature here against the booked payment, only when the bank does not find it', async () => {
    const w = await seed()
    const orderId = await make(w, 'supplier_invoice')
    await atBank(orderId, 'awaiting_signature')
    const { supplier_invoice_id: invoiceId } = await orderRow(orderId, 'supplier_invoice_id')
    const paymentId = randomUUID()
    await run(
      `INSERT INTO public.supplier_invoice_payments (id, supplier_invoice_id, payment_date, amount, currency, company_id, user_id)
       VALUES ($1, $2, '2026-10-20', 900, 'SEK', $3, $4)`,
      [paymentId, invoiceId, w.companyId, w.userId],
    )
    expect(await resolve(w, orderId, 'paid', { paymentId })).toMatchObject({ ok: false, code: 'not_resolvable' })
    await lose(orderId)
    expect(await resolve(w, orderId, 'paid', { paymentId })).toEqual({ ok: true, status: 'executed' })
  })

  it('takes the answer only from a member who may write', async () => {
    const w = await seed()
    const orderId = await lost(w, 'manual')
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: w.companyId, userId: viewer, role: 'viewer' })
    await expect(resolve({ ...w, userId: viewer }, orderId, 'at_bank')).rejects.toThrow(/no write role/)
    expect(await orderRow(orderId, 'seen_at_bank_at')).toEqual({ seen_at_bank_at: null })
  })
})
