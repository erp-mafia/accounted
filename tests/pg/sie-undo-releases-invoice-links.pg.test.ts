/**
 * pg-real tests for 20261119020000_sie_undo_releases_invoice_links: an undone
 * SIE import releases the invoices booked on its verifikat (crm#2010).
 *   - a plain undo clears invoices.journal_entry_id and the supplier
 *     invoice's registration_journal_entry_id and payment_journal_entry_id
 *     where they name a verifikat the undo reversed, and changes nothing
 *     else on the invoice;
 *   - a replacement (replace_sie_import_job) keeps them: its successor
 *     brings the same verifikat back, and the link moves to the live copy.
 * And for 20261210022616_sie_replacement_takes_over_invoice_links: the
 * successor takes them over when it completes, each to its own copy of the
 * same verifikat, so a later plain undo of the successor releases them. A
 * link stays where it was when the new file books that verifikat otherwise,
 * when something already names the copy, or when a payment row names the
 * reversed verifikat too.
 *
 * Everything runs in one transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool } from '@/tests/pg/setup'

let client: PoolClient
let company: string
let actor: string
let period: string
let worker: string
let job: string
let accounts: string[]
let invoice: string
let supplierInvoice: string
let supplier: string

/** The job manifest; `actorLabel` seals the user who submitted the file, as sie-jobs.ts does. */
function manifest(filename = 'synthetic-2024.se', actorLabel?: string) {
  return JSON.stringify({
    input: { filename, options: {}, mappings: [], fiscalYear: { start: '2024-01-01', end: '2024-12-31' } },
    file_storage_path: filename,
    ...(actorLabel ? { commit_actor: { type: 'user', label: actorLabel } } : {}),
  })
}

async function asServiceRole() {
  await client.query(`SELECT set_config('request.jwt.claims','{"role":"service_role"}',true)`)
  await client.query(`SELECT set_config('request.jwt.claim.role','service_role',true)`)
  await client.query('SET LOCAL ROLE service_role')
}

async function claim(id: string): Promise<number> {
  const { rows } = await client.query('SELECT j.* FROM public.claim_sie_import_job($1,$2) j', [worker, id])
  expect(rows[0].id).toBe(id)
  return rows[0].job_attempt
}

async function undoChunk(id: string, attempt: number): Promise<{ reversed: number; done: boolean }> {
  return (await client.query('SELECT public.undo_sie_import_chunk($1,$2,$3,$4) AS r', [company, id, worker, attempt])).rows[0].r
}

/** What a file books for its two vouchers, A1 and A2: by default 100 kr each, on 2024-03-04 and 2024-06-30. */
interface FileContent {
  amounts?: number[]
  dates?: string[]
}

function vouchers(id: string, content: FileContent = {}) {
  const amounts = content.amounts ?? [100, 100]
  return (content.dates ?? ['2024-03-04', '2024-06-30']).map((date, ordinal) => ({
    sourceId: `A${ordinal + 1}`, sourceOrdinal: ordinal, sieImportId: id, series: 'A', date,
    description: 'Synthetic voucher', sourceSeries: 'A', sourceNumber: ordinal + 1, sourceType: 'import', lines: [
      { account_number: '1930', account_id: accounts[0], debit_amount: amounts[ordinal], credit_amount: 0, dimensions: {} },
      { account_number: '3001', account_id: accounts[1], debit_amount: 0, credit_amount: amounts[ordinal], dimensions: {} },
    ],
  }))
}

/** Claim, write and complete a queued import; `beforeComplete` runs once its verifikat are written. */
async function runImport(id: string, jobManifest: string, content?: FileContent, beforeComplete?: () => Promise<void>) {
  const attempt = await claim(id)
  await client.query('SELECT public.save_sie_import_chunk($1,$2,$3,$4,$5,$6,$7)',
    [company, id, worker, attempt, 'vouchers', 0, JSON.stringify(vouchers(id, content))])
  await client.query('SELECT public.seal_sie_import_preparation($1,$2,$3,$4,$5,$6)',
    [company, id, worker, attempt, jobManifest, 1])
  await client.query('SELECT public.import_sie_chunk($1,$2,$3,$4,$5,$6)', [company, id, worker, attempt, 'vouchers', 0])
  if (beforeComplete) await beforeComplete()
  await client.query('SELECT public.complete_sie_import_job($1,$2,$3,$4,$5,$6)',
    [company, id, worker, attempt, JSON.stringify({ success: true, journalEntriesCreated: 2, warnings: [] }), '{}'])
}

/** A completed 2024 import with two vouchers. */
async function importYear() {
  job = (await client.query(`SELECT (public.start_sie_import_job($1,$2,$3,'synthetic-2024.se',$4,$5)).id`,
    [company, actor, period, 'd'.repeat(64), manifest()])).rows[0].id
  await runImport(job, manifest())
}

interface Replacement extends FileContent {
  file?: string
  hash?: string
  /** Runs once the new verifikat are written, before the import completes. */
  beforeComplete?: (next: string) => Promise<void>
}

/**
 * Replace the year as the worker does: the previous import is undone to the
 * end, then the new file is written and completed. Returns the new import.
 */
async function replaceYear(previous: string, replacement: Replacement = {}) {
  const { file = 'corrected-2024.se', hash = 'e'.repeat(64), beforeComplete } = replacement
  const jobManifest = manifest(file, 'Synthetic replacement')
  const next = (await client.query('SELECT (public.replace_sie_import_job($1,$2,$3,$4,$5,$6,$7)).id', [
    company, actor, period, file, hash, jobManifest, previous,
  ])).rows[0].id as string
  const attempt = await claim(previous)
  expect(await undoChunk(previous, attempt)).toEqual({ reversed: 2, done: false })
  expect(await undoChunk(previous, attempt)).toEqual({ reversed: 0, done: true })
  await runImport(next, jobManifest, replacement, beforeComplete && (() => beforeComplete(next)))
  return next
}

/** The import's verifikat in file order. */
async function entriesOf(id: string): Promise<string[]> {
  await client.query('RESET ROLE')
  const { rows } = await client.query(
    'SELECT id FROM public.journal_entries WHERE import_batch_id = $1 ORDER BY source_ordinal', [id])
  await asServiceRole()
  return rows.map((r) => r.id as string)
}

/** What the completion recorded about the links it moved. */
async function movedLinks(id: string) {
  await client.query('RESET ROLE')
  const { rows: [row] } = await client.query(
    `SELECT manifest->'invoiceLinksMoved' AS moved FROM public.sie_imports WHERE id = $1`, [id])
  await asServiceRole()
  return row.moved
}

/**
 * A customer invoice booked on the import's first verifikat, and a supplier
 * invoice registered on the second and paid on the first, as the migration
 * linker leaves them.
 */
async function linkInvoicesToImport() {
  await client.query('RESET ROLE')
  const { rows } = await client.query(
    `SELECT id FROM public.journal_entries WHERE import_batch_id = $1 ORDER BY source_ordinal`, [job])
  const [first, second] = rows.map((r) => r.id as string)
  const customer = randomUUID()
  supplier = randomUUID()
  invoice = randomUUID()
  supplierInvoice = randomUUID()
  await client.query(`INSERT INTO customers(id, user_id, company_id, name, customer_type, country)
    VALUES ($1, $2, $3, 'Synthetic customer', 'swedish_business', 'SE')`, [customer, actor, company])
  await client.query(`INSERT INTO invoices(id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date,
      status, currency, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment, journal_entry_id)
    VALUES ($1, $2, $3, $4, 'SYN-1', '2024-03-04', '2024-04-03', 'sent', 'SEK', 100, 0, 100, 0, 100, 'standard_25', $5)`,
  [invoice, actor, company, customer, first])
  await client.query(`INSERT INTO suppliers(id, user_id, company_id, name, supplier_type, country)
    VALUES ($1, $2, $3, 'Synthetic supplier', 'swedish_business', 'SE')`, [supplier, actor, company])
  await client.query(`INSERT INTO supplier_invoices(id, user_id, company_id, supplier_id, arrival_number,
      supplier_invoice_number, invoice_date, due_date, received_date, status, currency, subtotal, vat_amount, total,
      paid_amount, remaining_amount, vat_treatment, reverse_charge, is_credit_note,
      registration_journal_entry_id, payment_journal_entry_id)
    VALUES ($1, $2, $3, $4, 1, 'SYN-S1', '2024-06-30', '2024-07-30', '2024-06-30', 'paid', 'SEK',
      100, 0, 100, 100, 0, 'standard_25', false, false, $5, $6)`,
  [supplierInvoice, actor, company, supplier, second, first])
  await asServiceRole()
  return { first, second }
}

async function invoiceLinks() {
  await client.query('RESET ROLE')
  const { rows: [inv] } = await client.query(
    'SELECT status, journal_entry_id FROM public.invoices WHERE id = $1', [invoice])
  const { rows: [si] } = await client.query(
    'SELECT status, registration_journal_entry_id, payment_journal_entry_id FROM public.supplier_invoices WHERE id = $1',
    [supplierInvoice])
  await asServiceRole()
  return { invoice: inv, supplierInvoice: si }
}

beforeAll(async () => {
  client = await getPool().connect()
  await client.query('BEGIN')
})
afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK')
    client.release()
  }
})
beforeEach(async () => {
  await client.query('SAVEPOINT scenario')
  ;[company, actor, period, worker] = Array.from({ length: 4 }, () => randomUUID())
  await client.query(`INSERT INTO auth.users(id,email,instance_id) VALUES($1,$2,'00000000-0000-0000-0000-000000000000')`,
    [actor, `sie-undo-invoices-${actor}@test.invalid`])
  await client.query(`INSERT INTO companies(id,name,entity_type,created_by) VALUES($1,'Synthetic SIE AB','aktiebolag',$2)`, [company, actor])
  await client.query(`INSERT INTO company_members(company_id,user_id,role) VALUES($1,$2,'owner')`, [company, actor])
  await client.query(`INSERT INTO fiscal_periods(id,company_id,user_id,name,period_start,period_end)
    VALUES($1,$2,$3,'2024','2024-01-01','2024-12-31')`, [period, company, actor])
  accounts = [randomUUID(), randomUUID()]
  for (const [i, number] of ['1930', '3001'].entries()) {
    await client.query(`INSERT INTO chart_of_accounts(id,company_id,user_id,account_number,account_name,account_type,account_class,normal_balance)
      VALUES($1,$2,$3,$4,'Synthetic account',$5,$6,$7)`,
      [accounts[i], company, actor, number, i ? 'revenue' : 'asset', i ? 3 : 1, i ? 'credit' : 'debit'])
  }
  await asServiceRole()
})
afterEach(async () => {
  await client.query('ROLLBACK TO SAVEPOINT scenario')
})

describe('SIE import undo: the invoice register follows the storno', () => {
  it('a plain undo releases the invoice and supplier invoice links to the reversed verifikat, and nothing else', async () => {
    await importYear()
    await linkInvoicesToImport()
    await client.query('SELECT public.request_sie_import_undo($1,$2,$3)', [company, job, actor])
    const attempt = await claim(job)
    expect(await undoChunk(job, attempt)).toEqual({ reversed: 2, done: false })

    expect(await invoiceLinks()).toEqual({
      invoice: { status: 'sent', journal_entry_id: null },
      supplierInvoice: { status: 'paid', registration_journal_entry_id: null, payment_journal_entry_id: null },
    })
  })

  it('a replacement keeps the links: its successor brings the verifikat back', async () => {
    await importYear()
    const previous = job
    const { first, second } = await linkInvoicesToImport()
    await client.query('SELECT public.replace_sie_import_job($1,$2,$3,$4,$5,$6,$7)', [
      company, actor, period, 'corrected-2024.se', 'e'.repeat(64), manifest('corrected-2024.se'), previous,
    ])
    const attempt = await claim(previous)
    expect(await undoChunk(previous, attempt)).toEqual({ reversed: 2, done: false })

    expect(await invoiceLinks()).toEqual({
      invoice: { status: 'sent', journal_entry_id: first },
      supplierInvoice: { status: 'paid', registration_journal_entry_id: second, payment_journal_entry_id: first },
    })
  })

  it('the completed replacement takes the links over, its own replacement takes them on, and an undo then releases them', async () => {
    await importYear()
    const previous = job
    await linkInvoicesToImport()
    const next = await replaceYear(previous)
    const [first, second] = await entriesOf(next)

    expect(await invoiceLinks()).toEqual({
      invoice: { status: 'sent', journal_entry_id: first },
      supplierInvoice: { status: 'paid', registration_journal_entry_id: second, payment_journal_entry_id: first },
    })
    expect(await movedLinks(next)).toEqual({ invoices: 1, supplierRegistrations: 1, supplierPayments: 1 })
    // The audit row of the move names who asked for the replacement.
    await client.query('RESET ROLE')
    const { rows: audit } = await client.query(
      `SELECT actor_type, actor_label FROM public.audit_log
        WHERE table_name = 'supplier_invoices' AND record_id = $1 AND action = 'UPDATE'`, [supplierInvoice])
    await asServiceRole()
    expect(audit).toContainEqual({ actor_type: 'user', actor_label: 'Synthetic replacement' })

    // The year replaced once more: the links follow to the newest copies.
    const third = await replaceYear(next, { file: 'third-2024.se', hash: 'c'.repeat(64) })
    const [thirdFirst, thirdSecond] = await entriesOf(third)
    expect(await invoiceLinks()).toEqual({
      invoice: { status: 'sent', journal_entry_id: thirdFirst },
      supplierInvoice: { status: 'paid', registration_journal_entry_id: thirdSecond, payment_journal_entry_id: thirdFirst },
    })

    // Undone in turn, with no import behind it, the year lets the invoices go
    // like any plain undo. Left on the first copies they would stay booked
    // on verifikat that no undo reaches any more.
    await client.query('SELECT public.request_sie_import_undo($1,$2,$3)', [company, third, actor])
    const attempt = await claim(third)
    expect(await undoChunk(third, attempt)).toEqual({ reversed: 2, done: false })
    expect(await invoiceLinks()).toEqual({
      invoice: { status: 'sent', journal_entry_id: null },
      supplierInvoice: { status: 'paid', registration_journal_entry_id: null, payment_journal_entry_id: null },
    })
  })

  it('a link stays on the reversed copy when the new file books or dates that verifikat otherwise', async () => {
    await importYear()
    const previous = job
    const { first, second } = await linkInvoicesToImport()
    // A1 with another amount, A2 on another date.
    const next = await replaceYear(previous, { amounts: [150, 100], dates: ['2024-03-04', '2024-07-01'] })

    expect(await invoiceLinks()).toEqual({
      invoice: { status: 'sent', journal_entry_id: first },
      supplierInvoice: { status: 'paid', registration_journal_entry_id: second, payment_journal_entry_id: first },
    })
    expect(await movedLinks(next)).toEqual({ invoices: 0, supplierRegistrations: 0, supplierPayments: 0 })
  })

  it('a link stays on the reversed copy when something already names the new copy', async () => {
    await importYear()
    const previous = job
    const { second } = await linkInvoicesToImport()
    // Another supplier invoice names the new copy of A2 before the import completes.
    const next = await replaceYear(previous, {
      beforeComplete: async (id) => {
        const [, copyOfSecond] = await entriesOf(id)
        await client.query('RESET ROLE')
        await client.query(`INSERT INTO supplier_invoices(id, user_id, company_id, supplier_id, arrival_number,
            supplier_invoice_number, invoice_date, due_date, received_date, status, currency, subtotal, vat_amount, total,
            paid_amount, remaining_amount, vat_treatment, reverse_charge, is_credit_note, registration_journal_entry_id)
          VALUES ($1, $2, $3, $4, 2, 'SYN-S2', '2024-06-30', '2024-07-30', '2024-06-30', 'registered', 'SEK',
            100, 0, 100, 0, 100, 'standard_25', false, false, $5)`,
        [randomUUID(), actor, company, supplier, copyOfSecond])
        await asServiceRole()
      },
    })
    const [copyOfFirst] = await entriesOf(next)

    expect(await invoiceLinks()).toEqual({
      invoice: { status: 'sent', journal_entry_id: copyOfFirst },
      supplierInvoice: { status: 'paid', registration_journal_entry_id: second, payment_journal_entry_id: copyOfFirst },
    })
    expect(await movedLinks(next)).toEqual({ invoices: 1, supplierRegistrations: 0, supplierPayments: 1 })
  })

  it('a link stays with a payment row that names the same reversed verifikat', async () => {
    await importYear()
    const previous = job
    const { first, second } = await linkInvoicesToImport()
    await client.query('RESET ROLE')
    await client.query(`INSERT INTO supplier_invoice_payments
        (user_id, company_id, supplier_invoice_id, payment_date, amount, currency, journal_entry_id)
      VALUES ($1, $2, $3, '2024-03-04', 100, 'SEK', $4)`, [actor, company, supplierInvoice, first])
    await client.query(`INSERT INTO invoice_payments
        (user_id, company_id, invoice_id, payment_date, amount, currency, journal_entry_id)
      VALUES ($1, $2, $3, '2024-06-30', 100, 'SEK', $4)`, [actor, company, invoice, second])
    await asServiceRole()
    const next = await replaceYear(previous)

    expect(await invoiceLinks()).toEqual({
      invoice: { status: 'sent', journal_entry_id: first },
      supplierInvoice: { status: 'paid', registration_journal_entry_id: second, payment_journal_entry_id: first },
    })
    expect(await movedLinks(next)).toEqual({ invoices: 0, supplierRegistrations: 0, supplierPayments: 0 })

    // What readVouchersOfRejectedInvoices (src/lib/reconciliation/rejected-pairs.ts)
    // finds the live copy by: the payment row still names the reversed one, and
    // the posted copy is of the same year, source series and source number.
    const [copyOfFirst] = await entriesOf(next)
    await client.query('RESET ROLE')
    const { rows: copies } = await client.query(
      `SELECT n.id, o.status AS old_status, n.status AS new_status, o.source_type AS old_type, n.source_type AS new_type
         FROM public.supplier_invoice_payments p
         JOIN public.journal_entries o ON o.id = p.journal_entry_id
         JOIN public.journal_entries n ON n.company_id = o.company_id AND n.id <> o.id AND n.fiscal_period_id = o.fiscal_period_id
          AND n.source_voucher_series = o.source_voucher_series AND n.source_voucher_number = o.source_voucher_number
        WHERE p.supplier_invoice_id = $1`, [supplierInvoice])
    await asServiceRole()
    expect(copies).toEqual([
      { id: copyOfFirst, old_status: 'reversed', new_status: 'posted', old_type: 'import', new_type: 'import' },
    ])
  })

  it('moves that fail leave every link where it was, and the import still completes', async () => {
    await importYear()
    const previous = job
    const { first, second } = await linkInvoicesToImport()
    await client.query('RESET ROLE')
    await client.query(`CREATE FUNCTION public.test_refuse_registration_move() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`)
    await client.query(`CREATE TRIGGER test_refuse_registration_move
      BEFORE UPDATE OF registration_journal_entry_id ON public.supplier_invoices
      FOR EACH ROW EXECUTE FUNCTION public.test_refuse_registration_move()`)
    await asServiceRole()
    const next = await replaceYear(previous)

    // The customer invoice moved first and went back with the rest.
    expect(await invoiceLinks()).toEqual({
      invoice: { status: 'sent', journal_entry_id: first },
      supplierInvoice: { status: 'paid', registration_journal_entry_id: second, payment_journal_entry_id: first },
    })
    expect(await movedLinks(next)).toEqual({ error: 'P0001' })
    await client.query('RESET ROLE')
    const { rows: [state] } = await client.query('SELECT job_state, status FROM public.sie_imports WHERE id = $1', [next])
    await asServiceRole()
    expect(state).toEqual({ job_state: 'completed', status: 'completed' })
  })
})
