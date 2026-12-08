/**
 * An update filtered with .or() that returns its rows, over a real PostgREST.
 * PostgREST before v14.4 applied the or= filter a second time to the rows the
 * PATCH returned, where only the selected columns exist, so every such update
 * answered 42703 "column ... does not exist". Production runs a PostgREST past
 * that, and the compare-and-set claims are written in this shape; a stack older
 * than production failed them here while production did not. The inbox claim is
 * the one of them a test reaches without a bank or a payment provider.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { checkNeverCheckedInboxItems } from '@/lib/operations/inbox-bank-match'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()

let companyId: string
let userId: string

async function neverCheckedItem(): Promise<string> {
  const documentId = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments (id, company_id, user_id, storage_path, file_name, sha256_hash, mime_type)
     VALUES ($1, $2, $3, $4, 'kvitto.pdf', $5, 'application/pdf')`,
    [documentId, companyId, userId, `${companyId}/${documentId}.pdf`, `sha-${documentId}`],
  )
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.invoice_inbox_items (id, company_id, user_id, document_id, status, source, extracted_data)
     VALUES ($1, $2, $3, $4, 'received', 'upload', $5)`,
    [id, companyId, userId, documentId, JSON.stringify({ supplier: { name: 'Butiken AB' }, invoice: { invoiceDate: '2026-03-02', currency: 'SEK' }, totals: { total: 500 } })],
  )
  return id
}

beforeAll(async () => {
  ;({ userId, companyId } = await seedCompany())
})

describe('an update filtered with or() that returns its rows', () => {
  it('claims a never-checked inbox item instead of failing the claim', async () => {
    const id = await neverCheckedItem()
    const warn = vi.fn()

    await expect(checkNeverCheckedInboxItems(supabase, companyId, [id], { warn })).resolves.toEqual([id])

    expect(warn).not.toHaveBeenCalledWith('inbox bank match: never-checked claim failed', expect.anything())
    const { rows } = await getPool().query(`SELECT bank_match_checked_at FROM public.invoice_inbox_items WHERE id = $1`, [id])
    expect(rows[0].bank_match_checked_at).not.toBeNull()
  })
})
