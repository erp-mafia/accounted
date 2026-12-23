/**
 * pg-real tests for 20261223104500_ar_ledger_reads_open_invoices:
 * get_ar_ledger_invoices returns what the body before it returned, and its
 * live read goes to the open invoices, not through every paid one.
 *
 *   - The oracle: the previous body, taken from its own migration, beside the
 *     current one on a generated register: invoices in every status, credit
 *     notes in every status a credit note can have, against open, paid and
 *     credited originals, ROT/RUT invoices, payments, write-offs and their
 *     annulments, invoices without a customer, other document types, and
 *     another company's credit notes that name this company's invoices. Live
 *     and as of three dates, for everyone and per customer, as the database
 *     owner and as the company's own user. The paid invoices of the live read
 *     are also held against the rule itself, worked out here.
 *   - The work: rows read from invoices, as the user, in a company with three
 *     thousand paid invoices and a handful of open ones.
 *
 * The rows are written with triggers off, in a transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { seedCompany } from './fixtures'
import type { PlanNode } from './nested-plans'
import { getPool } from './setup'

const PREVIOUS = join(process.cwd(), 'supabase/migrations/20261204001500_partial_credit_notes.sql')
const OPEN = ['sent', 'overdue', 'partially_paid']

type Body = 'get_ar_ledger_invoices' | 'get_ar_ledger_invoices_previous'

interface Invoice {
  id: string
  company_id: string
  number: string
  customer_id: string | null
  document_type: string
  status: string
  invoice_date: string
  total: number
  paid_amount: number
  deduction_total: number
  /** The invoice this credit note credits. */
  credits: string | null
}

let client: PoolClient
let user: string
let company: string

/** The previous body under another name, for this transaction only. */
function previousBody(): string {
  const sql = readFileSync(PREVIOUS, 'utf8')
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION public.get_ar_ledger_invoices(')
  return sql.slice(start, sql.indexOf('$$;', start) + 3)
    .replace('FUNCTION public.get_ar_ledger_invoices(', 'FUNCTION public.get_ar_ledger_invoices_previous(')
}

/** A repeatable random source (mulberry32). */
function random(seed: number) {
  let a = seed
  const next = () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const below = (n: number) => Math.floor(next() * n)
  return { below, chance: (p: number) => next() < p, pick: <T>(of: readonly T[]): T => of[below(of.length)] }
}

const day = (n: number) => new Date(Date.UTC(2025, 0, 1 + n)).toISOString().slice(0, 10)

async function insertInvoices(invoices: Invoice[]): Promise<void> {
  await client.query(
    `INSERT INTO public.invoices(id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, currency, subtotal,
       vat_amount, total, vat_treatment, vat_rate, status, paid_amount, paid_at, deduction_total, document_type, credited_invoice_id)
     SELECT r.id, $1, r.company_id, r.customer_id, r.number, r.invoice_date, r.invoice_date + 30, 'SEK', r.total, 0, r.total,
       'standard_25', 25, r.status, r.paid_amount, CASE WHEN r.status = 'paid' THEN r.invoice_date + 20 END, r.deduction_total,
       r.document_type, r.credits
     FROM jsonb_to_recordset($2::jsonb) r(id uuid, company_id uuid, number text, customer_id uuid, document_type text, status text,
       invoice_date date, total numeric, paid_amount numeric, deduction_total numeric, credits uuid)`,
    [user, JSON.stringify(invoices)])
}

/** Runs `fn` in the open transaction as the company's own user, under row level security. */
async function asUser<T>(fn: () => Promise<T>): Promise<T> {
  await client.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`,
    [JSON.stringify({ sub: user, role: 'authenticated' }), user])
  await client.query('SET LOCAL ROLE authenticated')
  const result = await fn()
  await client.query('RESET ROLE')
  return result
}

/** The function's json as the database prints it: order and every field count. */
async function ledger(body: Body, asOf: string | null = null, customer: string | null = null): Promise<string> {
  const { rows } = await client.query<{ ledger: string }>(
    `SELECT public.${body}($1, $2, $3)::text AS ledger`, [company, asOf, customer])
  return rows[0].ledger
}

beforeEach(async () => {
  const seeded = await seedCompany()
  user = seeded.userId
  company = seeded.companyId
  client = await getPool().connect()
  await client.query('BEGIN')
  await client.query('SET LOCAL session_replication_role = replica')
  await client.query(previousBody())
  await client.query('GRANT EXECUTE ON FUNCTION public.get_ar_ledger_invoices_previous(uuid, date, uuid) TO authenticated')
})
afterEach(async () => {
  await client.query('ROLLBACK').catch(() => {})
  client.release()
})

describe('get_ar_ledger_invoices reads the open invoices', () => {
  it('returns what the previous body returned on a generated register', async () => {
    const r = random(20261223)
    const other = (await seedCompany()).companyId
    const customers = Array.from({ length: 12 }, () => randomUUID())
    await client.query(
      `INSERT INTO public.customers(id, user_id, company_id, name, customer_type)
       SELECT c.id, $1, $2, 'Kund ' || c.n, 'swedish_business' FROM unnest($3::uuid[]) WITH ORDINALITY c(id, n)`,
      [user, company, customers])

    const invoices: Invoice[] = []
    for (let i = 0; i < 700; i++) {
      const total = 100 + r.below(9000)
      const invoice: Invoice = {
        id: randomUUID(), company_id: company, number: String(i + 1), customer_id: r.chance(0.05) ? null : r.pick(customers),
        document_type: r.chance(0.92) ? 'invoice' : r.pick(['proforma', 'delivery_note']),
        status: r.pick(['paid', 'paid', 'paid', 'paid', 'sent', 'overdue', 'partially_paid', 'credited', 'cancelled', 'draft', 'written_off']),
        invoice_date: day(r.below(700)), total, paid_amount: 0, deduction_total: r.chance(0.1) ? Math.floor(total * 0.3) : 0, credits: null,
      }
      if (i > 50 && r.chance(0.35)) {
        const original = r.pick(invoices)
        Object.assign(invoice, {
          credits: original.id, customer_id: original.customer_id, total: -total, deduction_total: 0,
          status: r.pick(['sent', 'sent', 'overdue', 'credited', 'cancelled', 'draft', 'written_off']),
        })
      }
      if (invoice.status === 'paid') invoice.paid_amount = r.chance(0.8) ? total : r.below(total)
      invoices.push(invoice)
    }
    // Another company's open credit notes name invoices of this one: they say nothing about them.
    const foreign = Array.from({ length: 60 }, (_, i): Invoice => ({
      id: randomUUID(), company_id: other, number: `F${i}`, customer_id: null, document_type: 'invoice', status: 'sent',
      invoice_date: day(r.below(700)), total: -500, paid_amount: 0, deduction_total: 0, credits: r.pick(invoices).id,
    }))
    await insertInvoices([...invoices, ...foreign])

    const paid = invoices.filter((i) => i.status === 'paid')
    await client.query(
      `INSERT INTO public.invoice_payments(user_id, company_id, invoice_id, payment_date, amount, currency)
       SELECT $1, $2, p.id, p.date, p.amount, 'SEK' FROM jsonb_to_recordset($3::jsonb) p(id uuid, date date, amount numeric)`,
      [user, company, JSON.stringify(paid.filter(() => r.chance(0.7)).map((i) => ({ id: i.id, date: day(r.below(700)), amount: i.paid_amount })))])
    const writeOffs = invoices.filter((i) => i.status === 'written_off')
      .map((i) => ({ id: randomUUID(), annulment: randomUUID(), invoice: i.id, date: day(r.below(700)), annulled: r.chance(0.3) }))
    await client.query(
      `INSERT INTO public.invoice_write_offs(id, company_id, invoice_id, kind, entry_date, amount, net_amount, reason,
         evidence_document_id, journal_entry_id, reverses_id)
       SELECT w.id, $1, w.invoice, 'confirmed', w.date, 100, 100, 'Konkurs', gen_random_uuid(), NULL, NULL
       FROM jsonb_to_recordset($2::jsonb) w(id uuid, invoice uuid, date date)
       UNION ALL
       SELECT w.annulment, $1, w.invoice, 'annulled', w.date + 60, 100, 100, 'Betald', NULL, gen_random_uuid(), w.id
       FROM jsonb_to_recordset($2::jsonb) w(id uuid, annulment uuid, invoice uuid, date date, annulled boolean) WHERE w.annulled`,
      [company, JSON.stringify(writeOffs)])

    for (const asOf of [null, '2025-06-30', '2026-01-31', '2026-12-31']) {
      for (const customer of [null, ...customers]) {
        const expected = await ledger('get_ar_ledger_invoices_previous', asOf, customer)
        const asked = `${asOf ?? 'live'}, ${customer ?? 'every customer'}`
        expect(await ledger('get_ar_ledger_invoices', asOf, customer), `${asked}, owner`).toBe(expected)
        const [userExpected, userNow] = await asUser(async () => [
          await ledger('get_ar_ledger_invoices_previous', asOf, customer), await ledger('get_ar_ledger_invoices', asOf, customer)])
        expect(userNow, `${asked}, user`).toBe(expected)
        expect(userExpected).toBe(expected)
      }
    }

    // The rule: a paid invoice without a deduction is in the live ledger exactly when an open credit note stands against it.
    const plain = (i: { status: string; deduction_total: number | string }) => i.status === 'paid' && Number(i.deduction_total) === 0
    const credited = new Set(invoices.filter((c) => c.credits && c.document_type === 'invoice' && OPEN.includes(c.status)).map((c) => c.credits))
    const kept = paid.filter((i) => plain(i) && i.document_type === 'invoice' && credited.has(i.id)).map((i) => i.id)
    const live = JSON.parse(await ledger('get_ar_ledger_invoices')) as Array<{ id: string; status: string; deduction_total: number }>
    expect(live.filter(plain).map((i) => i.id).sort()).toEqual(kept.sort())
    expect(kept.length).toBeGreaterThan(20)
    expect(paid.filter((i) => plain(i) && !credited.has(i.id)).length).toBeGreaterThan(20)
  }, 60_000)

  it('reads the open invoices and not the paid ones', async () => {
    const invoice = (n: number, status: string, credits: string | null = null): Invoice => ({
      id: randomUUID(), company_id: company, number: String(n), customer_id: null, document_type: 'invoice', status,
      invoice_date: day(n % 365), total: credits ? -100 : 1000, paid_amount: status === 'paid' ? 1000 : 0, deduction_total: 0, credits,
    })
    const paid = Array.from({ length: 3000 }, (_, i) => invoice(i + 1, 'paid'))
    const open = [invoice(3001, 'sent'), invoice(3002, 'overdue'), invoice(3003, 'sent', paid[0].id)]
    await insertInvoices([...paid, ...open])
    await client.query('ANALYZE public.invoices')
    for (const setting of ['enable_seqscan = off', 'auto_explain.log_min_duration = 0', 'auto_explain.log_nested_statements = on',
      'auto_explain.log_analyze = on', 'auto_explain.log_format = json', 'auto_explain.log_level = notice']) {
      await client.query(`SET LOCAL ${setting}`)
    }

    // Rows the population's scan (`invoices i`) reads, kept or not.
    type Measured = PlanNode & { Alias?: string; 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number }
    const read = (node: Measured): number =>
      (node['Relation Name'] === 'invoices' && node.Alias === 'i'
        ? ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 0) : 0)
        + (node.Plans ?? []).reduce((sum, child) => sum + read(child as Measured), 0)
    const rowsRead = async (body: Body) => {
      const notices: string[] = []
      const onNotice = (notice: { message?: string }) => { if (notice.message?.includes('{')) notices.push(notice.message) }
      client.on('notice', onNotice)
      try {
        const rows = JSON.parse(await asUser(() => ledger(body))) as Array<{ id: string }>
        expect(rows.map((i) => i.id).sort()).toEqual([paid[0], ...open].map((i) => i.id).sort())
      } finally {
        client.off('notice', onNotice)
      }
      return notices.reduce((sum, n) => sum + read((JSON.parse(n.slice(n.indexOf('{'))) as { Plan: Measured }).Plan), 0)
    }

    // The previous body is measured too: the way of measuring sees the fault.
    expect(await rowsRead('get_ar_ledger_invoices_previous')).toBeGreaterThan(paid.length)
    expect(await rowsRead('get_ar_ledger_invoices')).toBeLessThan(20)
  })
})
