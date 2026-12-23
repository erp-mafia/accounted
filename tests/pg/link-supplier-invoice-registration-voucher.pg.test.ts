/**
 * link_supplier_invoice_registration_voucher on real Postgres: "Koppla till
 * verifikat" on a supplier invoice, one transaction.
 *
 * What only the database can show: the link, the header and the rows change
 * together, nothing is written to the journal, a verifikat is taken once also
 * when two invoices ask for it at the same moment, and a session reaches only
 * its own companies (SECURITY INVOKER: the row policies and the writer-role
 * trigger decide, as for Bokför).
 */
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, insertPostedJournalEntry, seedCompany } from './fixtures'
import { getPool, withUserContext } from './setup'

type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }

interface Seed {
  userId: string
  companyId: string
  supplierId: string
  voucherId: string
}

const STATUSES = ['registered', 'approved', 'overdue']
const ROWS = [
  { description: 'Telefoni', amount: 800, account_number: '6212', dimensions: { '6': 'P1' } },
  { description: 'Moms', amount: 200, account_number: '2641', dimensions: {} },
]

async function seed(): Promise<Seed> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.suppliers (user_id, company_id, name, supplier_type, default_currency)
     VALUES ($1, $2, 'Leverantören AB', 'swedish_business', 'SEK') RETURNING id::text AS id`,
    [userId, companyId],
  )
  const voucherId = await insertPostedJournalEntry({
    userId,
    companyId,
    fiscalPeriodId,
    voucherNumber: 1,
    description: 'Leverantörsfaktura 7781',
    lines: [
      { accountNumber: '6212', debitAmount: 800, creditAmount: 0 },
      { accountNumber: '2641', debitAmount: 200, creditAmount: 0 },
      { accountNumber: '2440', debitAmount: 0, creditAmount: 1000 },
    ],
  })
  return { userId, companyId, supplierId: rows[0]!.id, voucherId }
}

/** An unbooked invoice of 1 000 kr with one row of its own on another account. */
async function unbookedInvoice(s: Seed, number: string, arrivalNumber: number): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.supplier_invoices
       (user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, status,
        currency, subtotal, vat_amount, total, remaining_amount, vat_treatment, reverse_charge)
     VALUES ($1, $2, $3, $4, $5, '2026-06-01', '2026-07-01', 'registered', 'SEK', 900, 100, 1000, 1000, 'reduced_12', false)
     RETURNING id::text AS id`,
    [s.userId, s.companyId, s.supplierId, arrivalNumber, number],
  )
  await getPool().query(
    `INSERT INTO public.supplier_invoice_items (supplier_invoice_id, sort_order, description, quantity, unit, unit_price, line_total, account_number, vat_rate, vat_amount)
     VALUES ($1, 0, 'Egen rad', 1, 'st', 900, 900, '5410', 0.12, 100)`,
    [rows[0]!.id],
  )
  return rows[0]!.id
}

async function link(
  db: Queryable,
  s: Pick<Seed, 'companyId' | 'voucherId'>,
  invoiceId: string,
  overrides: { total?: number; statuses?: string[] } = {},
): Promise<unknown> {
  const { rows } = await db.query(
    `SELECT public.link_supplier_invoice_registration_voucher($1, $2, $3, $4, $5, 800, 200, 'standard_25', '{"6":"P1"}'::jsonb, $6::jsonb) AS refusal`,
    [s.companyId, invoiceId, s.voucherId, overrides.total ?? 1000, overrides.statuses ?? STATUSES, JSON.stringify(ROWS)],
  )
  return rows[0]!.refusal
}

async function stateOf(db: Queryable, invoiceId: string) {
  const { rows } = await db.query(
    `SELECT registration_journal_entry_id::text AS entry, subtotal::float8, subtotal_sek::float8, vat_amount::float8, vat_amount_sek::float8,
            total::float8, vat_treatment, default_dimensions
       FROM public.supplier_invoices WHERE id = $1`,
    [invoiceId],
  )
  const { rows: items } = await db.query(
    `SELECT sort_order, description, line_total::float8, account_number, vat_rate::float8, vat_amount::float8, dimensions
       FROM public.supplier_invoice_items WHERE supplier_invoice_id = $1 ORDER BY sort_order`,
    [invoiceId],
  )
  return { ...rows[0]!, items }
}

describe('link_supplier_invoice_registration_voucher', () => {
  it("links the invoice and replaces its rows and amounts with the verifikat's, and leaves the journal alone", async () => {
    const s = await seed()
    const invoiceId = await unbookedInvoice(s, '7781', 1)
    const journal = () =>
      getPool().query(
        `SELECT e.id, e.status, e.updated_at, count(l.id)::int AS lines FROM public.journal_entries e
           LEFT JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id WHERE e.company_id = $1 GROUP BY e.id`,
        [s.companyId],
      )
    const before = (await journal()).rows

    expect(await link(getPool(), s, invoiceId)).toBeNull()
    expect(await stateOf(getPool(), invoiceId)).toEqual({
      entry: s.voucherId,
      subtotal: 800,
      subtotal_sek: 800,
      vat_amount: 200,
      vat_amount_sek: 200,
      total: 1000,
      vat_treatment: 'standard_25',
      default_dimensions: { '6': 'P1' },
      items: [
        { sort_order: 0, description: 'Telefoni', line_total: 800, account_number: '6212', vat_rate: 0, vat_amount: 0, dimensions: { '6': 'P1' } },
        { sort_order: 1, description: 'Moms', line_total: 200, account_number: '2641', vat_rate: 0, vat_amount: 0, dimensions: {} },
      ],
    })
    expect((await journal()).rows).toEqual(before)
  })

  it('refuses an invoice booked, changed or paid since it was read, and changes nothing', async () => {
    const s = await seed()
    const invoiceId = await unbookedInvoice(s, '7781', 1)
    const before = await stateOf(getPool(), invoiceId)
    expect(await link(getPool(), s, invoiceId, { total: 999 })).toBe('SI_BOOK_CONFLICT')
    expect(await link(getPool(), s, invoiceId, { statuses: ['approved'] })).toBe('SI_BOOK_CONFLICT')
    expect(await stateOf(getPool(), invoiceId)).toEqual(before)

    expect(await link(getPool(), s, invoiceId)).toBeNull()
    const other = await insertPostedJournalEntry({
      userId: s.userId,
      companyId: s.companyId,
      fiscalPeriodId: (await getPool().query(`SELECT fiscal_period_id FROM public.journal_entries WHERE id = $1`, [s.voucherId])).rows[0].fiscal_period_id,
      voucherNumber: 2,
    })
    expect(await link(getPool(), { ...s, voucherId: other }, invoiceId)).toBe('SI_BOOK_CONFLICT')
    expect(await stateOf(getPool(), invoiceId)).toMatchObject({ entry: s.voucherId })
  })

  it("refuses another company's verifikat as one that is not posted here", async () => {
    const s = await seed()
    const elsewhere = await seed()
    const invoiceId = await unbookedInvoice(s, '7781', 1)
    expect(await link(getPool(), { ...s, voucherId: elsewhere.voucherId }, invoiceId)).toBe('SI_REGISTER_VOUCHER_NOT_POSTED')
  })

  it('gives a verifikat to one of two invoices that ask for it at the same moment', async () => {
    const s = await seed()
    const [first, second] = [await unbookedInvoice(s, '7781', 1), await unbookedInvoice(s, '7782', 2)]
    const [a, b] = [await getPool().connect(), await getPool().connect()]
    try {
      await a.query('BEGIN')
      await b.query('BEGIN')
      expect(await link(a, s, first)).toBeNull()
      // b waits for the lock on the verifikat until a has committed.
      const waiting = link(b, s, second)
      await a.query('COMMIT')
      expect(await waiting).toBe('SI_REGISTER_VOUCHER_TAKEN')
      await b.query('COMMIT')
    } finally {
      await a.query('ROLLBACK').catch(() => {})
      await b.query('ROLLBACK').catch(() => {})
      a.release()
      b.release()
    }
    expect(await stateOf(getPool(), second)).toMatchObject({ entry: null, items: [{ account_number: '5410' }] })
  })

  it('lets a member who may write link, and nobody else', async () => {
    const s = await seed()
    const invoiceId = await unbookedInvoice(s, '7781', 1)
    await withUserContext(s.userId, async (client) => {
      expect(await link(client, s, invoiceId)).toBeNull()
      expect(await stateOf(client, invoiceId)).toMatchObject({ entry: s.voucherId, items: [{ account_number: '6212' }, { account_number: '2641' }] })
    })

    const outsider = await insertAuthUser()
    await withUserContext(outsider, async (client) => {
      expect(await link(client, s, invoiceId)).toBe('SI_REGISTER_VOUCHER_NOT_POSTED')
    })

    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId: s.companyId, userId: viewer, role: 'viewer' })
    await withUserContext(viewer, async (client) => {
      const outcome = await link(client, s, invoiceId).catch((error: Error) => error)
      expect(outcome).not.toBeNull()
    })
    expect(await stateOf(getPool(), invoiceId)).toMatchObject({ entry: null, items: [{ account_number: '5410' }] })
  })

  it('is not open to anon', async () => {
    const { rows } = await getPool().query(
      `SELECT has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated
         FROM pg_proc p WHERE p.proname = 'link_supplier_invoice_registration_voucher'`,
    )
    expect(rows).toEqual([{ anon: false, authenticated: true }])
  })
})
