import { randomUUID } from 'crypto'
import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient } from './setup'
import { seedCompany } from './fixtures'

/**
 * Work lists chosen inside the database leave an archived (deleted) company
 * out (20261220190500): reading documents, the document job queue, and the
 * completion of imported invoice rows. The TypeScript jobs do it through
 * lib/company/live-company.ts, which a SQL function cannot call; a live
 * company means the same here, companies.archived_at is null.
 *
 * Every test gives an archived and a live company the same rows, the archived
 * one's first in line, and asks for one: the live company's comes back. Then
 * the archived company is taken back, and its rows are in line again as they
 * were. All in a transaction that is rolled back, with dates no other file
 * uses, so the queues that span every company never meet another file's rows.
 */
interface Company {
  userId: string
  companyId: string
}

const FIRST = '2998-01-02T00:00:00Z'
const SECOND = '2998-01-01T00:00:00Z'
const LONG_DUE = '1997-01-01T00:00:00Z'
const DUE = '1997-06-01T00:00:00Z'
const AS_OF = '1998-01-01T00:00:00Z'

async function withArchivedAndLive(fn: (client: PoolClient, archived: Company, live: Company) => Promise<void>): Promise<void> {
  const [archived, live] = [await seedCompany(), await seedCompany()]
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [archived.companyId])
    await fn(client, archived, live)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

const takeBack = (client: PoolClient, company: Company) =>
  client.query(`UPDATE public.companies SET archived_at = NULL WHERE id = $1`, [company.companyId])

/** As the scheduled jobs call it: the service role, with its own rights on every table the function reads. */
async function asService<Row extends object>(client: PoolClient, sql: string, params: unknown[] = []): Promise<Row[]> {
  await client.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true)`)
  await client.query(`SET LOCAL ROLE service_role`)
  const { rows } = await client.query<Row>(sql, params)
  await client.query(`RESET ROLE`)
  return rows
}

async function insertDocument(
  client: PoolClient,
  company: Company,
  p: { createdAt?: string; readAt?: string; readError?: string; docType?: string } = {},
): Promise<string> {
  const id = randomUUID()
  await client.query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source,
        created_at, pages_read_at, read_error, doc_type, page_count)
     VALUES ($1, $2, $3, 'underlag.pdf', 'application/pdf', 1024, $4, $5, 'file_upload', coalesce($6::timestamptz, now()), $7, $8, $9, $10)`,
    [
      id, company.userId, company.companyId, `documents/${company.companyId}/${id}.pdf`, randomUUID().replace(/-/g, '').padEnd(64, '0'),
      p.createdAt ?? null, p.readAt ?? null, p.readError ?? null, p.docType ?? null, p.docType ? 3 : null,
    ],
  )
  return id
}

const insertReadJob = (client: PoolClient, company: Company, documentId: string, runAfter: string) =>
  client.query(`INSERT INTO public.document_jobs (company_id, document_id, kind, run_after) VALUES ($1, $2, 'read', $3)`, [company.companyId, documentId, runAfter])

async function insertConsent(client: PoolClient, company: Company): Promise<string> {
  const id = randomUUID()
  await client.query(
    `INSERT INTO public.provider_consents (id, company_id, name, status, provider, org_number) VALUES ($1, $2, 'Synthetic consent', 1, 'fortnox', $3)`,
    [id, company.companyId, `synthetic-${id}`],
  )
  await client.query(`INSERT INTO public.provider_consent_tokens (consent_id, provider, access_token) VALUES ($1, 'fortnox', 'synthetic-token')`, [id])
  return id
}

/** A place in the invoice row queue, due since `dueSince`. */
async function insertCompletionWork(client: PoolClient, company: Company, dueSince: string): Promise<void> {
  const consentId = await insertConsent(client, company)
  await client.query(
    `INSERT INTO public.invoice_completion_work (company_id, user_id, consent_id, provider, account_key, next_page, next_attempt_at)
     VALUES ($1, $2, $3, 'fortnox', $4, 1, $5)`,
    [company.companyId, company.userId, consentId, `synthetic${consentId}`, dueSince],
  )
}

/** An imported invoice that came without its rows: work for the completion. */
async function insertInvoiceWithoutRows(client: PoolClient, company: Company): Promise<void> {
  const customerId = randomUUID()
  await client.query(`INSERT INTO public.customers (id, user_id, company_id, name, customer_type) VALUES ($1, $2, $3, 'Synthetic customer', 'swedish_business')`, [
    customerId, company.userId, company.companyId,
  ])
  await client.query(
    `INSERT INTO public.invoices (user_id, company_id, customer_id, invoice_number, document_type, invoice_date, due_date,
       currency, subtotal, vat_amount, total, vat_treatment, vat_rate, status)
     VALUES ($1, $2, $3, 'utan-rader', 'invoice', '2026-09-01', '2026-10-01', 'SEK', 1250, 0, 1250, 'standard_25', 25, 'sent')`,
    [company.userId, company.companyId, customerId],
  )
}

describe('archived companies: documents', () => {
  it('document_backfill_candidates: an unread document', async () => {
    await withArchivedAndLive(async (client, archived, live) => {
      const theirs = await insertDocument(client, archived, { createdAt: FIRST })
      const ours = await insertDocument(client, live, { createdAt: SECOND })
      const next = () => asService<{ id: string }>(client, `SELECT id FROM public.document_backfill_candidates(1)`)
      expect(await next()).toEqual([{ id: ours }])
      await takeBack(client, archived)
      expect(await next()).toEqual([{ id: theirs }])
    })
  })

  it('document_retry_candidates: a document to read again', async () => {
    await withArchivedAndLive(async (client, archived, live) => {
      const theirs = await insertDocument(client, archived, { readAt: LONG_DUE, readError: 'partial:budget' })
      const ours = await insertDocument(client, live, { readAt: DUE, readError: 'partial:budget' })
      const next = () => asService<{ id: string }>(client, `SELECT id FROM public.document_retry_candidates(ARRAY['partial:budget'], 1)`)
      expect(await next()).toEqual([{ id: ours }])
      await takeBack(client, archived)
      expect(await next()).toEqual([{ id: theirs }])
    })
  })

  it('claim_document_jobs: queued jobs, however many, and also when nothing else is due', async () => {
    await withArchivedAndLive(async (client, archived, live) => {
      const theirs = [await insertDocument(client, archived), await insertDocument(client, archived)]
      for (const id of theirs) await insertReadJob(client, archived, id, LONG_DUE)
      const ours = await insertDocument(client, live)
      await insertReadJob(client, live, ours, DUE)
      const claim = async () =>
        (await asService<{ document_id: string }>(client, `SELECT document_id FROM public.claim_document_jobs(10, 'worker', $1)`, [AS_OF])).map((job) => job.document_id)
      expect(await claim()).toEqual([ours])
      // Only the archived company's are left: the claim that takes the oldest of anyone leaves them too.
      expect(await claim()).toEqual([])
      const { rows } = await client.query(`SELECT DISTINCT status, attempts FROM public.document_jobs WHERE company_id = $1`, [archived.companyId])
      expect(rows).toEqual([{ status: 'queued', attempts: 0 }])
      await takeBack(client, archived)
      expect((await claim()).sort()).toEqual([...theirs].sort())
    })
  })

  it('enqueue_missing_document_extractions: a typed document without its fields', async () => {
    await withArchivedAndLive(async (client, archived, live) => {
      const theirs = await insertDocument(client, archived, { createdAt: FIRST, docType: 'agreement.loan' })
      const ours = await insertDocument(client, live, { createdAt: SECOND, docType: 'agreement.loan' })
      const enqueueOne = async () => {
        expect(await asService(client, `SELECT public.enqueue_missing_document_extractions(NULL, 1) AS queued`)).toEqual([{ queued: 1 }])
        const { rows } = await client.query<{ document_id: string }>(
          `SELECT document_id FROM public.document_jobs WHERE kind = 'extract' AND document_id = ANY ($1::uuid[])`, [[theirs, ours]],
        )
        return rows.map((row) => row.document_id)
      }
      expect(await enqueueOne()).toEqual([ours])
      // Named in the list of companies, it is left out all the same.
      expect(await asService(client, `SELECT public.enqueue_missing_document_extractions($1::uuid[], 1) AS queued`, [[archived.companyId]])).toEqual([{ queued: 0 }])
      await takeBack(client, archived)
      expect((await enqueueOne()).sort()).toEqual([theirs, ours].sort())
    })
  })
})

describe('archived companies: completion of imported invoice rows', () => {
  it('enqueue_invoice_completion_work: queues and marks live companies only', async () => {
    await withArchivedAndLive(async (client, archived, live) => {
      await insertConsent(client, archived)
      await insertConsent(client, live)
      const queued = async () => {
        await asService(client, `SELECT public.enqueue_invoice_completion_work()`)
        const { rows } = await client.query<{ company_id: string }>(
          `SELECT company_id FROM public.invoice_completion_work WHERE company_id = ANY ($1::uuid[])`, [[archived.companyId, live.companyId]],
        )
        return rows.map((row) => row.company_id)
      }
      expect(await queued()).toEqual([live.companyId])
      await takeBack(client, archived)
      expect((await queued()).sort()).toEqual([archived.companyId, live.companyId].sort())
    })
  })

  it('enqueue_invoice_completion_work: marks no archived company idle', async () => {
    await withArchivedAndLive(async (client, archived, live) => {
      await insertCompletionWork(client, archived, LONG_DUE)
      await insertCompletionWork(client, live, DUE)
      const idle = async () => {
        await asService(client, `SELECT public.enqueue_invoice_completion_work()`)
        const { rows } = await client.query<{ company_id: string }>(
          `SELECT company_id FROM public.invoice_completion_work WHERE company_id = ANY ($1::uuid[]) AND idle_until IS NOT NULL`, [[archived.companyId, live.companyId]],
        )
        return rows.map((row) => row.company_id)
      }
      expect(await idle()).toEqual([live.companyId])
      await takeBack(client, archived)
      expect((await idle()).sort()).toEqual([archived.companyId, live.companyId].sort())
    })
  })

  it('claim_invoice_completion_work: the next company to complete', async () => {
    await withArchivedAndLive(async (client, archived, live) => {
      for (const [company, dueSince] of [[archived, LONG_DUE], [live, DUE]] as const) {
        await insertCompletionWork(client, company, dueSince)
        await insertInvoiceWithoutRows(client, company)
      }
      // Another file's companies in the queue are excluded, as a run excludes the ones it has visited.
      const { rows: others } = await client.query<{ company_id: string }>(
        `SELECT company_id FROM public.invoice_completion_work WHERE company_id <> ALL ($1::uuid[])`, [[archived.companyId, live.companyId]],
      )
      const claim = () =>
        asService<{ company_id: string | null }>(client, `SELECT company_id FROM public.claim_invoice_completion_work(gen_random_uuid(), $1::uuid[])`, [
          others.map((row) => row.company_id),
        ])
      expect(await claim()).toEqual([{ company_id: live.companyId }])
      expect(await claim()).toEqual([{ company_id: null }])
      await takeBack(client, archived)
      expect(await claim()).toEqual([{ company_id: archived.companyId }])
    })
  })
})
