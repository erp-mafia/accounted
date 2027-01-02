/**
 * pg-real tests for 20261228112000_commit_supplier_credit_setoff.sql and
 * 20270101160135_supplier_credit_setoff_holds_what_was_read.sql: a
 * supplier's credit set off against its invoices is posted and settled in one
 * transaction, or not at all.
 *
 * What only real Postgres can prove here:
 *   - the draft gets its number, the credit and every invoice are settled
 *     with their share and a payment row each;
 *   - an invoice that cannot be settled any more takes everything with it:
 *     the draft stays a draft, no number is drawn, the credit is untouched,
 *     and the answer names the invoice;
 *   - a set-off that would leave something else than its caller read takes
 *     everything with it too, although the amount fits;
 *   - a verifikat that would keep an unsettled part, or that uses no credit
 *     up, is not posted;
 *   - only a payment draft that names no invoice can be posted through it;
 *   - a member may, a viewer and another company's user may not.
 *
 * All amounts are synthetic.
 */
import { randomUUID } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, insertDraftJournalEntry, seedCompany, setActiveCompany } from './fixtures'
import { getPool, withUserContext } from './setup'

type Company = Awaited<ReturnType<typeof seedCompany>>
type Link = [invoiceId: string, amount: number, remainingAfter?: number]

let company: Company
let supplierId: string
let arrival = 0

beforeEach(async () => {
  company = await seedCompany()
  supplierId = randomUUID()
  await getPool().query(`INSERT INTO public.company_settings (user_id, company_id, accounting_method) VALUES ($1, $2, 'accrual')`, [
    company.userId,
    company.companyId,
  ])
  await getPool().query(
    `INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type, country, default_payment_terms, default_currency)
     VALUES ($1, $2, $3, 'Leverantör AB', 'swedish_business', 'SE', 30, 'SEK')`,
    [supplierId, company.userId, company.companyId],
  )
})

/** A supplier invoice of `total`; below zero it is the supplier's credit. */
async function invoice(total: number, status = 'registered'): Promise<string> {
  const id = randomUUID()
  arrival += 1
  await getPool().query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, received_date,
        status, currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, reverse_charge, is_credit_note)
     VALUES ($1, $2, $3, $4, $5, $6, '2026-05-01', '2099-05-31', '2026-05-01',
             $7, 'SEK', $8::numeric, 0, $8::numeric, CASE WHEN $7 = 'paid' THEN $8::numeric ELSE 0 END, CASE WHEN $7 = 'paid' THEN 0 ELSE $8::numeric END,
             'standard_25', false, false)`,
    [id, company.userId, company.companyId, supplierId, arrival, `LF-${id.slice(0, 8)}`, status, total],
  )
  return id
}

/** The set-off's draft: 2440 debited per invoice, credited for the credit (or the bank, as a plain payment is). */
async function draft(debits: number[], options: { sourceType?: string; sourceId?: string; creditAccount?: string } = {}): Promise<string> {
  const id = await insertDraftJournalEntry({
    userId: company.userId,
    companyId: company.companyId,
    fiscalPeriodId: company.fiscalPeriodId,
    entryDate: '2026-06-01',
    sourceType: options.sourceType ?? 'supplier_invoice_paid',
    sourceId: options.sourceId ?? null,
  })
  const lines: [string, number, number][] = [
    ...debits.map((amount): [string, number, number] => ['2440', amount, 0]),
    [options.creditAccount ?? '2440', 0, debits.reduce((sum, amount) => sum + amount, 0)],
  ]
  for (const [index, [account, debit, credit]] of lines.entries()) {
    await getPool().query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order)
       VALUES ($1, $2, $3, $4, 'SEK', $5)`,
      [id, account, debit, credit, index],
    )
  }
  return id
}

const COMMIT = `SELECT public.commit_supplier_credit_setoff($1, $2, $3, $4) AS answer`
const args = (entryId: string, links: Link[]) => [
  company.companyId,
  company.userId,
  entryId,
  JSON.stringify(links.map(([supplier_invoice_id, amount, remaining_after]) => ({ supplier_invoice_id, amount, remaining_after }))),
]

async function commit(entryId: string, links: Link[]): Promise<Record<string, unknown>> {
  const { rows } = await getPool().query<{ answer: Record<string, unknown> }>(COMMIT, args(entryId, links))
  return rows[0]!.answer
}

async function invoices(ids: string[]) {
  const { rows } = await getPool().query<{ id: string; status: string; paid: number; remaining: number }>(
    `SELECT id, status, paid_amount::float AS paid, remaining_amount::float AS remaining FROM public.supplier_invoices WHERE id = ANY($1)`,
    [ids],
  )
  return ids.map((id) => {
    const row = rows.find((r) => r.id === id)!
    return [row.status, row.paid, row.remaining]
  })
}

/** What the attempt left: the entry, its payment rows, and the numbers drawn in the company. */
async function written(entryId: string) {
  const { rows } = await getPool().query(
    `SELECT e.status, e.voucher_number,
            (SELECT count(*)::int FROM public.supplier_invoice_payments p WHERE p.journal_entry_id = e.id) AS payments,
            (SELECT coalesce(sum(s.last_number), 0)::int FROM public.voucher_sequences s WHERE s.company_id = e.company_id) AS numbers
       FROM public.journal_entries e WHERE e.id = $1`,
    [entryId],
  )
  return rows[0]
}
const NOTHING = { status: 'draft', voucher_number: 0, payments: 0, numbers: 0 }

describe('commit_supplier_credit_setoff', () => {
  it('posts the verifikat and settles the credit and each invoice with its share', async () => {
    const [credit, first, second] = [await invoice(-500), await invoice(1250), await invoice(80)]
    const entry = await draft([400, 80])
    expect(await commit(entry, [[credit, 480], [first, 400], [second, 80]])).toEqual({ ok: true, voucher_number: 1 })
    expect(await invoices([credit, first, second])).toEqual([
      ['partially_paid', -480, -20],
      ['partially_paid', 400, 850],
      ['paid', 80, 0],
    ])
    expect(await written(entry)).toEqual({ status: 'posted', voucher_number: 1, payments: 3, numbers: 1 })
  })

  it('writes nothing when one invoice was paid meanwhile, and names it', async () => {
    const [credit, open, paid] = [await invoice(-500), await invoice(300), await invoice(200, 'paid')]
    const entry = await draft([300, 200])
    expect(await commit(entry, [[credit, 500], [open, 300], [paid, 200]])).toMatchObject({
      ok: false,
      code: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID',
      supplier_invoice_id: paid,
    })
    expect(await invoices([credit, open])).toEqual([
      ['registered', 0, -500],
      ['registered', 0, 300],
    ])
    expect(await written(entry)).toEqual(NOTHING)
  })

  it('writes nothing when the credit or an invoice is left with something else than the caller read, although the amount fits', async () => {
    const [credit, open] = [await invoice(-1250), await invoice(12500)]
    const [first, twin, third] = [await draft([500]), await draft([500]), await draft([500])]
    const read: Link[] = [[credit, 500, -750], [open, 500, 12000]]
    expect(await commit(first, read)).toMatchObject({ ok: true })
    const left = [
      ['partially_paid', -500, -750],
      ['partially_paid', 500, 12000],
    ]
    expect(await invoices([credit, open])).toEqual(left)

    expect(await commit(twin, read)).toMatchObject({ ok: false, code: 'SETOFF_REMAINING_CHANGED', supplier_invoice_id: credit })
    expect(await commit(third, [[credit, 500, -250], [open, 500, 12000]])).toMatchObject({ ok: false, code: 'SETOFF_REMAINING_CHANGED', supplier_invoice_id: open })
    // One öre is a change too.
    expect(await commit(third, [[credit, 500, -249.99], [open, 500, 11500]])).toMatchObject({ ok: false, code: 'SETOFF_REMAINING_CHANGED', supplier_invoice_id: credit })
    expect(await invoices([credit, open])).toEqual(left)
    for (const entry of [twin, third]) expect(await written(entry)).toEqual({ ...NOTHING, numbers: 1 })

    expect(await commit(third, [[credit, 500, -250], [open, 500, 11500]])).toMatchObject({ ok: true })
  })

  it('leaves of an old remainder that ends in half an öre what bookCreditSetoff says it does', async () => {
    const [credit, open] = [await invoice(-100.005), await invoice(200.005)]
    expect(await commit(await draft([50]), [[credit, 50, -50.01], [open, 50, 150.01]])).toMatchObject({ ok: true })
    expect(await invoices([credit, open])).toEqual([
      ['partially_paid', -50, -50.01],
      ['partially_paid', 50, 150.01],
    ])
  })

  it('writes nothing when a part of the verifikat would settle nothing', async () => {
    const [credit, first] = [await invoice(-500), await invoice(1250)]
    const entry = await draft([500])
    await expect(commit(entry, [[credit, 500], [first, 400]])).rejects.toMatchObject({ code: '23514' })
    await expect(commit(entry, [[credit, 500]])).rejects.toMatchObject({ code: '22023' })
    expect(await invoices([credit, first])).toEqual([
      ['registered', 0, -500],
      ['registered', 0, 1250],
    ])
    expect(await written(entry)).toEqual(NOTHING)
  })

  it('writes nothing for a payment that uses no credit up', async () => {
    const [first, second] = [await invoice(300), await invoice(200)]
    const entry = await draft([300, 200], { creditAccount: '1930' })
    await expect(commit(entry, [[first, 300], [second, 200]])).rejects.toMatchObject({ code: '23514' })
    expect(await invoices([first, second])).toEqual([
      ['registered', 0, 300],
      ['registered', 0, 200],
    ])
    expect(await written(entry)).toEqual(NOTHING)
  })

  it('posts only a payment draft that names no invoice', async () => {
    const [credit, first] = [await invoice(-500), await invoice(500)]
    for (const options of [{ sourceType: 'manual' }, { sourceId: first }]) {
      const entry = await draft([500], options)
      await expect(commit(entry, [[credit, 500], [first, 500]])).rejects.toMatchObject({ code: '22023' })
      expect(await written(entry)).toEqual(NOTHING)
    }
  })

  it("takes a member's booking, never a viewer's or another company's", async () => {
    const [credit, first] = [await invoice(-500), await invoice(500)]
    const entry = await draft([500])
    const links: Link[] = [[credit, 500], [first, 500]]
    const [member, viewer] = [await insertAuthUser(), await insertAuthUser()]
    await insertCompanyMember({ companyId: company.companyId, userId: member, role: 'member' })
    await insertCompanyMember({ companyId: company.companyId, userId: viewer, role: 'viewer' })
    const outsider = (await seedCompany()).userId
    for (const userId of [member, viewer]) await setActiveCompany(userId, company.companyId)
    for (const userId of [viewer, outsider]) {
      await withUserContext(userId, async (client) => {
        await expect(client.query(COMMIT, args(entry, links))).rejects.toThrow()
      })
    }
    expect(await written(entry)).toEqual(NOTHING)
    await withUserContext(member, async (client) => {
      const { rows } = await client.query(COMMIT, args(entry, links))
      expect(rows[0].answer).toEqual({ ok: true, voucher_number: 1 })
    })
    const { rows } = await getPool().query(
      `SELECT has_function_privilege('anon', 'public.commit_supplier_credit_setoff(uuid, uuid, uuid, jsonb, text, text, text)', 'EXECUTE') AS anon`,
    )
    expect(rows).toEqual([{ anon: false }])
  })
})
