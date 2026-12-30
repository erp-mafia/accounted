/**
 * Which documents are the archived copy of an invoice the company issued (lib/documents/issued-invoice-copy.ts), over
 * a real PostgREST and Postgres: it is asked through an embed, and only PostgREST can judge that. The state is an
 * import of customer invoices from another system, with their PDFs.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isIssuedCustomerInvoiceCopy } from '@/lib/documents/issued-invoice-copy'
import { seedCompany } from '@/tests/pg/fixtures'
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

describe('the archived copy of an issued invoice, over a real PostgREST', () => {
  let seed: Seed
  let other: Seed
  const docs: Record<string, string> = {}

  beforeAll(async () => {
    seed = await seedCompany()
    other = await seedCompany()
    docs.invoice = await issued(seed)
    docs.creditNote = await issued(seed, 'invoice', -1250)
    docs.quote = await issued(seed, 'quote')
    docs.bought = await loose(seed)
  })

  it('knows the copy of an invoice or a credit note, and no other document', async () => {
    const asked = async (name: string, of = seed) => isIssuedCustomerInvoiceCopy(supabase, of.companyId, docs[name])
    expect(await asked('invoice')).toBe(true)
    expect(await asked('creditNote')).toBe(true)
    expect(await asked('quote')).toBe(false)
    expect(await asked('bought')).toBe(false)
    expect(await asked('invoice', other)).toBe(false)
  })
})
