/**
 * Migrations 20270101120900 and 20270101120915.
 *
 * invoices.credit_open_at_import is what the previous system still had open on
 * an imported credit note. The credit notes imported before the column existed
 * say it only in their note, and the second migration reads it from there: the
 * sentence is written by the import itself (mapSalesInvoice), and so it is
 * here. It runs as it stands, in a transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mapSalesInvoice } from '@/extensions/general/arcim-migration/lib/entity-mapper'
import { mapVismaToSalesInvoice } from '@/lib/providers/visma/mapper'
import { CURRENCIES } from '@/types'
import { insertCompany, seedCompany } from './fixtures'
import { getClient, getPool } from './setup'

const FILL = readFileSync(
  resolve(__dirname, '../../supabase/migrations/20270101120915_fill_invoice_credit_open_at_import.sql'),
  'utf8',
)

/** The row the import writes for a Visma credit note of 50 000 with `open` left on it. */
function imported(open: number, currency = 'SEK') {
  const own = currency === 'SEK' ? {} : { TotalAmountInvoiceCurrency: -50000, RemainingAmountInvoiceCurrency: -open }
  return mapSalesInvoice(mapVismaToSalesInvoice({
    Id: 'v-cn', InvoiceNumber: '57', InvoiceDate: '2026-03-07', DueDate: '2026-04-06', CurrencyCode: currency,
    IsCreditInvoice: true, TotalAmount: -50000, TotalVatAmount: -10000, RemainingAmount: -open, PaymentStatus: 1,
    InvoiceCustomerName: 'Kund AB', Rows: [], ...own,
  }), 'user', 'company', 'customer').invoice
}

interface Row { notes: string | null; status?: string; total?: number; currency?: string; credit_open_at_import?: number | null; linked?: boolean }

/**
 * Each row's amount after the fill, run twice, and whether anything else on it
 * moved. A `linked` row points at an invoice of the same amount, as
 * linkCreditNote leaves it. With `archived` the company was replaced by a migration reset, whose
 * trigger refuses every write to its rows.
 */
async function filled(rows: Row[], { archived = false } = {}): Promise<Array<number | null>> {
  const { userId, companyId } = await seedCompany()
  const replacementId = archived ? await insertCompany({ createdBy: userId }) : null
  const client = await getClient()
  try {
    await client.query('BEGIN')
    const customerId = randomUUID()
    await client.query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
       VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
      [customerId, userId, companyId],
    )
    const ids: string[] = []
    for (const row of rows) {
      const id = randomUUID()
      ids.push(id)
      const total = row.total ?? -50000
      const originalId = row.linked ? randomUUID() : null
      if (originalId) {
        await client.query(
          `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status,
             currency, subtotal, vat_amount, total, vat_treatment, paid_amount, remaining_amount)
           VALUES ($1, $2, $3, $4, $5, '2026-03-01', '2026-03-31', 'credited', $6, $7, 0, $7, 'standard_25', 0, 0)`,
          [originalId, userId, companyId, customerId, `F-${ids.length}`, row.currency ?? 'SEK', -total],
        )
      }
      await client.query(
        `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status,
           currency, subtotal, vat_amount, total, vat_treatment, paid_amount, remaining_amount, notes, credit_open_at_import,
           credited_invoice_id)
         VALUES ($1, $2, $3, $4, $5, '2026-03-07', '2026-04-06', $6, $7, $8, 0, $8, 'standard_25', 0, 0, $9, $10, $11)`,
        [id, userId, companyId, customerId, `K-${ids.length}`, row.status ?? 'credited', row.currency ?? 'SEK', total,
          row.notes, row.credit_open_at_import ?? null, originalId],
      )
    }
    if (replacementId) {
      await client.query(
        `INSERT INTO public.company_migration_resets (source_company_id, replacement_company_id, reason, confirmation_snapshot, source_counts)
         VALUES ($1, $2, 'owner confirmed archive and replace for the test', '{}', '{}')`,
        [companyId, replacementId],
      )
    }
    const read = async () => (await client.query<{ id: string; amount: string | null; rest: unknown }>(
      `SELECT id, credit_open_at_import AS amount, to_jsonb(i) - 'credit_open_at_import' - 'updated_at' AS rest
         FROM public.invoices i WHERE company_id = $1`,
      [companyId],
    )).rows
    const before = new Map((await read()).map((r) => [r.id, r.rest]))
    await client.query(FILL)
    await client.query(FILL)
    const after = new Map((await read()).map((r) => [r.id, r]))
    for (const id of ids) expect(after.get(id)!.rest).toEqual(before.get(id))
    return ids.map((id) => (after.get(id)!.amount === null ? null : Number(after.get(id)!.amount)))
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
}

describe('invoices.credit_open_at_import', () => {
  it('fills the amount the import wrote in the note, and nothing else on the row', async () => {
    const amounts = [7, 500, 4500, 1234.5, 0.75, 12345.67, 50000]
    const rows = amounts.map((open) => ({ notes: imported(open).notes as string }))
    expect(await filled(rows)).toEqual(amounts)
    // The same amount the import now writes beside the note.
    expect(amounts.map((open) => imported(open).credit_open_at_import)).toEqual(amounts)
  })

  it('reads an amount in every currency an invoice can have', async () => {
    expect(await filled(CURRENCIES.map((currency) => (
      { notes: imported(1250.5, currency).notes as string, currency }
    )))).toEqual(CURRENCIES.map(() => 1250.5))
  })

  it('leaves an amount stated in another currency than the credit note alone', async () => {
    const sentence = 'Öppet belopp i källsystemet vid importen: 4 500'
    expect(await filled([
      { notes: `${sentence} USD.` },
      { notes: `${sentence} €.` },
      { notes: `${sentence} kr.`, currency: 'EUR' },
      { notes: `${sentence} US$.`, currency: 'NOK' },
      { notes: `${sentence} kronor.` },
    ])).toEqual([null, null, null, null, null])
  })

  // Linking an imported credit note to its invoice moves it from credited to
  // sent (linkCreditNote). What was open at the import is the same.
  it('fills a credit note that has been linked to its invoice since the import', async () => {
    const note = imported(4500).notes as string
    expect(await filled([
      { notes: note, status: 'sent', linked: true },
      { notes: note, status: 'cancelled', linked: true },
      { notes: note, status: 'draft', linked: true },
    ])).toEqual([4500, null, null])
  })

  it('leaves every other row alone', async () => {
    const note = imported(4500).notes as string
    expect(await filled([
      { notes: null },
      // Nothing was open: the note has no such sentence.
      { notes: imported(0).notes as string },
      // An ordinary invoice, and a credit note that is neither credited nor linked now.
      { notes: note, total: 50000 },
      { notes: note, status: 'sent' },
      // More than the credit note itself can not be open on it.
      { notes: note, total: -4000 },
      // Reworded by a person.
      { notes: 'Öppet belopp i källsystemet vid importen: ca 4 000 kr.' },
      // Written by an import that knows the column.
      { notes: note, credit_open_at_import: 100 },
    ])).toEqual([null, null, null, null, null, null, 100])
  })

  // Read in part, the first two would say 4 and 4 500.
  it('never reads part of a sentence a person has changed', async () => {
    const sentence = 'Öppet belopp i källsystemet vid importen:'
    expect(await filled([
      { notes: `${sentence} 4 500,123 kr.` },
      { notes: `${sentence} 4 500 kr minus 1 000 kr.` },
      { notes: `${sentence} 4 500 kr` },
      { notes: `${sentence} 4500 kr.` },
    ])).toEqual([null, null, null, null])
  })

  it('reads the sentence when a person has written more after it', async () => {
    const note = imported(4500).notes as string
    expect(await filled([
      { notes: `${note} Återbetald i april.` },
      { notes: `${note}\nÅterbetald i april.` },
      { notes: `${note}\nÅterbetald.` },
    ])).toEqual([4500, 4500, 4500])
  })

  // One refused row would stop the migration, and every migration after it.
  it('passes by a company archived by a migration reset', async () => {
    expect(await filled([{ notes: imported(4500).notes as string }], { archived: true })).toEqual([null])
  })

  it.each([0, -200])('refuses %i: null is what says nothing was open', async (amount) => {
    const { userId, companyId } = await seedCompany()
    await expect(getPool().query(
      `INSERT INTO public.invoices (user_id, company_id, invoice_date, due_date, status, currency, subtotal, vat_amount, total,
         vat_treatment, credit_open_at_import)
       VALUES ($1, $2, '2026-03-07', '2026-04-06', 'credited', 'SEK', -1000, 0, -1000, 'standard_25', $3)`,
      [userId, companyId, amount],
    )).rejects.toThrow(/invoices_credit_open_at_import_positive/)
  })
})
