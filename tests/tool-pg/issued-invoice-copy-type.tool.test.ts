/**
 * The type of the archived copy of an invoice the company issued
 * (lib/documents/classify/issued-copies.ts, lib/documents/issued-invoice-copy.ts), over a real PostgREST and
 * Postgres. Which documents are such copies is asked through embeds three tables deep, and only PostgREST can judge
 * those. The state is an import of customer invoices from another system whose PDFs a model typed as purchases.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { routeClassifiedDocument } from '@/extensions/general/invoice-inbox/lib/route-from-arkiv'
import { correctVerdictType, recordHumanClassification } from '@/lib/documents/classify/classify'
import { ISSUED_COPY_SLICES, retypeIssuedInvoiceCopies, type IssuedCopySummary } from '@/lib/documents/classify/issued-copies'
import { isIssuedCustomerInvoiceCopy } from '@/lib/documents/issued-invoice-copy'
import { eventBus } from '@/lib/events/bus'
import { chunk } from '@/lib/utils'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient() as SupabaseClient

type Seed = Awaited<ReturnType<typeof seedCompany>>

/** An invoice (or another document sent to a customer), and the imported PDF that its delivery holds. */
async function issued(seed: Seed, documentType = 'invoice', total = 1250): Promise<string> {
  const customerId = randomUUID()
  const invoiceId = randomUUID()
  await getPool().query(`INSERT INTO public.customers (id, user_id, company_id, name) VALUES ($1, $2, $3, 'Kund')`, [customerId, seed.userId, seed.companyId])
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, currency,
        subtotal, vat_amount, total, vat_treatment, vat_rate, moms_ruta, status, document_type)
     VALUES ($1, $2, $3, $4, $5, '2026-07-22', '2026-08-21', 'SEK', $6::numeric * 0.8, $6::numeric * 0.2, $6, 'standard_25', 25, '10', 'sent', $7)`,
    [invoiceId, seed.userId, seed.companyId, customerId, `F-${randomUUID().slice(0, 8)}`, total, documentType],
  )
  const documentId = await loose(seed)
  await runAsServiceRole((client) =>
    client.query(`SELECT public.record_imported_invoice_delivery($1, $2, $3, 'visma', $4, $5)`, [
      seed.companyId,
      invoiceId,
      seed.userId,
      `invoice:${invoiceId}`,
      documentId,
    ]),
  )
  return documentId
}

async function loose(seed: Seed): Promise<string> {
  const documentId = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, storage_path, file_name, file_size_bytes, mime_type, sha256_hash, admission_state)
     VALUES ($1, $2, $3, $4, 'Faktura.pdf', 2048, 'application/pdf', $5, 'admitted')`,
    [documentId, seed.userId, seed.companyId, `documents/${seed.userId}/${documentId}.pdf`, randomUUID().replace(/-/g, '').repeat(2)],
  )
  return documentId
}

async function typed(seed: Seed, documentId: string, docType: string, decidedBy: 'model' | 'human' = 'model'): Promise<string> {
  await getPool().query(
    `INSERT INTO public.document_classifications
       (company_id, document_id, doc_type, confidence, relevance, summary, decided_by, is_current)
     VALUES ($1, $2, $3, 0.8, 'relevant', 'Faktura till kund.', $4, true)`,
    [seed.companyId, documentId, docType, decidedBy],
  )
  await getPool().query(`UPDATE public.document_attachments SET doc_type = $2 WHERE id = $1`, [documentId, docType])
  return documentId
}

/** Every run of one lap, five minutes apart: together they read every delivery once. Each reads its own part, so 16 go at a time. */
async function lap(): Promise<IssuedCopySummary> {
  const sum: IssuedCopySummary = { found: 0, retyped: 0, left: 0 }
  const runs = Array.from({ length: ISSUED_COPY_SLICES }, (_, run) => run * 5 * 60_000)
  for (const some of chunk(runs, 16)) {
    for (const one of await Promise.all(some.map((now) => retypeIssuedInvoiceCopies(supabase, 100, now, Number.MAX_SAFE_INTEGER)))) {
      sum.found += one.found
      sum.retyped += one.retyped
      sum.left += one.left
    }
  }
  return sum
}

/** The client, with `meanwhile` done after the verdict was read and before the first write to `interrupted`. */
function interruptedBefore(interrupted: string, meanwhile: () => Promise<unknown>): SupabaseClient {
  let done = false
  const from = (table: string) => {
    const builder = supabase.from(table)
    if (table !== interrupted) return builder
    const update = builder.update.bind(builder)
    builder.update = ((payload: Record<string, unknown>) => {
      const query = update(payload)
      if (done) return query
      done = true
      // The filters are added to this same builder, and the request leaves when it is awaited.
      const send = query.then.bind(query)
      query.then = ((ok, failed) => meanwhile().then(() => send(ok, failed))) as typeof query.then
      return query
    }) as typeof builder.update
    return builder
  }
  return { from } as unknown as SupabaseClient
}

async function typeOf(documentId: string) {
  const { rows } = await getPool().query<{ row_type: string | null; current: string; summary: string; signals: string[]; verdicts: number }>(
    `SELECT d.doc_type AS row_type, c.doc_type AS current, c.summary, c.signals,
            (SELECT count(*)::int FROM public.document_classifications a WHERE a.document_id = d.id) AS verdicts
       FROM public.document_attachments d
       JOIN public.document_classifications c ON c.document_id = d.id AND c.is_current
      WHERE d.id = $1`,
    [documentId],
  )
  return rows[0]
}

describe('the type of the archived copy of an issued invoice, over a real PostgREST', () => {
  let seed: Seed
  let archived: Seed
  const docs: Record<string, string> = {}

  beforeAll(async () => {
    seed = await seedCompany()
    archived = await seedCompany()
    docs.invoice = await typed(seed, await issued(seed), 'supplier_invoice')
    docs.creditNote = await typed(seed, await issued(seed, 'invoice', -1250), 'credit_note')
    docs.right = await typed(seed, await issued(seed), 'customer_invoice')
    docs.byPerson = await typed(seed, await issued(seed), 'supplier_invoice', 'human')
    docs.quote = await typed(seed, await issued(seed, 'quote'), 'supplier_invoice')
    docs.bought = await typed(seed, await loose(seed), 'supplier_invoice')
    docs.ofArchived = await typed(archived, await issued(archived), 'supplier_invoice')
    await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [archived.companyId])
    // On a verifikat whose period was locked after the copy was typed: the row can no longer take a type.
    docs.locked = await typed(seed, await issued(seed), 'supplier_invoice')
    const entryId = await insertPostedJournalEntry({ userId: seed.userId, companyId: seed.companyId, fiscalPeriodId: seed.fiscalPeriodId })
    await getPool().query(`UPDATE public.document_attachments SET journal_entry_id = $2 WHERE id = $1`, [docs.locked, entryId])
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [seed.fiscalPeriodId])
  })

  it('knows the copy of an invoice or a credit note, and no other document', async () => {
    const asked = async (name: string, of = seed) => isIssuedCustomerInvoiceCopy(supabase, of.companyId, docs[name])
    expect(await asked('invoice')).toBe(true)
    expect(await asked('creditNote')).toBe(true)
    expect(await asked('quote')).toBe(false)
    expect(await asked('bought')).toBe(false)
    expect(await asked('invoice', archived)).toBe(false)
  })

  it('retypes the copies a model typed as purchases, once, and touches nothing else', async () => {
    const first = await lap()
    expect(first.retyped).toBeGreaterThanOrEqual(3)
    expect(first.left).toBe(0)
    for (const name of ['invoice', 'creditNote']) {
      expect(await typeOf(docs[name]), name).toEqual({ row_type: 'customer_invoice', current: 'customer_invoice', summary: 'Faktura till kund.', signals: ['issued_copy'], verdicts: 2 })
    }
    // The period lock refuses the row of the locked one, as after a person's correction: only its verdict is right.
    expect(await typeOf(docs.locked)).toMatchObject({ row_type: 'supplier_invoice', current: 'customer_invoice', verdicts: 2 })
    expect(await typeOf(docs.right)).toMatchObject({ current: 'customer_invoice', verdicts: 1 })
    for (const name of ['byPerson', 'quote', 'bought', 'ofArchived']) {
      expect(await typeOf(docs[name]), name).toMatchObject({ row_type: 'supplier_invoice', current: 'supplier_invoice', verdicts: 1 })
    }
    // Nothing is left to find, the locked one included: the pass does not write the same verdict every lap.
    expect(await lap()).toEqual({ found: 0, retyped: 0, left: 0 })
  })

  it('leaves a copy whose row an unfinished import holds as it was, and retypes it once the import is done', async () => {
    const importing = await seedCompany()
    const held = await typed(importing, await issued(importing), 'supplier_invoice')
    const entryId = await insertPostedJournalEntry({ userId: importing.userId, companyId: importing.companyId, fiscalPeriodId: importing.fiscalPeriodId, sourceType: 'import' })
    await getPool().query(`UPDATE public.document_attachments SET journal_entry_id = $2 WHERE id = $1`, [held, entryId])
    const hold = (on: boolean) =>
      getPool().query(
        `UPDATE public.fiscal_periods SET import_hold = CASE WHEN $3 THEN (SELECT import_batch_id FROM public.journal_entries WHERE id = $2) END WHERE id = $1`,
        [importing.fiscalPeriodId, entryId, on],
      )
    await hold(true)
    expect(await lap()).toEqual({ found: 1, retyped: 0, left: 1 })
    // Nor is there a verdict that the history would show as a change, one more every lap.
    expect(await typeOf(held)).toMatchObject({ row_type: 'supplier_invoice', current: 'supplier_invoice', signals: [], verdicts: 1 })
    await hold(false)
    expect(await lap()).toEqual({ found: 1, retyped: 1, left: 0 })
    expect(await typeOf(held)).toMatchObject({ row_type: 'customer_invoice', current: 'customer_invoice', signals: ['issued_copy'] })
  })

  it('leaves the type a person sets while the copy is being corrected', async () => {
    // supplier_invoice: the person confirms the very type that is being corrected.
    for (const docType of ['receipt', 'supplier_invoice'] as const) {
      for (const table of ['document_attachments', 'document_classifications']) {
        const copy = await typed(seed, await issued(seed), 'supplier_invoice')
        const client = interruptedBefore(table, () => recordHumanClassification(supabase, copy, seed.userId, { docType, relevance: 'relevant' }))
        expect((await correctVerdictType(client, copy, 'customer_invoice', 'issued_copy')).status, `${docType}, ${table}`).not.toBe('classified')
        const { rows } = await getPool().query(`SELECT doc_type, decided_by FROM public.document_classifications WHERE document_id = $1 AND is_current`, [copy])
        expect(rows, `${docType}, ${table}`).toEqual([{ doc_type: docType, decided_by: 'human' }])
        expect(await typeOf(copy), `${docType}, ${table}`).toMatchObject({ row_type: docType, verdicts: 2 })
      }
    }
  })

  it('takes a copy that was queued as a purchase out of Inkorg, where the company sees Dokument', async () => {
    const queued = await typed(seed, await issued(seed), 'supplier_invoice')
    // As the routing filed it before it knew an issued invoice's copy.
    await getPool().query(
      `INSERT INTO public.invoice_inbox_items (company_id, user_id, status, source, channel_context, document_id, kind_hint)
       VALUES ($1, $2, 'received', 'upload', '{"intake_source": "partner_api"}', $3, 'supplier_invoice')`,
      [seed.companyId, seed.userId, queued],
    )
    vi.stubEnv('ARKIV_COMPANY_IDS', seed.companyId)
    const outcomes: string[] = []
    // The invoice-inbox extension's own handler of the event, with this client.
    const off = eventBus.on('document.classified', async (payload) => {
      outcomes.push(
        await routeClassifiedDocument(supabase, {
          documentId: payload.document.id,
          companyId: payload.companyId,
          userId: payload.userId,
          docType: payload.docType,
          admission: payload.admission,
          decidedBy: payload.decidedBy,
        }),
      )
    })
    try {
      expect(await lap()).toEqual({ found: 1, retyped: 1, left: 0 })
    } finally {
      off()
      vi.unstubAllEnvs()
    }
    expect(outcomes).toEqual(['routed_to_arkiv'])
    const { rows } = await getPool().query(`SELECT routed_doc_type, routed_to_arkiv_at IS NOT NULL AS routed FROM public.invoice_inbox_items WHERE document_id = $1`, [queued])
    expect(rows).toEqual([{ routed_doc_type: 'customer_invoice', routed: true }])
  })
})
