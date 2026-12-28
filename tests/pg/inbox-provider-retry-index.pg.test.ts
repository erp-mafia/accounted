/**
 * The inbox sweep's retry select (selectCandidates, src/extensions/general/
 * invoice-inbox/lib/provider-retry.ts) finds its documents through
 * 20261228110500_document_attachments_provider_retry_index, on real Postgres:
 * for every attempt the sweep selects, so a raised cap fails here until its
 * stamp is in the index too. The stamp at the cap is the control: the sweep
 * never asks for it and the index does not hold it.
 *
 * The statement is the one PostgREST builds, whole: the documents, with their
 * items embedded with !inner as a lateral lookup per document. The whole of it
 * matters. PostgREST gives every lookup a LIMIT, so Postgres cannot turn the
 * join around: a select on the items that embeds the document walks the items
 * and never uses this index, which a plan of the document side alone does not
 * show. The stamp is bound and folded in by a custom plan, which is what lets
 * the partial index match. Sequential scans are priced out, so the plan shows
 * what the index can do on empty tables.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { PROVIDER_RETRY_BATCH, PROVIDER_RETRY_MAX_ATTEMPTS } from '@/extensions/general/invoice-inbox/lib/provider-retry'
import { providerUnavailableStamp } from '@/lib/documents/inbox-extraction/mirror-extraction'
import { seedCompany } from './fixtures'
import { getPool } from './setup'

const INDEX = 'idx_document_attachments_provider_retry'

const candidates = (limit: number) => `
  SELECT a.id, a.company_id, COALESCE(items.found, '[]') AS items
  FROM public.document_attachments a
  INNER JOIN LATERAL (
    SELECT c.archived_at FROM public.companies c
    WHERE c.archived_at IS NULL AND c.id = a.company_id
    LIMIT 1000 OFFSET 0
  ) company ON true
  INNER JOIN LATERAL (
    SELECT json_agg(item)::jsonb AS found FROM (
      SELECT i.id, i.created_at FROM public.invoice_inbox_items i
      WHERE i.status = 'received' AND i.extraction_skipped = false
        AND i.created_supplier_invoice_id IS NULL AND i.created_journal_entry_id IS NULL
        AND i.extracted_data->'personFields' IS NULL
        AND i.created_at > $3
        AND i.document_id = a.id AND i.company_id = a.company_id
      LIMIT 1000 OFFSET 0
    ) item
  ) items ON items.found IS NOT NULL
  WHERE a.extraction_model = $1 AND a.extracted_data IS NULL AND a.extracted_at < $2
  ORDER BY a.extracted_at ASC
  LIMIT ${limit} OFFSET 0`

const CUTOFF = '2026-12-01T12:00:00Z'
const SINCE = '2026-11-20T00:00:00Z'

/** The index names the sweep's select uses for this stamp, with sequential scans priced out. */
async function indexesUsed(stamp: string): Promise<string[]> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL enable_seqscan = off')
    const { rows } = await client.query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (FORMAT JSON) ${candidates(PROVIDER_RETRY_BATCH)}`,
      [stamp, CUTOFF, SINCE],
    )
    return [...JSON.stringify(rows[0]!['QUERY PLAN']).matchAll(/"Index Name":"([^"]+)"/g)].map((match) => match[1]!)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

async function insertReceived(
  company: { companyId: string; userId: string },
  document: { stamp: string | null; extractedAt: string; reading?: Record<string, unknown> },
): Promise<string> {
  const documentId = randomUUID()
  const itemId = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, storage_path, file_name, sha256_hash, extraction_model, extracted_at, extracted_data)
     VALUES ($1, $2, $3, $4, 'kvitto.pdf', $5, $6, $7, $8)`,
    [
      documentId,
      company.userId,
      company.companyId,
      `documents/${company.companyId}/${documentId}`,
      documentId.replaceAll('-', '').repeat(2),
      document.stamp,
      document.extractedAt,
      document.reading ? JSON.stringify(document.reading) : null,
    ],
  )
  await getPool().query(
    `INSERT INTO public.invoice_inbox_items (id, user_id, company_id, document_id, status, source, created_at)
     VALUES ($1, $2, $3, $4, 'received', 'upload', '2026-12-01T10:00:00Z')`,
    [itemId, company.userId, company.companyId, documentId],
  )
  return itemId
}

describe('the documents waiting for another reading', () => {
  it.each(Array.from({ length: PROVIDER_RETRY_MAX_ATTEMPTS - 1 }, (_, i) => i + 1))(
    'are found through the partial index after attempt %i',
    async (attempt) => {
      expect(await indexesUsed(providerUnavailableStamp(attempt))).toContain(INDEX)
    },
  )

  it('are not looked for at the cap, which the index leaves out', async () => {
    expect(await indexesUsed(providerUnavailableStamp(PROVIDER_RETRY_MAX_ATTEMPTS))).not.toContain(INDEX)
  })

  it('are the ones whose last reading the provider could not take, long enough ago, and that have none since', async () => {
    const company = await seedCompany()
    const stamp = providerUnavailableStamp(1)
    const due = await insertReceived(company, { stamp, extractedAt: '2026-12-01T10:00:00Z' })
    await insertReceived(company, { stamp, extractedAt: '2026-12-01T13:00:00Z' })
    await insertReceived(company, { stamp, extractedAt: '2026-12-01T10:00:00Z', reading: { totals: { total: 100 } } })
    await insertReceived(company, { stamp: 'failed:no_raw_text', extractedAt: '2026-12-01T10:00:00Z' })

    const { rows } = await getPool().query<{ items: { id: string }[] }>(
      `SELECT waiting.items FROM (${candidates(100_000)}) waiting WHERE waiting.company_id = $4`,
      [stamp, CUTOFF, SINCE, company.companyId],
    )
    expect(rows.flatMap((row) => row.items.map((item) => item.id))).toEqual([due])
  })
})
