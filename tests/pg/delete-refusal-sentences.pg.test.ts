import { describe, expect, it } from 'vitest'
import { foreignKeyRefusal } from '@/lib/errors/foreign-key-refusal'
import { getPool } from './setup'

/**
 * Ratchet for the deletes the database refuses on a salary run, an invoice, a
 * supplier invoice or a bank payment.
 *
 * A RESTRICT or NO ACTION foreign key refuses the delete of the row it points
 * at in the database's own words, which name a constraint and a table.
 * lib/errors/foreign-key-refusal.ts turns each key it knows by name into why
 * the row stays and what the person can do instead. A key it does not know
 * leaves them with a sentence that says neither: fk_payment_orders_salary_run
 * was added beside three mapped keys and nobody noticed.
 *
 * The keys are read out of the catalog, also those of the rows that go with
 * the deleted one (ON DELETE CASCADE), so a migration that adds a key fails
 * here until the key has its sentence, or is listed below with the reason no
 * delete meets it.
 */
const TABLES = ['payment_orders', 'salary_runs', 'invoices', 'supplier_invoices']

const SUPPLIER_INVOICE_ASKS_FIRST =
  'deleteSupplierInvoice (lib/supplier-invoices/manage.ts) reads this table before the delete and refuses with a code and a sentence of its own'

const INVOICE_IS_ISSUED =
  'only a draft without a number is deleted (lib/invoices/delete-draft-invoice.ts), and this row is written about an invoice that has one'

const MET_BY_NO_DELETE: Record<string, string> = {
  // salary_runs
  salary_runs_corrects_run_id_fkey:
    'a correction points at a booked run (lib/salary/correct-run.ts), and only a draft is deleted (lib/salary/delete-run.ts)',
  // supplier_invoices
  accrual_schedules_supplier_invoice_id_fkey: `${SUPPLIER_INVOICE_ASKS_FIRST} (SI_DELETE_HAS_BOOKING)`,
  kontantmetod_cutoff_entries_supplier_invoice_id_fkey: `${SUPPLIER_INVOICE_ASKS_FIRST} (SI_DELETE_HAS_BOOKING)`,
  fk_payment_orders_supplier_invoice: `${SUPPLIER_INVOICE_ASKS_FIRST} (SI_DELETE_HAS_BANK_PAYMENT)`,
  fk_supplier_invoice_provider_handoffs_invoice: `${SUPPLIER_INVOICE_ASKS_FIRST} (SI_DELETE_AT_PAYMENT_PROVIDER)`,
  fk_supplier_payment_batch_items_invoice: `${SUPPLIER_INVOICE_ASKS_FIRST} (SI_DELETE_IN_PAYMENT_BATCH)`,
  // A bank payment points at the payment row, which goes with the invoice.
  payment_orders_supplier_invoice_payment_id_fkey:
    'an invoice with a payment row is refused before the delete (SI_DELETE_HAS_BOOKING, lib/supplier-invoices/manage.ts)',
  // invoices
  accrual_schedules_invoice_id_fkey: INVOICE_IS_ISSUED,
  collection_cases_invoice_id_fkey: INVOICE_IS_ISSUED,
  collection_collected_payments_invoice_id_fkey: INVOICE_IS_ISSUED,
  collection_settlement_lines_invoice_id_fkey: INVOICE_IS_ISSUED,
  invoice_deliveries_invoice_id_fkey: INVOICE_IS_ISSUED,
  invoice_write_offs_invoice_id_fkey: INVOICE_IS_ISSUED,
  kontantmetod_cutoff_entries_invoice_id_fkey: INVOICE_IS_ISSUED,
  peppol_deliveries_invoice_id_fkey: INVOICE_IS_ISSUED,
  rot_rut_payout_request_items_invoice_id_fkey: INVOICE_IS_ISSUED,
}

interface BlockingKey {
  /** The table the delete is started on. */
  deleted: string
  /** The table the key points at: the same one, or one whose rows go with it. */
  parent: string
  child: string
  name: string
}

async function blockingKeys(): Promise<BlockingKey[]> {
  const { rows } = await getPool().query<BlockingKey>(
    `WITH RECURSIVE goes AS (
       SELECT c.oid AS deleted, c.oid AS tbl, ARRAY[c.oid] AS path
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
       UNION ALL
       SELECT goes.deleted, fk.conrelid, goes.path || fk.conrelid
         FROM goes JOIN pg_constraint fk ON fk.contype = 'f' AND fk.confrelid = goes.tbl AND fk.confdeltype = 'c'
        WHERE NOT fk.conrelid = ANY(goes.path)
     )
     SELECT DISTINCT d.relname AS deleted, p.relname AS parent, ch.relname AS child, fk.conname AS name
       FROM goes
       JOIN pg_constraint fk ON fk.contype = 'f' AND fk.confrelid = goes.tbl AND fk.confdeltype IN ('a', 'r')
       JOIN pg_class d ON d.oid = goes.deleted
       JOIN pg_class p ON p.oid = fk.confrelid
       JOIN pg_class ch ON ch.oid = fk.conrelid
      ORDER BY 1, 4`,
    [TABLES],
  )
  return rows
}

/** The Swedish sentence for a delete the key refuses, or null when nobody has written one. */
function sentenceFor(key: BlockingKey): string | null {
  const refusal = foreignKeyRefusal({
    code: '23503',
    message: `update or delete on table "${key.parent}" violates foreign key constraint "${key.name}" on table "${key.child}"`,
  })
  return refusal?.message_sv ?? null
}

describe('deletes the database refuses (pg-real)', () => {
  it('reads the keys out of the catalog', async () => {
    const keys = await blockingKeys()
    // A query that finds nothing would pass the checks below with nothing checked.
    expect(keys).toContainEqual({
      deleted: 'salary_runs',
      parent: 'salary_runs',
      child: 'salary_payment_files',
      name: 'salary_payment_files_salary_run_id_fkey',
    })
    // One that is met through a row that goes with the deleted one.
    expect(keys).toContainEqual({
      deleted: 'supplier_invoices',
      parent: 'supplier_invoice_payments',
      child: 'payment_orders',
      name: 'payment_orders_supplier_invoice_payment_id_fkey',
    })
  })

  it('has a sentence for every key that can refuse the delete, or the reason no delete meets it', async () => {
    const silent = (await blockingKeys())
      .filter((key) => sentenceFor(key) === null && !MET_BY_NO_DELETE[key.name])
      .map(
        (key) =>
          `${key.name} (${key.child}) can refuse the delete of a ${key.deleted} row, and the person is told neither why nor what to do. ` +
          'Add it to MAPPED_REFUSALS in src/lib/errors/foreign-key-refusal.ts, or to MET_BY_NO_DELETE here with the reason.',
      )
    expect(silent).toEqual([])
  })

  it('lists no key that is gone or has a sentence by now', async () => {
    // A stale entry would hide the next real gap behind an old reason.
    const needed = new Set((await blockingKeys()).filter((key) => sentenceFor(key) === null).map((key) => key.name))
    expect(Object.keys(MET_BY_NO_DELETE).filter((name) => !needed.has(name))).toEqual([])
  })
})
