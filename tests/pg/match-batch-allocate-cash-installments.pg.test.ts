import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod, insertPostedJournalEntry } from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

/**
 * Covers 20261229155351_match_batch_allocate_cash_installments: a deposit
 * that pays a whole unbooked kontantmetoden invoice and one installment of
 * another. The installment is an allocation with cash_paid_before, its lines
 * are its share of the sale, and its payment row keeps what it booked.
 *
 *   - 1 400 = 1 000 (800 + 200) + 400 (320 + 80), then the rest, 600 (480 + 120),
 *     beside another invoice; the two records add up to the invoice;
 *   - the last installment's öre on 3740, once;
 *   - without the key a part payment is refused, as before;
 *   - a paid_amount that moved since the lines were worked out, a key that is
 *     no number, a deduction, a company on faktureringsmetoden and more than is
 *     owed are refused, with nothing written;
 *   - the 1510 row of a booked self-billed invoice names the customer's number.
 */

interface RpcResult {
  ok: boolean
  code?: string
  details?: Record<string, unknown>
  journal_entry_id?: string
  allocations?: Array<{ invoice_id?: string; status: string; paid_amount: number; remaining_amount: number }>
}
interface Tenant {
  userId: string
  companyId: string
  customerId: string
  periodId: string
}

async function seedTenant(method: 'cash' | 'accrual'): Promise<Tenant> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const periodId = await insertFiscalPeriod({ userId, companyId, periodStart: '2026-01-01', periodEnd: '2026-12-31' })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, accounting_method) VALUES ($1, $2, $3)`,
    [userId, companyId, method],
  )
  await getPool().query(`SELECT public.seed_chart_of_accounts($1::uuid, 'aktiebolag')`, [companyId])
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class,
        account_group, account_type, normal_balance, plan_type, is_system_account)
     VALUES ($1, $2, '3740', 'Öres- och kronutjämning', 3, '37', 'revenue', 'credit', 'full_bas', false)
     ON CONFLICT DO NOTHING`,
    [userId, companyId],
  )
  const customerId = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country)
     VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
    [customerId, userId, companyId],
  )
  return { userId, companyId, customerId, periodId }
}

/** An unbooked invoice of net + 25 % moms. */
async function insertInvoice(t: Tenant, net: number, vat: number, deduction = 0): Promise<string> {
  const id = randomUUID()
  const total = Math.round((net + vat) * 100) / 100
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date,
        status, currency, subtotal, vat_amount, total, deduction_total, paid_amount, remaining_amount, vat_treatment)
     VALUES ($1, $2, $3, $4, $5, '2026-10-01', '2026-10-31', 'sent', 'SEK', $6, $7, $8, $9, 0, $10, 'standard_25')`,
    [id, t.userId, t.companyId, t.customerId, `F-${id.slice(0, 8)}`, net, vat, total, deduction, Math.round((total - deduction) * 100) / 100],
  )
  return id
}

async function insertIncome(t: Tenant, amount: number): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.transactions (id, user_id, company_id, date, description, amount, currency, category)
     VALUES ($1, $2, $3, '2026-10-28', 'Bankgiro', $4, 'SEK', 'uncategorized')`,
    [id, t.userId, t.companyId, amount],
  )
  return id
}

type Share = Record<string, number>
/** Net credit per account to p_cash_lines rows. */
const rows = (share: Share) =>
  Object.entries(share).map(([account_number, amount]) => ({
    account_number,
    debit_amount: amount < 0 ? -amount : 0,
    credit_amount: amount > 0 ? amount : 0,
  }))

async function call(client: PoolClient, t: Tenant, txId: string, pays: Array<{ id: string; amount: number; before?: unknown; share: Share }>) {
  const allocations = pays.map((p) => ({
    kind: 'customer_invoice',
    invoice_id: p.id,
    amount: p.amount,
    ...('before' in p ? { cash_paid_before: p.before } : {}),
  }))
  const cashLines = Object.fromEntries(pays.map((p) => [p.id, rows(p.share)]))
  const { rows: answer } = await client.query<{ r: RpcResult }>(
    `SELECT public.match_batch_allocate(p_tx_id => $1, p_allocations => $2::jsonb, p_company_id => $3, p_cash_lines => $4::jsonb) AS r`,
    [txId, JSON.stringify(allocations), t.companyId, JSON.stringify(cashLines)],
  )
  return answer[0]!.r
}

async function netOf(client: PoolClient, entryId: string): Promise<Share> {
  const { rows: lines } = await client.query<{ account_number: string; net: string }>(
    `SELECT account_number, SUM(credit_amount - debit_amount)::text AS net
       FROM public.journal_entry_lines WHERE journal_entry_id = $1 GROUP BY account_number`,
    [entryId],
  )
  return Object.fromEntries(lines.map((line) => [line.account_number, Number(line.net)]))
}

async function paymentsOf(client: PoolClient, invoiceId: string) {
  const { rows: payments } = await client.query<{ amount: string; journal_entry_id: string; cash_installment: unknown }>(
    `SELECT amount::text, journal_entry_id, cash_installment FROM public.invoice_payments WHERE invoice_id = $1 ORDER BY amount`,
    [invoiceId],
  )
  return payments.map((p) => ({ ...p, amount: Number(p.amount) }))
}

async function invoiceState(client: PoolClient, id: string) {
  const { rows: found } = await client.query<{ status: string; paid: string; remaining: string }>(
    `SELECT status, paid_amount::text AS paid, remaining_amount::text AS remaining FROM public.invoices WHERE id = $1`,
    [id],
  )
  return { status: found[0]!.status, paid: Number(found[0]!.paid), remaining: Number(found[0]!.remaining) }
}

describe('match_batch_allocate cash_paid_before (kontantmetoden)', () => {
  it('books a part payment beside a whole invoice, then the rest beside another', async () => {
    const t = await seedTenant('cash')
    const [whole, part, next] = [await insertInvoice(t, 800, 200), await insertInvoice(t, 800, 200), await insertInvoice(t, 400, 100)]
    const [first, second] = [await insertIncome(t, 1400), await insertIncome(t, 1100)]

    await withUserContext(t.userId, async (client) => {
      const one = await call(client, t, first, [
        { id: whole, amount: 1000, share: { '3001': 800, '2611': 200 } },
        { id: part, amount: 400, before: 0, share: { '3001': 320, '2611': 80 } },
      ])
      expect(one).toMatchObject({ ok: true })
      expect(await netOf(client, one.journal_entry_id!)).toEqual({ '3001': 1120, '2611': 280, '1930': -1400 })
      expect(await invoiceState(client, whole)).toEqual({ status: 'paid', paid: 1000, remaining: 0 })
      expect(await invoiceState(client, part)).toEqual({ status: 'partially_paid', paid: 400, remaining: 600 })
      // Only the installment leaves a record.
      expect((await paymentsOf(client, whole))[0]!.cash_installment).toBeNull()
      expect(await paymentsOf(client, part)).toEqual([
        {
          amount: 400,
          journal_entry_id: one.journal_entry_id,
          cash_installment: { journal_entry_id: one.journal_entry_id, net_credit: { '3001': 320, '2611': 80 } },
        },
      ])

      const two = await call(client, t, second, [
        { id: part, amount: 600, before: 400, share: { '3001': 480, '2611': 120 } },
        { id: next, amount: 500, share: { '3001': 400, '2611': 100 } },
      ])
      expect(two).toMatchObject({ ok: true })
      expect(await netOf(client, two.journal_entry_id!)).toEqual({ '3001': 880, '2611': 220, '1930': -1100 })
      expect(await invoiceState(client, part)).toEqual({ status: 'paid', paid: 1000, remaining: 0 })
      expect((await paymentsOf(client, part)).map((p) => p.cash_installment)).toEqual([
        { journal_entry_id: one.journal_entry_id, net_credit: { '3001': 320, '2611': 80 } },
        { journal_entry_id: two.journal_entry_id, net_credit: { '3001': 480, '2611': 120 } },
      ])
    })
  })

  it('clears the öre with the last installment, once, without moms', async () => {
    const t = await seedTenant('cash')
    const id = await insertInvoice(t, 799.8, 199.95)
    const [first, second] = [await insertIncome(t, 400), await insertIncome(t, 600)]
    await withUserContext(t.userId, async (client) => {
      expect(await call(client, t, first, [{ id, amount: 400, before: 0, share: { '3001': 320, '2611': 80 } }])).toMatchObject({ ok: true })
      const last = await call(client, t, second, [{ id, amount: 600, before: 400, share: { '3001': 479.8, '2611': 119.95, '3740': 0.25 } }])
      expect(last).toMatchObject({ ok: true })
      expect(await netOf(client, last.journal_entry_id!)).toEqual({ '3001': 479.8, '2611': 119.95, '3740': 0.25, '1930': -600 })
      expect(await invoiceState(client, id)).toEqual({ status: 'paid', paid: 999.75, remaining: 0 })
      expect((await paymentsOf(client, id)).map((p) => p.amount)).toEqual([400, 599.75])
    })
  })

  it('refuses, with nothing written, what an installment may not be', async () => {
    const t = await seedTenant('cash')
    const id = await insertInvoice(t, 800, 200)
    const rot = await insertInvoice(t, 800, 200, 300)
    const txId = await insertIncome(t, 400)
    const share = { '3001': 320, '2611': 80 }
    await withUserContext(t.userId, async (client) => {
      const refuse = async (pays: Parameters<typeof call>[3], expected: Record<string, unknown>) =>
        expect(await call(client, t, txId, pays)).toMatchObject({ ok: false, ...expected })
      // No key: a whole payment, as before.
      await refuse([{ id, amount: 400, share }], { code: 'BATCH_CASH_LINES_INVALID', details: { reason: 'not_an_unbooked_cash_invoice_paid_in_full' } })
      // Worked out from a paid_amount the invoice does not have.
      await refuse([{ id, amount: 400, before: 100, share }], { code: 'BATCH_CASH_INSTALLMENT_CHANGED', details: { cash_paid_before: 100, paid_amount: 0 } })
      for (const before of ['0', null, true, {}]) {
        await refuse([{ id, amount: 400, before, share }], { code: 'BATCH_CASH_LINES_INVALID', details: { reason: 'cash_paid_before' } })
      }
      await refuse([{ id: rot, amount: 400, before: 0, share }], { code: 'BATCH_CASH_LINES_INVALID', details: { reason: 'installment_with_deduction' } })
      // The lines still have to credit the allocation.
      await refuse([{ id, amount: 400, before: 0, share: { '3001': 800, '2611': 200 } }], { code: 'BATCH_CASH_LINES_INVALID', details: { reason: 'unbalanced' } })

      expect(await invoiceState(client, id)).toEqual({ status: 'sent', paid: 0, remaining: 1000 })
      expect(await paymentsOf(client, id)).toEqual([])
      const { rows: tx } = await client.query(`SELECT journal_entry_id FROM public.transactions WHERE id = $1`, [txId])
      expect(tx[0]!.journal_entry_id).toBeNull()
    })

    const more = await insertIncome(t, 1100)
    await withUserContext(t.userId, async (client) => {
      expect(await call(client, t, more, [{ id, amount: 1100, before: 0, share: { '3001': 880, '2611': 220 } }])).toMatchObject({ ok: false, code: 'BATCH_OVERSHOOT' })
    })

    const accrual = await seedTenant('accrual')
    const other = await insertInvoice(accrual, 800, 200)
    const accrualTx = await insertIncome(accrual, 400)
    await withUserContext(accrual.userId, async (client) => {
      expect(await call(client, accrual, accrualTx, [{ id: other, amount: 400, before: 0, share }])).toMatchObject({ ok: false, code: 'BATCH_CASH_LINES_INVALID' })
    })
  })

  it("names a booked self-billed invoice by the customer's number on its 1510 row", async () => {
    const t = await seedTenant('accrual')
    const [id, txId] = [randomUUID(), await insertIncome(t, 1000)]
    const entry = await insertPostedJournalEntry({
      userId: t.userId,
      companyId: t.companyId,
      fiscalPeriodId: t.periodId,
      entryDate: '2026-10-01',
      description: 'Kundfaktura',
      sourceType: 'invoice_created',
      sourceId: id,
      voucherNumber: 1,
      lines: [
        { accountNumber: '1510', debitAmount: 1000, creditAmount: 0 },
        { accountNumber: '3001', debitAmount: 0, creditAmount: 800 },
        { accountNumber: '2611', debitAmount: 0, creditAmount: 200 },
      ],
    })
    await getPool().query(
      `INSERT INTO public.invoices
         (id, user_id, company_id, customer_id, invoice_number, external_invoice_number, is_self_billed, invoice_date, due_date,
          status, currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, journal_entry_id)
       VALUES ($1, $2, $3, $4, NULL, 'S2263', true, '2026-10-01', '2026-10-31', 'sent', 'SEK', 800, 200, 1000, 0, 1000, 'standard_25', $5)`,
      [id, t.userId, t.companyId, t.customerId, entry],
    )
    await withUserContext(t.userId, async (client) => {
      const { rows: answer } = await client.query<{ r: RpcResult }>(
        `SELECT public.match_batch_allocate(p_tx_id => $1, p_allocations => $2::jsonb, p_company_id => $3) AS r`,
        [txId, JSON.stringify([{ kind: 'customer_invoice', invoice_id: id, amount: 1000 }]), t.companyId],
      )
      expect(answer[0]!.r).toMatchObject({ ok: true })
      const { rows: line } = await client.query<{ line_description: string }>(
        `SELECT line_description FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = '1510'`,
        [answer[0]!.r.journal_entry_id],
      )
      expect(line[0]!.line_description).toMatch(/aktura S2263$/)
    })
  })
})
