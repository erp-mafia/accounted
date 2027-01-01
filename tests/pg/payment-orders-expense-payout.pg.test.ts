import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getClient, getPool, withUserContext } from './setup'
import {
  insertAuthUser,
  insertCashAccount,
  insertCompanyMember,
  insertDraftJournalEntry,
  insertPostedBankJournalEntry,
  insertPostedJournalEntry,
  insertTransaction,
  seedCompany,
  bookExpenseClaims,
} from './fixtures'

// pg-real coverage for 20261213235400_payment_orders_expense_payout.sql:
// create_expense_payout_payment_order (the claims' total to the account on the
// employee card, the links and the 'created' event, idempotent replay of the
// same payment only, each refusal, the role and EXECUTE guards), the CHECK
// that pins what such an order is, the freeze of what it pays and of a
// release, the approval refused once a claim is no longer owed, the hold on a
// claim until it is paid (delete, amount, payslip line; let go when the
// payment is cancelled or rejected, never by a debit booked some other way),
// release_expense_payout_claims (owner or admin, executed only, its record
// and event, what it lets go), the read policy on the links,
// expense_claim_bank_payments, and create_expense_payout_batch booking a held
// payment's claims, all of them together, only against the payment's own
// linked debit.

const DEBTOR = { iban: 'SE4550000000058398257466', bic: 'ESSESESS', name: 'Företagskonto', currency: 'SEK', bank_name: 'SEB' }

type CreateResult = { ok: boolean; code?: string; details?: Record<string, unknown>; order?: Record<string, unknown> }
type PayoutResult = { ok: boolean; code?: string; details?: Record<string, unknown>; journal_entry_id?: string; batch_id?: string }

interface Seed {
  companyId: string
  userId: string
  fiscalPeriodId: string
  cashAccountId: string
  annaId: string
  bertilId: string
}

async function insertEmployee(companyId: string, userId: string, first: string, last: string, bank: { clearing: string | null; account: string | null }) {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start,
        clearing_number, bank_account_number)
     VALUES ($1, $2, $3, $4, $5, $6, '0000', '2026-01-01', $7, $8)`,
    [id, companyId, userId, first, last, `enc-${id}`, bank.clearing, bank.account],
  )
  return id
}

async function seed(): Promise<Seed> {
  const ctx = await seedCompany()
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     SELECT $1, $2, n, name, cls, atype, nbal, true
     FROM (VALUES
       ('1930', 'Företagskonto',            1, 'asset',     'debit'),
       ('2820', 'Kortfristiga skulder till anställda', 2, 'liability', 'credit'),
       ('2845', 'Kortfristig skuld, egen', 2, 'liability', 'credit')
     ) AS t(n, name, cls, atype, nbal)`,
    [ctx.userId, ctx.companyId],
  )
  const cashAccountId = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1930', iban: DEBTOR.iban, source: 'enable_banking' })
  const annaId = await insertEmployee(ctx.companyId, ctx.userId, 'Anna', 'Andersson', { clearing: '8327-9', account: '123 456 789-0' })
  const bertilId = await insertEmployee(ctx.companyId, ctx.userId, 'Bertil', 'Berg', { clearing: null, account: null })
  return { ...ctx, cashAccountId, annaId, bertilId }
}

async function insertClaim(
  s: Pick<Seed, 'companyId' | 'userId'>,
  amount: number,
  overrides: Partial<{ employeeId: string | null; status: string; liability: string }> = {},
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.expense_claims
       (id, company_id, user_id, employee_id, claimant_name, description, expense_date, amount_sek, vat_sek,
        expense_account, liability_account, status)
     VALUES ($1, $2, $3, $4, 'Anna Andersson', 'Kvitto', '2026-08-25', $5, 0, '5410', $6, $7)`,
    [id, s.companyId, s.userId, overrides.employeeId === undefined ? null : overrides.employeeId, amount, overrides.liability ?? '2820', overrides.status ?? 'registered'],
  )
  await bookExpenseClaims([id])
  return id
}

// Service-role style call: no JWT claims on the superuser pool, so the
// function takes p_user_id as the actor (the route authenticated the person).
async function create(
  s: Seed,
  claimIds: string[],
  overrides: Partial<{ key: string; reference: string; userId: string; companyId: string }> = {},
): Promise<CreateResult> {
  const { rows } = await getPool().query<{ r: CreateResult }>(
    `SELECT public.create_expense_payout_payment_order($1, $2::uuid[], $3, $4::jsonb, '2026-08-31'::date, $5, $6, $7) AS r`,
    [
      overrides.companyId ?? s.companyId,
      claimIds,
      s.cashAccountId,
      JSON.stringify(DEBTOR),
      overrides.reference ?? 'Utlägg',
      overrides.key ?? randomUUID(),
      overrides.userId ?? s.userId,
    ],
  )
  return rows[0]!.r
}

async function created(s: Seed, claimIds: string[]): Promise<string> {
  const r = await create(s, claimIds)
  expect(r).toMatchObject({ ok: true })
  return r.order!.id as string
}

async function moveOrder(orderId: string, to: 'approved' | 'accepted' | 'executed' | 'cancelled' | 'rejected') {
  const move = (status: string, extra = '') => getPool().query(`UPDATE public.payment_orders SET status = '${status}' ${extra} WHERE id = $1`, [orderId])
  if (to === 'cancelled') return move('cancelled')
  await move('approved')
  if (to === 'approved') return
  await move('submitted', `, provider = 'open_payments', provider_payment_id = 'pay-${orderId.slice(0, 8)}', submitted_at = now()`)
  if (to === 'rejected') return move('rejected')
  await move('accepted')
  if (to === 'executed') await move('executed', ', executed_at = now()')
}

async function payout(s: Seed, claimIds: string[], transactionId: string | null = null): Promise<PayoutResult> {
  // Committed, as the app's call is: the claims and the row are read after it.
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: s.userId, role: 'authenticated' })])
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [s.userId])
    await client.query('SET LOCAL ROLE authenticated')
    const { rows } = await client.query<{ r: PayoutResult }>(
      `SELECT public.create_expense_payout_batch($1, $2::uuid[], '2026-08-31'::date, '1930', NULL, NULL, $3::uuid) AS r`,
      [s.companyId, claimIds, transactionId],
    )
    await client.query('COMMIT')
    return rows[0]!.r
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

const debit = (s: Seed, amount: number) =>
  insertTransaction({ companyId: s.companyId, userId: s.userId, amount: -amount, date: '2026-08-31', cashAccountId: s.cashAccountId })

type ReleaseResult = { ok: boolean; code?: string; payment_order_id?: string; claim_ids?: string[] }

// Service-role style, as the route calls it: the person is p_user_id.
async function release(s: Pick<Seed, 'companyId' | 'userId'>, orderId: string, userId = s.userId): Promise<ReleaseResult> {
  const { rows } = await getPool().query<{ r: ReleaseResult }>(`SELECT public.release_expense_payout_claims($1, $2, $3) AS r`, [
    s.companyId,
    orderId,
    userId,
  ])
  return rows[0]!.r
}

const linkDebit = (orderId: string, transactionId: string) =>
  getPool().query(`UPDATE public.payment_orders SET matched_transaction_id = $2, matched_at = now() WHERE id = $1`, [orderId, transactionId])

// The row booked some other way than the payout (a voucher by hand): a posted
// bank verifikat the row points at.
async function bookByHand(s: Seed, transactionId: string, amount: number) {
  const entryId = await insertPostedBankJournalEntry({
    userId: s.userId,
    companyId: s.companyId,
    fiscalPeriodId: s.fiscalPeriodId,
    entryDate: '2026-08-31',
    voucherNumber: 900,
    transactionId,
    lines: [
      { accountNumber: '2820', debitAmount: amount, creditAmount: 0 },
      { accountNumber: '1930', debitAmount: 0, creditAmount: amount },
    ],
  })
  await getPool().query(`UPDATE public.transactions SET journal_entry_id = $2 WHERE id = $1`, [transactionId, entryId])
}

const bankPayments = (s: Seed, claimIds: string[]) =>
  getPool()
    .query(`SELECT expense_claim_id, payment_order_id, status, claim_ids FROM public.expense_claim_bank_payments($1, $2::uuid[]) ORDER BY expense_claim_id`, [s.companyId, claimIds])
    .then((r) => r.rows)

describe('create_expense_payout_payment_order', () => {
  it("makes one draft of the claims' total to the account on the employee card, with its claims and its event", async () => {
    const s = await seed()
    const a = await insertClaim(s, 500, { employeeId: s.annaId })
    const b = await insertClaim(s, 250.5, { employeeId: s.annaId })

    const orderId = await created(s, [a, b, a])

    const { rows } = await getPool().query(
      `SELECT purpose, status, employee_id, supplier_invoice_id, salary_run_id, amount, currency, requested_execution_date::text AS date,
              payee_type, payee_clearing, payee_account, payee_name, payee_source, payee_check, reference_type, reference,
              counter_account, user_id
         FROM public.payment_orders WHERE id = $1`,
      [orderId],
    )
    expect(rows[0]).toEqual({
      purpose: 'expense_payout',
      status: 'draft',
      employee_id: s.annaId,
      supplier_invoice_id: null,
      salary_run_id: null,
      amount: '750.50',
      currency: 'SEK',
      date: '2026-08-31',
      payee_type: 'bank_account',
      payee_clearing: '83279',
      payee_account: '1234567890',
      payee_name: 'Anna Andersson',
      payee_source: 'employee',
      payee_check: 'unchecked',
      reference_type: 'message',
      reference: 'Utlägg',
      counter_account: null,
      user_id: s.userId,
    })
    const links = await getPool().query(`SELECT expense_claim_id FROM public.payment_order_expense_claims WHERE payment_order_id = $1 ORDER BY expense_claim_id`, [orderId])
    expect(links.rows.map((r) => r.expense_claim_id)).toEqual([a, b].sort())
    const events = await getPool().query(`SELECT event_type, to_status, actor_user_id, detail FROM public.payment_order_events WHERE payment_order_id = $1`, [orderId])
    expect(events.rows).toEqual([
      { event_type: 'created', to_status: 'draft', actor_user_id: s.userId, detail: { purpose: 'expense_payout', claim_ids: expect.arrayContaining([a, b]) } },
    ])
  })

  it('answers a replay with the same draft, and an account paid before as known', async () => {
    const s = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    const key = randomUUID()
    const first = await create(s, [a], { key })
    const again = await create(s, [a], { key })
    expect(again).toMatchObject({ ok: true, order: { id: first.order!.id } })
    // The key names one payment: other claims or another message under it are refused, and the first stands.
    const extra = await insertClaim(s, 50, { employeeId: s.annaId })
    expect(await create(s, [a, extra], { key })).toMatchObject({ ok: false, code: 'idempotency_mismatch', details: { payment_order_id: first.order!.id } })
    expect(await create(s, [a], { key, reference: 'Resa' })).toMatchObject({ ok: false, code: 'idempotency_mismatch' })

    await moveOrder(first.order!.id as string, 'executed')
    const b = await insertClaim(s, 200, { employeeId: s.annaId })
    expect(await create(s, [b])).toMatchObject({ ok: true, order: { payee_check: 'known' } })
  })

  it('refuses what it cannot pay, naming why', async () => {
    const s = await seed()
    const other = await seed()
    const anna = await insertClaim(s, 100, { employeeId: s.annaId })
    const owner = await insertClaim(s, 100, { employeeId: null, liability: '2893' })
    const bertil = await insertClaim(s, 100, { employeeId: s.bertilId })
    const paid = await insertClaim(s, 100, { employeeId: s.annaId })
    expect(await payout(s, [paid])).toMatchObject({ ok: true })
    const elsewhere = await insertClaim(other, 100, { employeeId: other.annaId })

    expect(await create(s, [owner])).toMatchObject({ ok: false, code: 'not_an_employee' })
    expect(await create(s, [anna, bertil])).toMatchObject({ ok: false, code: 'mixed_claimants' })
    expect(await create(s, [paid])).toMatchObject({ ok: false, code: 'claim_not_registered' })
    expect(await create(s, [anna, elsewhere])).toMatchObject({ ok: false, code: 'claims_not_found' })
    expect(await create(s, [bertil])).toMatchObject({ ok: false, code: 'employee_bank_missing' })
    expect(await create(s, [anna], { reference: 'x'.repeat(26) })).toMatchObject({ ok: false, code: 'invalid_payload' })
    expect(await create(s, [])).toMatchObject({ ok: false, code: 'invalid_payload' })

    await created(s, [anna])
    expect(await create(s, [anna])).toMatchObject({ ok: false, code: 'already_in_payment' })
    const { rows } = await getPool().query(`SELECT count(*)::int AS n FROM public.payment_orders WHERE company_id = $1`, [s.companyId])
    expect(rows[0].n).toBe(1)
  })

  it('refuses a claim whose verifikat Ta bort has already reversed', async () => {
    const s = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    await setClaimVerifikat(s, a, 'reversed')
    expect(await create(s, [a])).toMatchObject({ ok: false, code: 'claims_not_found', details: { claim_id: a } })
  })

  it('refuses a claim on a payslip line', async () => {
    const s = await seed()
    const a = await insertClaim(s, 300, { employeeId: s.annaId })
    await insertPayslipLine(s, a)
    expect(await create(s, [a])).toMatchObject({ ok: false, code: 'on_payslip', details: { claim_id: a } })
  })

  it('refuses a person with no write role, and a session cannot call it at all', async () => {
    const s = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: s.companyId, userId: viewer, role: 'viewer' })
    await expect(create(s, [a], { userId: viewer })).rejects.toMatchObject({ code: '42501' })

    await expect(
      withUserContext(s.userId, (client) =>
        client.query(`SELECT public.create_expense_payout_payment_order($1, $2::uuid[], $3, '{}'::jsonb, '2026-08-31'::date, 'Utlägg', 'k')`, [
          s.companyId,
          [a],
          s.cashAccountId,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' })
  })
})

describe('an expense_payout order', () => {
  it('pays only what its claims hold: no edit of amount, payee or message, from the draft on', async () => {
    const s = await seed()
    const orderId = await created(s, [await insertClaim(s, 100, { employeeId: s.annaId })])
    for (const set of [`amount = 1`, `payee_account = '1'`, `payee_name = 'Någon annan'`, `reference = 'Annat'`]) {
      await expect(getPool().query(`UPDATE public.payment_orders SET ${set} WHERE id = $1`, [orderId])).rejects.toMatchObject({ code: '23514' })
    }
  })

  it('is an employee payment to a domestic account and nothing else', async () => {
    const s = await seed()
    const orderId = await created(s, [await insertClaim(s, 100, { employeeId: s.annaId })])
    // Inserted beside the function: a copy of a valid draft whose payee
    // source alone is not the employee card breaks this CHECK, and only this one.
    await expect(
      getPool().query(
        `INSERT INTO public.payment_orders
           (company_id, user_id, purpose, employee_id, status, amount, currency, requested_execution_date, cash_account_id, debtor_snapshot,
            payee_type, payee_clearing, payee_account, payee_name, payee_source, payee_check, reference_type, reference, idempotency_key)
         SELECT company_id, user_id, purpose, employee_id, status, amount, currency, requested_execution_date, cash_account_id, debtor_snapshot,
                payee_type, payee_clearing, payee_account, payee_name, 'invoice', payee_check, reference_type, reference, 'copy'
           FROM public.payment_orders WHERE id = $1`,
        [orderId],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'payment_orders_expense_payout_instruction' })
  })

  it('is not approved once a claim it pays is no longer owed: Ta bort reversed its verifikat', async () => {
    const s = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    const orderId = await created(s, [a])
    await setClaimVerifikat(s, a, 'reversed')
    await expect(getPool().query(`UPDATE public.payment_orders SET status = 'approved' WHERE id = $1`, [orderId])).rejects.toMatchObject({
      code: '23514',
      hint: 'expense_payout_claim_gone',
    })
    // A posted verifikat is no obstacle.
    const b = await insertClaim(s, 100, { employeeId: s.annaId })
    const other = await created(s, [b])
    await setClaimVerifikat(s, b, 'posted')
    await moveOrder(other, 'approved')
  })

  it("is neither approved nor sent for signing once a claim's verifikat is corrected to credit the bank: the company paid the purchase", async () => {
    const s = await seed()
    const draft = await insertClaim(s, 100, { employeeId: s.annaId })
    const draftOrder = await created(s, [draft])
    const approved = await insertClaim(s, 200, { employeeId: s.annaId })
    const approvedOrder = await created(s, [approved])
    await moveOrder(approvedOrder, 'approved')
    for (const [claim, amount, voucherNumber] of [[draft, 100, 910], [approved, 200, 911]] as const) {
      const entry = await insertPostedJournalEntry({
        ...s,
        voucherNumber,
        lines: [
          { accountNumber: '5410', debitAmount: amount, creditAmount: 0 },
          { accountNumber: '1930', debitAmount: 0, creditAmount: amount },
        ],
      })
      await getPool().query(`UPDATE public.expense_claims SET journal_entry_id = $2 WHERE id = $1`, [claim, entry])
    }
    const gone = { code: '23514', hint: 'expense_payout_claim_gone' }
    await expect(getPool().query(`UPDATE public.payment_orders SET status = 'approved' WHERE id = $1`, [draftOrder])).rejects.toMatchObject(gone)
    await expect(
      getPool().query(`UPDATE public.payment_orders SET status = 'submitted', provider = 'open_payments', provider_payment_id = 'pay-own', submitted_at = now() WHERE id = $1`, [approvedOrder]),
    ).rejects.toMatchObject(gone)
    // The way out: the payment is cancelled.
    await moveOrder(draftOrder, 'cancelled')
  })

  it('is released only once the bank has paid it, and a release is final', async () => {
    const s = await seed()
    const orderId = await created(s, [await insertClaim(s, 100, { employeeId: s.annaId })])
    await expect(
      getPool().query(`UPDATE public.payment_orders SET expense_claims_released_at = now() WHERE id = $1`, [orderId]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'payment_orders_expense_claims_release' })
    await moveOrder(orderId, 'executed')
    expect(await release(s, orderId)).toMatchObject({ ok: true })
    await expect(
      getPool().query(`UPDATE public.payment_orders SET expense_claims_released_at = NULL WHERE id = $1`, [orderId]),
    ).rejects.toMatchObject({ code: '23514' })
  })
})

describe('a claim in a live bank payment is held', () => {
  it('is not deleted and its amount does not change; its description may', async () => {
    const s = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    await created(s, [a])

    await expect(getPool().query(`DELETE FROM public.expense_claims WHERE id = $1`, [a])).rejects.toMatchObject({ code: '23514' })
    await expect(getPool().query(`UPDATE public.expense_claims SET amount_sek = 90 WHERE id = $1`, [a])).rejects.toMatchObject({ code: '23514' })
    await expect(getPool().query(`UPDATE public.expense_claims SET employee_id = NULL WHERE id = $1`, [a])).rejects.toMatchObject({ code: '23514' })
    await getPool().query(`UPDATE public.expense_claims SET description = 'Kabel' WHERE id = $1`, [a])
  })

  it('is not put on a payslip', async () => {
    const s = await seed()
    const a = await insertClaim(s, 300, { employeeId: s.annaId })
    await created(s, [a])
    await expect(insertPayslipLine(s, a)).rejects.toMatchObject({ code: '23514' })
  })

  it('is let go when the payment is cancelled', async () => {
    const s = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    const orderId = await created(s, [a])
    await moveOrder(orderId, 'cancelled')

    expect(await create(s, [a])).toMatchObject({ ok: true })
    await moveOrder((await getPool().query(`SELECT id FROM public.payment_orders WHERE company_id = $1 AND status = 'draft'`, [s.companyId])).rows[0].id, 'cancelled')
    await getPool().query(`DELETE FROM public.expense_claims WHERE id = $1`, [a])
  })

  it('is let go when the bank rejects the payment', async () => {
    const s = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    await moveOrder(await created(s, [a]), 'rejected')
    expect(await bankPayments(s, [a])).toEqual([])
    await getPool().query(`UPDATE public.expense_claims SET amount_sek = 90 WHERE id = $1`, [a])
  })

  it('stays held once the bank has paid, also when its debit is booked some other way: the claim is never paid twice', async () => {
    const s = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    const orderId = await created(s, [a])
    const tx = await debit(s, 100)
    await moveOrder(orderId, 'executed')
    await expect(getPool().query(`DELETE FROM public.expense_claims WHERE id = $1`, [a])).rejects.toMatchObject({ code: '23514' })

    await linkDebit(orderId, tx)
    await bookByHand(s, tx, 100)

    expect(await bankPayments(s, [a])).toHaveLength(1)
    await expect(getPool().query(`UPDATE public.expense_claims SET amount_sek = 90 WHERE id = $1`, [a])).rejects.toMatchObject({
      code: '23514',
      hint: 'expense_claim_in_bank_payment',
    })
    await expect(insertPayslipLine(s, a)).rejects.toMatchObject({ code: '23514' })
    expect(await payout(s, [a])).toMatchObject({ ok: false, code: 'IN_BANK_PAYMENT' })
    expect(await payout(s, [a], await debit(s, 100))).toMatchObject({ ok: false, code: 'IN_BANK_PAYMENT' })
  })

  it('names each claim with every claim of its payment, for members of the company alone', async () => {
    const s = await seed()
    const other = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    const b = await insertClaim(s, 200, { employeeId: s.annaId })
    const free = await insertClaim(s, 300, { employeeId: s.annaId })
    const orderId = await created(s, [a, b])
    const both = [a, b].sort()

    expect(await bankPayments(s, [a, free])).toEqual([{ expense_claim_id: a, payment_order_id: orderId, status: 'draft', claim_ids: both }])
    const read = (userId: string) =>
      withUserContext(userId, async (client) =>
        (await client.query(`SELECT expense_claim_id FROM public.expense_claim_bank_payments($1, $2::uuid[])`, [s.companyId, [a, b]])).rows.length,
      )
    expect(await read(s.userId)).toBe(2)
    expect(await read(other.userId)).toBe(0)
  })

  it("is readable by the company's members alone", async () => {
    const s = await seed()
    const other = await seed()
    const orderId = await created(s, [await insertClaim(s, 100, { employeeId: s.annaId })])
    const read = (userId: string) =>
      withUserContext(userId, async (client) => (await client.query(`SELECT payment_order_id FROM public.payment_order_expense_claims WHERE payment_order_id = $1`, [orderId])).rows.length)
    expect(await read(s.userId)).toBe(1)
    expect(await read(other.userId)).toBe(0)
    await expect(
      withUserContext(s.userId, (client) =>
        client.query(`INSERT INTO public.payment_order_expense_claims (payment_order_id, expense_claim_id, company_id) VALUES ($1, $2, $3)`, [orderId, randomUUID(), s.companyId]),
      ),
    ).rejects.toMatchObject({ code: '42501' })
  })
})

describe('create_expense_payout_batch with a claim in a bank payment', () => {
  it('refuses a payout with no bank row, and any row before the bank has taken the payment', async () => {
    const s = await seed()
    const a = await insertClaim(s, 750.5, { employeeId: s.annaId })
    const orderId = await created(s, [a])
    const tx = await debit(s, 750.5)

    expect(await payout(s, [a])).toMatchObject({ ok: false, code: 'IN_BANK_PAYMENT', details: { claim_id: a, payment_order_id: orderId, payment_order_status: 'draft' } })
    await moveOrder(orderId, 'approved')
    expect(await payout(s, [a], tx)).toMatchObject({ ok: false, code: 'IN_BANK_PAYMENT', details: { payment_order_status: 'approved' } })
  })

  it("books the claims paid against the payment's own debit once linked, and refuses another row", async () => {
    const s = await seed()
    const a = await insertClaim(s, 500, { employeeId: s.annaId })
    const b = await insertClaim(s, 250.5, { employeeId: s.annaId })
    const orderId = await created(s, [a, b])
    const own = await debit(s, 750.5)
    const another = await debit(s, 750.5)
    await moveOrder(orderId, 'executed')
    await getPool().query(`UPDATE public.payment_orders SET matched_transaction_id = $2, matched_at = now() WHERE id = $1`, [orderId, own])

    expect(await payout(s, [a, b], another)).toMatchObject({ ok: false, code: 'IN_BANK_PAYMENT' })
    expect(await payout(s, [a, b])).toMatchObject({ ok: false, code: 'IN_BANK_PAYMENT' })
    // Part of the payment against its whole debit would leave the rest held
    // with its row taken.
    expect(await payout(s, [a], own)).toMatchObject({ ok: false, code: 'IN_BANK_PAYMENT' })

    const booked = await payout(s, [a, b], own)
    expect(booked).toMatchObject({ ok: true })
    const claims = await getPool().query(`SELECT status FROM public.expense_claims WHERE id = ANY($1::uuid[])`, [[a, b]])
    expect(claims.rows.map((r) => r.status)).toEqual(['paid', 'paid'])
    const row = await getPool().query(`SELECT journal_entry_id FROM public.transactions WHERE id = $1`, [own])
    expect(row.rows[0].journal_entry_id).toBe(booked.journal_entry_id)
  })

  it('holds the claims for its own debit again once the storno of that booking has made them unpaid', async () => {
    const s = await seed()
    const a = await insertClaim(s, 500, { employeeId: s.annaId })
    const orderId = await created(s, [a])
    const own = await debit(s, 500)
    await moveOrder(orderId, 'executed')
    await linkDebit(orderId, own)
    const booked = await payout(s, [a], own)
    expect(booked).toMatchObject({ ok: true })

    // What the storno leaves: the verifikat reversed, the bank row free, the claims reopened.
    await getPool().query(`UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1`, [booked.journal_entry_id])
    await getPool().query(`UPDATE public.transactions SET journal_entry_id = NULL WHERE id = $1`, [own])
    const { rows } = await getPool().query(`SELECT public.reopen_expense_payout_claims($1, $2) AS n`, [s.companyId, booked.batch_id])
    expect(rows[0].n).toBe(1)

    // The bank has sent the money: no other payout pays the claim a second time.
    expect(await payout(s, [a])).toMatchObject({ ok: false, code: 'IN_BANK_PAYMENT' })
    expect(await payout(s, [a], await debit(s, 500))).toMatchObject({ ok: false, code: 'IN_BANK_PAYMENT' })
    expect(await payout(s, [a], own)).toMatchObject({ ok: true })
  })

  it('pays claims owed on two debt accounts in one payment, and its debit books each account (#3547)', async () => {
    const s = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    const moved = await insertClaim(s, 399, { employeeId: s.annaId, liability: '2845' })
    const orderId = await created(s, [a, moved])
    const own = await debit(s, 499)
    await moveOrder(orderId, 'executed')
    await linkDebit(orderId, own)

    const booked = await payout(s, [a, moved], own)
    expect(booked).toMatchObject({ ok: true })
    const { rows } = await getPool().query(
      `SELECT account_number, debit_amount::float AS debit, credit_amount::float AS credit
         FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY sort_order`,
      [booked.journal_entry_id],
    )
    expect(rows).toEqual([
      { account_number: '2820', debit: 100, credit: 0 },
      { account_number: '2845', debit: 399, credit: 0 },
      { account_number: '1930', debit: 0, credit: 499 },
    ])
  })

  it('books against no row while no debit is linked: a row of the same total may be another payment', async () => {
    const s = await seed()
    const a = await insertClaim(s, 120, { employeeId: s.annaId })
    const orderId = await created(s, [a])
    await moveOrder(orderId, 'accepted')
    expect(await payout(s, [a], await debit(s, 120))).toMatchObject({ ok: false, code: 'IN_BANK_PAYMENT', details: { payment_order_status: 'accepted' } })
    await getPool().query(`UPDATE public.payment_orders SET status = 'executed', executed_at = now() WHERE id = $1`, [orderId])
    expect(await payout(s, [a], await debit(s, 120))).toMatchObject({ ok: false, code: 'IN_BANK_PAYMENT', details: { payment_order_status: 'executed' } })
  })

  it('leaves a claim in no payment as it was', async () => {
    const s = await seed()
    const a = await insertClaim(s, 80, { employeeId: s.annaId })
    expect(await payout(s, [a])).toMatchObject({ ok: true })
  })
})

describe('release_expense_payout_claims', () => {
  it('lets an executed payment\'s unpaid claims go, for an owner, with who and when on the order and an event', async () => {
    const s = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    const b = await insertClaim(s, 50, { employeeId: s.annaId })
    const orderId = await created(s, [a, b])
    await moveOrder(orderId, 'executed')

    const released = await release(s, orderId)
    expect(released).toEqual({ ok: true, payment_order_id: orderId, claim_ids: [a, b].sort() })
    const { rows } = await getPool().query(
      `SELECT expense_claims_released_at IS NOT NULL AS released, expense_claims_released_by AS by FROM public.payment_orders WHERE id = $1`,
      [orderId],
    )
    expect(rows[0]).toEqual({ released: true, by: s.userId })
    const events = await getPool().query(
      `SELECT from_status, to_status, actor_user_id, detail FROM public.payment_order_events WHERE payment_order_id = $1 AND event_type = 'claims_released'`,
      [orderId],
    )
    expect(events.rows).toEqual([
      { from_status: 'executed', to_status: 'executed', actor_user_id: s.userId, detail: { claim_ids: [a, b].sort(), matched_transaction_id: null } },
    ])

    // Owed like any other claim again: listed as in no payment, paid another way, or removed.
    expect(await bankPayments(s, [a, b])).toEqual([])
    expect(await payout(s, [a])).toMatchObject({ ok: true })
    await getPool().query(`DELETE FROM public.expense_claims WHERE id = $1`, [b])
    expect(await release(s, orderId)).toMatchObject({ ok: false, code: 'already_released' })
  })

  it('refuses a payment the bank has not paid, one whose claims its debit booked, and another company\'s', async () => {
    const s = await seed()
    const other = await seed()
    const a = await insertClaim(s, 100, { employeeId: s.annaId })
    const orderId = await created(s, [a])
    await moveOrder(orderId, 'accepted')
    expect(await release(s, orderId)).toMatchObject({ ok: false, code: 'not_executed' })

    const b = await insertClaim(s, 80, { employeeId: s.annaId })
    const paidId = await created(s, [b])
    const own = await debit(s, 80)
    await moveOrder(paidId, 'executed')
    await linkDebit(paidId, own)
    expect(await payout(s, [b], own)).toMatchObject({ ok: true })
    expect(await release(s, paidId)).toMatchObject({ ok: false, code: 'nothing_held' })

    expect(await release({ companyId: other.companyId, userId: other.userId }, paidId)).toMatchObject({ ok: false, code: 'not_found' })
  })

  it('is an owner\'s or admin\'s alone, and a session cannot call it', async () => {
    const s = await seed()
    const orderId = await created(s, [await insertClaim(s, 100, { employeeId: s.annaId })])
    await moveOrder(orderId, 'executed')
    for (const role of ['member', 'viewer'] as const) {
      const person = await insertAuthUser()
      await insertCompanyMember({ companyId: s.companyId, userId: person, role })
      await expect(release(s, orderId, person)).rejects.toMatchObject({ code: '42501' })
    }
    const admin = await insertAuthUser()
    await insertCompanyMember({ companyId: s.companyId, userId: admin, role: 'admin' })
    await expect(
      withUserContext(admin, (client) => client.query(`SELECT public.release_expense_payout_claims($1, $2)`, [s.companyId, orderId])),
    ).rejects.toMatchObject({ code: '42501' })
    expect(await release(s, orderId, admin)).toMatchObject({ ok: true })
  })
})

// The claim's verifikat, in the state Ta bort leaves it in mid-way
// ('reversed') or as registered ('posted').
async function setClaimVerifikat(s: Seed, claimId: string, status: 'posted' | 'reversed') {
  const entryId =
    status === 'posted'
      ? await insertPostedJournalEntry({
          userId: s.userId,
          companyId: s.companyId,
          fiscalPeriodId: s.fiscalPeriodId,
          entryDate: '2026-08-25',
          voucherNumber: 950,
          sourceType: 'expense_claim',
          sourceId: claimId,
          lines: [
            { accountNumber: '1930', debitAmount: 100, creditAmount: 0 },
            { accountNumber: '2820', debitAmount: 0, creditAmount: 100 },
          ],
        })
      : await insertDraftJournalEntry({
          userId: s.userId,
          companyId: s.companyId,
          fiscalPeriodId: s.fiscalPeriodId,
          entryDate: '2026-08-25',
          status: 'reversed',
          voucherNumber: 951,
          sourceType: 'expense_claim',
          sourceId: claimId,
        })
  await getPool().query(`UPDATE public.expense_claims SET journal_entry_id = $2 WHERE id = $1`, [claimId, entryId])
}

async function insertPayslipLine(s: Seed, claimId: string) {
  const runId = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date, status)
     VALUES ($1, $2, $3, 2026, 8, '2026-08-25', 'draft')`,
    [runId, s.companyId, s.userId],
  )
  const { rows: sre } = await getPool().query<{ id: string }>(
    `INSERT INTO public.salary_run_employees
       (salary_run_id, employee_id, company_id, employment_degree, monthly_salary, salary_type)
     VALUES ($1, $2, $3, 100, 30000, 'monthly') RETURNING id`,
    [runId, s.annaId, s.companyId],
  )
  await getPool().query(
    `INSERT INTO public.salary_line_items
       (salary_run_employee_id, company_id, item_type, description, amount,
        is_taxable, is_avgift_basis, is_vacation_basis, account_number, source_expense_claim_id)
     VALUES ($1, $2, 'expense_reimbursement', 'Utlägg: Kvitto', 300, false, false, false, '2820', $3)`,
    [sre[0]!.id, s.companyId, claimId],
  )
}
