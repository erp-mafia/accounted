/**
 * The same invoice a second time, as an inbox item or as a file uploaded on a
 * bank row, through the real doors over a real PostgREST and Postgres: what is
 * asked before it is booked again names the verifikat by the number the
 * database gave it, follows it through a rättelse, and is not asked once that
 * verifikat is reversed.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { tools } from '@/extensions/general/mcp-server/server'
import { whenInitialized } from '@/lib/initialized'
import { bookInboxItemDirectly } from '@/lib/operations/inbox-book-direct'
import { commitPendingOperation, type CommitOptions } from '@/lib/pending-operations/commit'
import { bulkBookMatchedInboxItems, categorizeTransaction } from '@/lib/transactions/categorize-core'
import { attachDocumentToTransaction } from '@/lib/transactions/document-attach'
import { insertTransaction, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import type { PendingOperation } from '@/types'
import { createToolPgClient } from './client'
import { contextOf } from './lost-answer'

const supabase = createToolPgClient()
const CODE = 'INVOICE_ALREADY_BOOKED'

let c: Awaited<ReturnType<typeof seedCompany>>

beforeAll(async () => {
  await whenInitialized()
}, 180_000)

beforeEach(async () => {
  c = await seedCompany()
  await getPool().query(`INSERT INTO public.company_settings (user_id, company_id, company_name) VALUES ($1, $2, 'Bolaget AB')`, [c.userId, c.companyId])
})

const reading = (invoiceNumber = '1042') =>
  JSON.stringify({
    documentKind: 'supplier_invoice',
    supplier: { name: 'Exempel AB' },
    invoice: { invoiceNumber, invoiceDate: '2026-03-02', currency: 'SEK' },
    totals: { total: 1250, vatAmount: 250 },
  })

/** A file of invoice 1042 in the archive, read. */
async function file(invoiceNumber?: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments (id, company_id, user_id, storage_path, file_name, sha256_hash, mime_type, extracted_data)
     VALUES ($1, $2, $3, $4, 'faktura.pdf', $5, 'application/pdf', $6)`,
    [id, c.companyId, c.userId, `${c.companyId}/${id}.pdf`, `sha-${id}`, reading(invoiceNumber)],
  )
  return id
}

/** One copy of it in the Inkorg, with its own file. */
async function copy(own: { invoiceNumber?: string; document_id?: string; matched_transaction_id?: string; matched_supplier_id?: string } = {}): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoice_inbox_items (id, company_id, user_id, document_id, status, source, extracted_data, matched_transaction_id, matched_supplier_id)
     VALUES ($1, $2, $3, $4, 'received', 'upload', $5, $6, $7)`,
    [id, c.companyId, c.userId, own.document_id ?? (await file(own.invoiceNumber)), reading(own.invoiceNumber), own.matched_transaction_id ?? null, own.matched_supplier_id ?? null],
  )
  return id
}

const bankRow = (date: string) => insertTransaction({ companyId: c.companyId, userId: c.userId, amount: -1250, date, description: `Kortköp ${date}` })

/** A bank row with this file attached as the person does it in the booking dialog. */
async function rowWith(date: string, documentId: string): Promise<string> {
  const row = await bankRow(date)
  expect(await attachDocumentToTransaction(contextOf(c, supabase), row, documentId)).toMatchObject({ ok: true })
  return row
}

const tool = async <T>(name: string, args: Record<string, unknown>) =>
  (await tools.find((one) => one.name === name)!.execute(args, c.companyId, c.userId, supabase)) as T

/** A bank row booked by category, as its page does it: the verifikat's number. */
async function bookRow(row: string): Promise<string> {
  const input = { is_business: true, category: 'expense_equipment', vat_treatment: 'standard_25' } as Parameters<typeof categorizeTransaction>[4]
  const outcome = await categorizeTransaction(supabase, c.userId, c.companyId, row, input, { onBooked: 'update_flags' })
  expect(outcome).toMatchObject({ ok: true })
  const { rows } = await getPool().query(
    `SELECT e.id, e.voucher_series || e.voucher_number AS voucher FROM public.transactions t JOIN public.journal_entries e ON e.id = t.journal_entry_id WHERE t.id = $1`, [row])
  bookedAs.set(rows[0].voucher, rows[0].id)
  return rows[0].voucher
}
const bookedAs = new Map<string, string>()

/** An agent proposes booking bank rows; the proposal as it waits, and what its card says. */
async function propose(name: string, args: Record<string, unknown>) {
  const staged = await tool<{ operation_id: string; message: string }>(name, args)
  const { rows } = await getPool().query(`SELECT * FROM public.pending_operations WHERE id = $1`, [staged.operation_id])
  const op = rows[0] as PendingOperation
  return { op, card: String((op.preview_data as Record<string, unknown>).compliance_warning ?? '') }
}

/** A person approves it in the app. */
const approve = (op: PendingOperation, options: Partial<CommitOptions> = {}) =>
  commitPendingOperation(supabase, c.userId, c.companyId, op, { commitMethod: 'user_accept', actor: { type: 'user', label: 'test' }, keepFixableRefusals: true, duplicateReview: {}, ...options })

const purchase = (account: string, total = 1250) => [
  { account_number: account, debit_amount: total * 0.8, credit_amount: 0 },
  { account_number: '2641', debit_amount: total * 0.2, credit_amount: 0 },
  { account_number: '1930', debit_amount: 0, credit_amount: total },
]

/** Booked in the Inkorg: what the person sees, the verifikat's number or the question. */
async function book(id: string, entry_date: string, own: { total?: number; acknowledged_warnings?: string[] } = {}) {
  const { total, ...rest } = own
  const outcome = await bookInboxItemDirectly(contextOf(c, supabase), id, {
    fiscal_period_id: c.fiscalPeriodId, entry_date, description: `Exempel AB ${entry_date}`, lines: purchase('5410', total), ...rest,
  } as Parameters<typeof bookInboxItemDirectly>[2])
  if (outcome.ok) return { entry: outcome.journalEntry, voucher: `${outcome.journalEntry.voucher_series}${outcome.journalEntry.voucher_number}` }
  const { error } = (await outcome.response.json()) as { error: { code: string; details: { warnings: { code: string; message_sv: string; details: unknown }[] } } }
  return { refused: error.code, warnings: error.details.warnings }
}

const sentence = (voucher: string) => `Fakturanummer 1042 från Exempel AB är redan bokfört på verifikat ${voucher}. Är det en kopia ska den inte bokföras igen.`

const bookedOn = (voucher: string, journal_entry_id: string) => ({
  refused: 'VOUCHER_NEEDS_CONFIRMATION',
  warnings: [expect.objectContaining({ code: CODE, message_sv: sentence(voucher), details: { journal_entry_id, voucher, matched_on: 'number' } })],
})

describe('an invoice booked already', () => {
  it('is asked about by the number of its verifikat, through a rättelse and until it is reversed', async () => {
    const [first, second, third] = [await copy(), await copy(), await copy()]
    const { entry, voucher } = await book(first, '2026-03-05')
    expect(voucher).toBe('A1')
    // Another day and another text: nothing but the invoice says it is the same purchase.
    expect(await book(second, '2026-04-20')).toEqual(bookedOn('A1', entry!.id))

    const { corrected } = await correctEntry(supabase, c.companyId, c.userId, entry!.id, purchase('6110'))
    const now = `${corrected.voucher_series}${corrected.voucher_number}`
    expect(now).not.toBe('A1')
    expect(await book(second, '2026-04-20')).toEqual(bookedOn(now, corrected.id))

    // The agent's list names it too.
    const list = await tool<{ items: { id: string; copy_of?: unknown }[] }>('gnubok_list_inbox_items', {})
    expect(list.items.find((item) => item.id === second)!.copy_of).toEqual({ item_id: first, booked: true, basis: 'number', voucher: now })

    await reverseEntry(supabase, c.companyId, c.userId, corrected.id)
    expect(await book(second, '2026-04-20')).toHaveProperty('voucher')
    // The person says it is not a copy.
    expect(await book(third, '2026-05-02')).toMatchObject({ refused: 'VOUCHER_NEEDS_CONFIRMATION' })
    expect(await book(third, '2026-05-02', { acknowledged_warnings: [CODE] })).toHaveProperty('voucher')
  })

  it('is booked in parts within its total without a question', async () => {
    const [first, second, third] = [await copy(), await copy(), await copy()]
    const { entry } = await book(first, '2026-03-05', { total: 1000 })
    expect(await book(second, '2026-04-05', { total: 250 })).toMatchObject({ voucher: 'A2' })
    expect(await book(third, '2026-05-05', { total: 250 })).toEqual(bookedOn('A1', entry!.id))
  })

  it('is held back when several bank rows are booked at once', async () => {
    await book(await copy(), '2026-03-05')
    const same = await copy({ matched_transaction_id: await bankRow('2026-04-20') })
    const other = await copy({ invoiceNumber: '1043', matched_transaction_id: await bankRow('2026-05-20') })
    const run = (input: { item_ids: string[]; allow_duplicate?: boolean }) =>
      bulkBookMatchedInboxItems(supabase, c.userId, c.companyId, { category: 'expense_equipment', vat_treatment: 'standard_25', ...input } as Parameters<typeof bulkBookMatchedInboxItems>[3])

    const result = await run({ item_ids: [same, other] })
    expect(result.booked.map((one) => one.item_id)).toEqual([other])
    expect(result.skipped).toEqual([expect.objectContaining({ item_id: same, reason: 'invoice_already_booked', detail: sentence('A1') })])
    // allow_duplicate is about equal bank rows, never about the invoice.
    expect((await run({ item_ids: [same], allow_duplicate: true })).skipped).toEqual([expect.objectContaining({ reason: 'invoice_already_booked' })])

    // Two copies neither of which is booked: the first books the invoice, the second is held back on it.
    const two = [await bankRow('2026-06-20'), await bankRow('2026-07-20')]
    const [one, again] = [await copy({ invoiceNumber: '1044', matched_transaction_id: two[0] }), await copy({ invoiceNumber: '1044', matched_transaction_id: two[1] })]
    const both = await run({ item_ids: [one, again] })
    expect(both.booked.map((item) => item.item_id)).toEqual([one])
    expect(both.skipped).toEqual([expect.objectContaining({ item_id: again, reason: 'invoice_already_booked', detail: expect.stringContaining('Fakturanummer 1044') })])
  })

  it('is seen on a bank row, picked from the Inkorg or uploaded there', async () => {
    await book(await copy(), '2026-03-05')
    const picked = await file()
    await copy({ document_id: picked })
    const proposed = async (date: string, documentId: string) =>
      (await tool<{ message: string }>('gnubok_categorize_transaction', {
        transaction_id: await rowWith(date, documentId), category: 'expense_equipment', vat_treatment: 'standard_25', dry_run: true,
      })).message
    expect(await proposed('2026-04-20', picked)).toContain(sentence('A1'))
    expect(await proposed('2026-05-20', await file())).toContain(sentence('A1'))
    expect(await proposed('2026-06-20', await file('1043'))).not.toContain('redan bokfört')
  })

  it('is found when the file it was booked from never was in the Inkorg', async () => {
    const input = { is_business: true, category: 'expense_equipment', vat_treatment: 'standard_25' } as Parameters<typeof categorizeTransaction>[4]
    expect(await categorizeTransaction(supabase, c.userId, c.companyId, await rowWith('2026-03-05', await file()), input, { onBooked: 'update_flags' })).toMatchObject({ ok: true })
    expect(await book(await copy(), '2026-04-20')).toEqual(bookedOn('A1', expect.any(String) as unknown as string))
  })

  it('is followed to the verifikat that books its bank row after a storno, from the Inkorg or a file', async () => {
    for (const [day, rowOf] of [['05', async (date: string) => { const row = await bankRow(date); await copy({ matched_transaction_id: row }); return row }], ['06', async (date: string) => rowWith(date, await file())]] as const) {
      c = await seedCompany()
      const row = await rowOf(`2026-03-${day}`)
      const first = await bookRow(row)
      await reverseEntry(supabase, c.companyId, c.userId, bookedAs.get(first)!)
      const now = await bookRow(row)
      expect(now).not.toBe(first)
      expect(await book(await copy(), '2026-04-20')).toEqual(bookedOn(now, bookedAs.get(now)!))
    }
  })

  it('is asked about again on a bank row whose own booking was reversed', async () => {
    await book(await copy(), '2026-03-05')
    for (const [date, rowOf] of [['2026-04-20', async (day: string) => { const row = await bankRow(day); await copy({ matched_transaction_id: row }); return row }], ['2026-05-20', async (day: string) => rowWith(day, await file())]] as const) {
      const row = await rowOf(date)
      await reverseEntry(supabase, c.companyId, c.userId, bookedAs.get(await bookRow(row))!)
      const { card } = await propose('gnubok_categorize_transaction', { transaction_id: row, category: 'expense_equipment', vat_treatment: 'standard_25' })
      expect(card).toContain(sentence('A1'))
    }
  })

  it('is asked about at the approval when it was booked after the proposal was made', async () => {
    const propose1042 = async (date: string) =>
      propose('gnubok_categorize_transaction', { transaction_id: await rowWith(date, await file()), category: 'expense_equipment', vat_treatment: 'standard_25' })
    const early = await propose1042('2026-04-20')
    expect(early.card).not.toContain('redan bokfört')
    const { entry } = await book(await copy(), '2026-03-05')

    const refused = await approve(early.op)
    expect(refused).toMatchObject({ status: 'failed', code: 'VOUCHER_NEEDS_CONFIRMATION', http_status: 409, error: sentence('A1'), operation_status: 'pending', data: { warnings: bookedOn('A1', entry!.id).warnings } })
    const posted = async () => (await getPool().query(`SELECT count(*)::int AS n FROM public.journal_entries WHERE company_id = $1 AND status = 'posted'`, [c.companyId])).rows[0].n
    expect(await posted()).toBe(1)

    // The person says it is a purchase of its own.
    expect(await approve(early.op, { acknowledgedWarnings: [CODE] })).toMatchObject({ status: 'committed' })
    expect(await posted()).toBe(2)

    // A card that names the verifikat has asked already.
    const late = await propose1042('2026-05-20')
    expect(late.card).toContain('är redan bokfört på verifikat')
    expect(await approve(late.op)).toMatchObject({ status: 'committed' })
  })

  it('leaves the question to the bank row itself when that names the same verifikat, and asks it once', async () => {
    const { op } = await propose('gnubok_categorize_transaction', { transaction_id: await rowWith('2026-04-20', await file()), category: 'expense_equipment', vat_treatment: 'standard_25' })
    // Booked straight from the Inkorg meanwhile, two days before the bank's own date: the row may belong on that verifikat, which its own question offers.
    const { entry } = await book(await copy(), '2026-04-18')
    expect(await approve(op)).toMatchObject({ code: 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE', operation_status: 'pending', data: { candidate: { journal_entry_id: entry!.id } } })
    expect(await approve(op, { duplicateReview: { expectedJournalEntryId: entry!.id } })).toMatchObject({ status: 'committed' })
  })

  it('is named when an agent puts a copy of the very document on a second bank row', async () => {
    const document = await file()
    const first = await bookRow(await rowWith('2026-03-05', document))
    const { card } = await propose('gnubok_categorize_transaction', {
      transaction_id: await bankRow('2026-04-20'), document_id: document, copy: true, mismatch_reason: 'Samma faktura', category: 'expense_equipment', vat_treatment: 'standard_25',
    })
    expect(card).toContain(sentence(first))
  })

  it('is on the card of an agent\'s samlingsverifikat too', async () => {
    await book(await copy(), '2026-03-05')
    const { card } = await propose('gnubok_bulk_book_transactions', {
      tx_ids: [await rowWith('2026-04-20', await file()), await bankRow('2026-04-20')], entry_description: 'Inköp', manual_lines: purchase('5410', 2500),
    })
    expect(card).toContain(sentence('A1'))
  })

  it('is found in the supplier register when it was entered by hand, also once it is paid by a verifikat that was there already', async () => {
    const [supplierId, invoiceId] = [randomUUID(), randomUUID()]
    await getPool().query(`INSERT INTO public.suppliers (id, user_id, company_id, name, supplier_type) VALUES ($1, $2, $3, 'Exempel AB', 'swedish_business')`, [supplierId, c.userId, c.companyId])
    await getPool().query(
      `INSERT INTO public.supplier_invoices (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, currency, subtotal, vat_amount, total, remaining_amount, status)
       VALUES ($1, $2, $3, $4, 1, '1042', '2026-03-02', '2026-04-01', 'SEK', 1000, 250, 1250, 1250, 'approved')`,
      [invoiceId, c.userId, c.companyId, supplierId],
    )
    const item = await copy({ matched_supplier_id: supplierId })
    const asked = async () => (await book(item, '2026-04-20')).warnings
    expect(await asked()).toEqual([
      expect.objectContaining({ code: CODE, message_sv: expect.stringMatching(/^Fakturanummer 1042 från Exempel AB är redan registrerat som leverantörsfaktura\. Bokför köpet från den fakturan i stället/) }),
    ])

    await getPool().query(`UPDATE public.supplier_invoices SET status = 'paid', paid_amount = 1250, remaining_amount = 0 WHERE id = $1`, [invoiceId])
    expect(await asked()).toEqual([expect.objectContaining({ message_sv: expect.stringContaining('är redan registrerat som en betald leverantörsfaktura.') })])

    // Settled by linking a verifikat: only the payment row says which.
    const { entry, voucher } = await book(await copy({ invoiceNumber: '77' }), '2026-03-05')
    await getPool().query(
      `INSERT INTO public.supplier_invoice_payments (user_id, company_id, supplier_invoice_id, payment_date, amount, currency, journal_entry_id) VALUES ($1, $2, $3, '2026-03-05', 1250, 'SEK', $4)`,
      [c.userId, c.companyId, invoiceId, entry!.id],
    )
    expect(await asked()).toEqual([
      expect.objectContaining({ message_sv: sentence(voucher!), details: { journal_entry_id: entry!.id, voucher, supplier_invoice_id: invoiceId, matched_on: 'number' } }),
    ])
  })
})
