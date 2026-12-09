import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCashAccount, insertCompanyMember, seedCompany } from './fixtures'

// pg-real coverage for 20261208210000_payment_orders_manual.sql: the widened
// purpose and payee source, the CHECK that pins what a manual order is (and
// keeps counter_account off every other purpose), the trigger that never lets
// counter_account change, and create_manual_payment_order (its payee and
// payee_check decided by the function, the 'created' event, idempotent replay
// and its mismatch, the counter-account and payload refusals, the write-role,
// tenant, sandbox and EXECUTE guards).

const DEBTOR = {
  iban: 'SE4550000000058398257466',
  bic: 'ESSESESS',
  name: 'Företagskonto',
  currency: 'SEK',
  bank_name: 'SEB',
}

type CreateResult = { ok: boolean; code?: string; details?: unknown; order?: Record<string, unknown> }
type Ctx = { companyId: string; userId: string; cashAccountId: string }

async function insertAccount(companyId: string, userId: string, accountNumber: string, active = true) {
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class,
        account_group, account_type, normal_balance, plan_type, is_system_account, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'full_bas', false, $9)
     ON CONFLICT (company_id, account_number) DO UPDATE SET is_active = EXCLUDED.is_active`,
    [
      userId,
      companyId,
      accountNumber,
      `Test account ${accountNumber}`,
      Number(accountNumber[0]),
      accountNumber.slice(0, 2),
      accountNumber[0] === '1' ? 'asset' : 'liability',
      accountNumber[0] === '1' ? 'debit' : 'credit',
      active,
    ],
  )
}

async function seedPayer(): Promise<Ctx> {
  const ctx = await seedCompany()
  const cashAccountId = await insertCashAccount({
    companyId: ctx.companyId,
    ledgerAccount: '1930',
    iban: DEBTOR.iban,
    source: 'enable_banking',
  })
  for (const account of ['1930', '2393', '2898']) await insertAccount(ctx.companyId, ctx.userId, account)
  return { ...ctx, cashAccountId }
}

type Overrides = {
  amount?: number
  payeeType?: string
  bankgiro?: string | null
  plusgiro?: string | null
  clearing?: string | null
  account?: string | null
  name?: string | null
  reference?: string | null
  counterAccount?: string | null
  idempotencyKey?: string | null
  userId?: string
}

// Service-role style call: no JWT claims on the superuser pool, so the RPC
// takes p_user_id as the actor (the route authenticated the person in code).
async function createManualOrder(ctx: Ctx, o: Overrides = {}): Promise<CreateResult> {
  const pick = <T>(value: T | undefined, fallback: T) => (value === undefined ? fallback : value)
  const { rows } = await getPool().query<{ result: CreateResult }>(
    `SELECT public.create_manual_payment_order(
       $1, $2, $3::jsonb, $4, '2026-12-15'::date, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) AS result`,
    [
      ctx.companyId,
      ctx.cashAccountId,
      JSON.stringify(DEBTOR),
      o.amount ?? 25000,
      o.payeeType ?? 'bank_account',
      pick(o.bankgiro, null),
      pick(o.plusgiro, null),
      pick(o.clearing, '8327'),
      pick(o.account, '9634568514'),
      pick(o.name, 'Anna Andersson'),
      pick(o.reference, 'Återbetalning lån'),
      pick(o.counterAccount, '2393'),
      pick(o.idempotencyKey, randomUUID()),
      o.userId ?? ctx.userId,
    ],
  )
  return rows[0]!.result
}

async function count(companyId: string) {
  const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM public.payment_orders WHERE company_id = $1`, [companyId])
  return rows[0].n as number
}

describe('create_manual_payment_order', () => {
  it('creates a draft with the payee, message and counter account the person chose, and a created event', async () => {
    const ctx = await seedPayer()
    const result = await createManualOrder(ctx, { amount: 25000.555 })
    expect(result.ok).toBe(true)
    const id = result.order!.id as string

    const { rows } = await getPool().query(
      `SELECT purpose, supplier_invoice_id, status, amount, currency, requested_execution_date::text AS date,
              payee_type, payee_clearing, payee_account, payee_bankgiro, payee_name, payee_source, payee_check,
              reference_type, reference, counter_account, user_id
         FROM public.payment_orders WHERE id = $1`,
      [id],
    )
    expect(rows[0]).toEqual({
      purpose: 'manual',
      supplier_invoice_id: null,
      status: 'draft',
      amount: '25000.56',
      currency: 'SEK',
      date: '2026-12-15',
      payee_type: 'bank_account',
      payee_clearing: '8327',
      payee_account: '9634568514',
      payee_bankgiro: null,
      payee_name: 'Anna Andersson',
      payee_source: 'manual',
      payee_check: 'new',
      reference_type: 'message',
      reference: 'Återbetalning lån',
      counter_account: '2393',
      user_id: ctx.userId,
    })
    const events = await getPool().query(
      `SELECT event_type, to_status, actor_user_id, detail FROM public.payment_order_events WHERE payment_order_id = $1`,
      [id],
    )
    expect(events.rows).toEqual([
      {
        event_type: 'created',
        to_status: 'draft',
        actor_user_id: ctx.userId,
        detail: { purpose: 'manual', counter_account: '2393' },
      },
    ])
  })

  it('keeps only the number of the payee type it was given', async () => {
    const ctx = await seedPayer()
    const result = await createManualOrder(ctx, {
      payeeType: 'bankgiro',
      bankgiro: '50501055',
      plusgiro: '4233924',
      clearing: '8327',
      account: '9634568514',
    })
    expect(result.ok).toBe(true)
    expect(result.order).toMatchObject({
      payee_type: 'bankgiro',
      payee_bankgiro: '50501055',
      payee_plusgiro: null,
      payee_clearing: null,
      payee_account: null,
    })
  })

  it('calls an account new until a manual payment to it was executed, then known', async () => {
    const ctx = await seedPayer()
    const first = await createManualOrder(ctx)
    expect(first.order!.payee_check).toBe('new')
    // Sent to the bank but never executed: still new.
    const setStatus = (status: string, extra = '') =>
      getPool().query(`UPDATE public.payment_orders SET status = $2 ${extra} WHERE id = $1`, [first.order!.id, status])
    await setStatus('approved')
    await setStatus('submitted', `, provider = 'open_payments'`)
    expect((await createManualOrder(ctx)).order!.payee_check).toBe('new')

    await setStatus('executed', ', executed_at = now()')
    expect((await createManualOrder(ctx)).order!.payee_check).toBe('known')
    // The same name in other letter case is the same payee.
    expect((await createManualOrder(ctx, { name: 'ANNA ANDERSSON' })).order!.payee_check).toBe('known')
    // Another account of the same payee name is still new.
    expect((await createManualOrder(ctx, { account: '9634568522' })).order!.payee_check).toBe('new')
    // The same account under another name is new: the name is part of what a person confirmed.
    expect((await createManualOrder(ctx, { name: 'Skatteverket' })).order!.payee_check).toBe('new')
    // A payment another company made to the account counts for nothing here.
    const other = await seedPayer()
    expect((await createManualOrder(other)).order!.payee_check).toBe('new')
  })

  it('refuses an account a person rejected for a supplier, until the latest decision confirms it', async () => {
    const ctx = await seedPayer()
    const supplierId = randomUUID()
    await getPool().query(`INSERT INTO public.suppliers (id, user_id, company_id, name) VALUES ($1, $2, $3, 'Derome Bygg AB')`, [
      supplierId,
      ctx.userId,
      ctx.companyId,
    ])
    const decide = (decision: string, decidedAt: string) =>
      getPool().query(
        `INSERT INTO public.supplier_payee_confirmations (company_id, supplier_id, payee_key, decision, decided_by, decided_at)
         VALUES ($1, $2, 'bank_account:8327:9634568514', $3, $4, $5::timestamptz)`,
        [ctx.companyId, supplierId, decision, ctx.userId, decidedAt],
      )
    await decide('rejected', '2026-12-01T10:00:00Z')
    expect(await createManualOrder(ctx)).toMatchObject({ ok: false, code: 'payee_rejected' })
    expect(await createManualOrder(ctx, { name: 'Någon annan' })).toMatchObject({ ok: false, code: 'payee_rejected' })
    // Another account is not held.
    expect((await createManualOrder(ctx, { account: '9634568522' })).ok).toBe(true)
    // Another company's rejection holds nothing here.
    const other = await seedPayer()
    expect((await createManualOrder(other)).ok).toBe(true)

    await decide('confirmed', '2026-12-02T10:00:00Z')
    expect(await createManualOrder(ctx)).toMatchObject({ ok: true, order: { payee_check: 'new' } })
  })

  it('returns the existing order when an idempotency key is replayed, and refuses a key another payment used', async () => {
    const ctx = await seedPayer()
    const first = await createManualOrder(ctx, { idempotencyKey: 'manual-replay-1' })
    const second = await createManualOrder(ctx, { idempotencyKey: 'manual-replay-1', amount: 99 })
    expect(first.ok).toBe(true)
    expect(second).toMatchObject({ ok: true, order: { id: first.order!.id, amount: 25000 } })
    expect(await count(ctx.companyId)).toBe(1)

    const tax = await getPool().query<{ result: CreateResult }>(
      `SELECT public.create_skattekonto_payment_order($1, $2, $3::jsonb, 100, '2026-12-12'::date, '1655446688087', 'shared-key', $4) AS result`,
      [ctx.companyId, ctx.cashAccountId, JSON.stringify(DEBTOR), ctx.userId],
    )
    expect(tax.rows[0]!.result.ok).toBe(true)
    expect(await createManualOrder(ctx, { idempotencyKey: 'shared-key' })).toMatchObject({
      ok: false,
      code: 'idempotency_mismatch',
    })
  })

  it('refuses a counter account outside the balance sheet, missing from the chart, inactive, or one of the company bank accounts', async () => {
    const ctx = await seedPayer()
    await insertAccount(ctx.companyId, ctx.userId, '6110')
    await insertAccount(ctx.companyId, ctx.userId, '2099', false)
    for (const counterAccount of ['6110', '1510', '2099', '1930', '239', null]) {
      expect(await createManualOrder(ctx, { counterAccount }), String(counterAccount)).toMatchObject({
        ok: false,
        code: 'counter_account_invalid',
      })
    }
    // A bank account that is not the paying one is refused too.
    await insertAccount(ctx.companyId, ctx.userId, '1940')
    await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1940', source: 'manual' })
    expect(await createManualOrder(ctx, { counterAccount: '1940' })).toMatchObject({ ok: false, code: 'counter_account_invalid' })
    expect(await count(ctx.companyId)).toBe(0)
    expect((await createManualOrder(ctx, { counterAccount: '2898' })).ok).toBe(true)
  })

  it('refuses a bad amount, payee, name, message or key', async () => {
    const ctx = await seedPayer()
    const refusals: Overrides[] = [
      { amount: 0 },
      { amount: -5 },
      { amount: 0.004 },
      { payeeType: 'iban' },
      { payeeType: 'bankgiro', bankgiro: '5050-1055' },
      { payeeType: 'plusgiro', plusgiro: '1' },
      { clearing: '83' },
      { account: '96345685149634568514' },
      { name: '' },
      { name: 'x'.repeat(71) },
      { reference: ' ' },
      { reference: 'x'.repeat(26) },
      { idempotencyKey: null },
    ]
    for (const overrides of refusals) {
      expect(await createManualOrder(ctx, overrides), JSON.stringify(overrides)).toMatchObject({ ok: false, code: 'invalid_payload' })
    }
    expect(await count(ctx.companyId)).toBe(0)
  })

  it('refuses a sandbox company, even when called directly', async () => {
    const ctx = await seedPayer()
    await getPool().query(
      `INSERT INTO public.company_settings (user_id, company_id, is_sandbox)
       VALUES ($1, $2, true)
       ON CONFLICT (company_id) DO UPDATE SET is_sandbox = true`,
      [ctx.userId, ctx.companyId],
    )
    expect(await createManualOrder(ctx)).toMatchObject({ ok: false, code: 'sandbox' })
    expect(await count(ctx.companyId)).toBe(0)
  })

  it("refuses a viewer, a non-member and any browser session; EXECUTE is the service role's alone", async () => {
    const ctx = await seedPayer()
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: ctx.companyId, userId: viewer, role: 'viewer' })
    await expect(createManualOrder(ctx, { userId: viewer })).rejects.toThrow(/no write role/)
    const stranger = await insertAuthUser()
    await expect(createManualOrder(ctx, { userId: stranger })).rejects.toThrow(/no write role/)

    await expect(
      withUserContext(ctx.userId, (client) =>
        client.query(
          `SELECT public.create_manual_payment_order($1, $2, '{}'::jsonb, 100, '2026-12-15'::date,
             'bankgiro', '50501055', null, null, null, 'Anna', 'Lån', '2393', 'k')`,
          [ctx.companyId, ctx.cashAccountId],
        ),
      ),
    ).rejects.toThrow(/permission denied for function/)

    const { rows } = await getPool().query(
      `SELECT r.rolname, has_function_privilege(r.rolname, p.oid, 'EXECUTE') AS can
         FROM pg_proc p CROSS JOIN pg_roles r
        WHERE p.proname = 'create_manual_payment_order'
          AND p.pronamespace = 'public'::regnamespace
          AND r.rolname IN ('anon', 'authenticated', 'service_role')`,
    )
    expect(rows).toHaveLength(3)
    for (const row of rows) expect([row.rolname, row.can]).toEqual([row.rolname, row.rolname === 'service_role'])
  })

  it("keeps to the company it is called for: an invoicer, another company's member, bank account or chart is refused", async () => {
    const ctx = await seedPayer()
    const other = await seedPayer()
    const invoicer = await insertAuthUser()
    await insertCompanyMember({ companyId: ctx.companyId, userId: invoicer, role: 'invoicer' })
    await expect(createManualOrder(ctx, { userId: invoicer })).rejects.toThrow(/no write role/)
    // The owner of another company acts for nothing here.
    await expect(createManualOrder(ctx, { userId: other.userId })).rejects.toThrow(/no write role/)
    // The money leaves only from the company's own account (the composite FK).
    await expect(createManualOrder({ ...ctx, cashAccountId: other.cashAccountId })).rejects.toThrow(/fk_payment_orders_cash_account/)
    // A counter account only another company's chart holds is no account here.
    await insertAccount(other.companyId, other.userId, '2891')
    expect(await createManualOrder(ctx, { counterAccount: '2891' })).toMatchObject({ ok: false, code: 'counter_account_invalid' })
    expect(await count(ctx.companyId)).toBe(0)
    expect(await count(other.companyId)).toBe(0)
  })
})

describe('what a manual order is (payment_orders_manual_instruction)', () => {
  it('never lets counter_account change, in draft or later', async () => {
    const ctx = await seedPayer()
    const id = (await createManualOrder(ctx)).order!.id as string
    await expect(getPool().query(`UPDATE public.payment_orders SET counter_account = '2898' WHERE id = $1`, [id])).rejects.toThrow(
      /counter_account never changes/,
    )
    await expect(getPool().query(`UPDATE public.payment_orders SET counter_account = NULL WHERE id = $1`, [id])).rejects.toThrow(
      /counter_account never changes/,
    )
    const { rows } = await getPool().query(`SELECT counter_account FROM public.payment_orders WHERE id = $1`, [id])
    expect(rows[0].counter_account).toBe('2393')
  })

  it('refuses a manual row written past the function without a counter account or with an OCR, and a counter account on another purpose', async () => {
    const ctx = await seedPayer()
    const insert = (purpose: string, payeeSource: string, referenceType: string, counterAccount: string | null) =>
      getPool().query(
        `INSERT INTO public.payment_orders (
           company_id, user_id, purpose, status, amount, currency, requested_execution_date, cash_account_id,
           debtor_snapshot, payee_type, payee_bankgiro, payee_name, payee_source, payee_check,
           reference_type, reference, counter_account, idempotency_key)
         VALUES ($1, $2, $3, 'draft', 100, 'SEK', '2026-12-15', $4, $5::jsonb, 'bankgiro', '50501055', 'Anna',
                 $6, 'new', $7, '1655446688087', $8, $9)`,
        [ctx.companyId, ctx.userId, purpose, ctx.cashAccountId, JSON.stringify(DEBTOR), payeeSource, referenceType, counterAccount, randomUUID()],
      )
    await expect(insert('manual', 'manual', 'message', null)).rejects.toThrow(/payment_orders_manual_instruction/)
    await expect(insert('manual', 'manual', 'message', '6110')).rejects.toThrow(/payment_orders_manual_instruction/)
    await expect(insert('manual', 'manual', 'ocr', '2393')).rejects.toThrow(/payment_orders_manual_instruction/)
    await expect(insert('manual', 'skatteverket', 'message', '2393')).rejects.toThrow(/payment_orders_manual_instruction|payment_orders_skattekonto/)
    await expect(insert('skattekonto', 'skatteverket', 'ocr', '2393')).rejects.toThrow(/payment_orders_manual_instruction/)
    await expect(insert('skattekonto', 'manual', 'ocr', null)).rejects.toThrow(/payment_orders_manual_instruction|payment_orders_skattekonto/)
    expect(await count(ctx.companyId)).toBe(0)
  })
})
