import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool, withUserContext } from './setup'
import { insertAuthUser, insertPostedJournalEntry, seedCompany } from './fixtures'

/**
 * pg-real for migration 20260901130000: the WORM integrity ledger that
 * replaces document_attachments.last_integrity_check_at.
 *
 * The bug being closed: enforce_period_lock_documents() (migration 017) is
 * BEFORE INSERT OR UPDATE FOR EACH ROW with no OLD/NEW comparison, so the
 * nightly cron's stamp UPDATE was rejected for every document linked to an
 * entry in a closed or locked period. Because the queue sorted on that same
 * column NULLS FIRST, the rejected rows returned to the head of the queue
 * every night and the batch sat at 200 of 200 rejected. Migration 017 is
 * legally required and stays untouched, so the check moved to its own table:
 * the assertions below pin BOTH halves, that the old UPDATE is still blocked
 * and that the same document can now be integrity-checked.
 */

function makeHash(): string {
  return randomUUID().replace(/-/g, '').padEnd(64, '0')
}

async function attachDocument(params: {
  userId: string
  companyId: string
  journalEntryId: string | null
  fileName?: string
}): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, journal_entry_id, file_name, mime_type,
        file_size_bytes, storage_path, sha256_hash, upload_source)
     VALUES ($1, $2, $3, $4, $5, 'application/pdf', 1024, $6, $7, 'file_upload')`,
    [
      id,
      params.userId,
      params.companyId,
      params.journalEntryId,
      params.fileName ?? 'underlag.pdf',
      `documents/${params.companyId}/${id}.pdf`,
      makeHash(),
    ],
  )
  return id
}

async function recordCheck(params: {
  companyId: string
  documentId: string
  checkedAt?: string
  result?: 'passed' | 'hash_mismatch' | 'object_missing' | 'unreadable'
}): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.document_integrity_checks
       (company_id, document_id, checked_at, expected_sha256, computed_sha256,
        storage_path, result)
     VALUES ($1, $2, COALESCE($3::timestamptz, now()), $4, $4, 'documents/x.pdf', $5)
     RETURNING id`,
    [
      params.companyId,
      params.documentId,
      params.checkedAt ?? null,
      makeHash(),
      params.result ?? 'passed',
    ],
  )
  return rows[0].id
}

/** Company + posted entry + anchored document, with the period then sealed. */
async function seedSealedDocument(seal: 'closed' | 'locked'): Promise<{
  userId: string
  companyId: string
  documentId: string
}> {
  // Seed open: the period-lock triggers block inserting a posted entry and an
  // anchored document into an already-sealed period.
  const s = await seedCompany()
  const entryId = await insertPostedJournalEntry({
    userId: s.userId,
    companyId: s.companyId,
    fiscalPeriodId: s.fiscalPeriodId,
    voucherNumber: 1,
  })
  const documentId = await attachDocument({
    userId: s.userId,
    companyId: s.companyId,
    journalEntryId: entryId,
  })

  await getPool().query(
    seal === 'closed'
      ? `UPDATE public.fiscal_periods SET is_closed = true, closed_at = now() WHERE id = $1`
      : `UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`,
    [s.fiscalPeriodId],
  )

  return { userId: s.userId, companyId: s.companyId, documentId }
}

describe('document_integrity_checks: the locked-period write path', () => {
  it('still refuses the legacy stamp on a document in a CLOSED period', async () => {
    const { documentId } = await seedSealedDocument('closed')

    await expect(
      getPool().query(
        `UPDATE public.document_attachments SET last_integrity_check_at = now() WHERE id = $1`,
        [documentId],
      ),
    ).rejects.toThrow(/locked\/closed fiscal period/)
  })

  it('still refuses the legacy stamp on a document in a LOCKED period', async () => {
    const { documentId } = await seedSealedDocument('locked')

    await expect(
      getPool().query(
        `UPDATE public.document_attachments SET last_integrity_check_at = now() WHERE id = $1`,
        [documentId],
      ),
    ).rejects.toThrow(/locked\/closed fiscal period/)
  })

  it('lets the same closed-period document be integrity-checked', async () => {
    const { companyId, documentId } = await seedSealedDocument('closed')

    await recordCheck({ companyId, documentId })

    const { rows } = await getPool().query<{ result: string; document_id: string }>(
      `SELECT result, document_id FROM public.document_integrity_checks WHERE document_id = $1`,
      [documentId],
    )
    expect(rows).toEqual([{ result: 'passed', document_id: documentId }])
  })

  it('lets the same locked-period document be integrity-checked', async () => {
    const { companyId, documentId } = await seedSealedDocument('locked')

    await recordCheck({ companyId, documentId, result: 'hash_mismatch' })

    const { rows } = await getPool().query<{ result: string }>(
      `SELECT result FROM public.document_integrity_checks WHERE document_id = $1`,
      [documentId],
    )
    expect(rows.map((r) => r.result)).toEqual(['hash_mismatch'])
  })

  it('keeps the sealed document in the queue until a check row exists', async () => {
    const { documentId } = await seedSealedDocument('closed')

    const queued = async () => {
      const { rows } = await getPool().query<{ id: string }>(
        `SELECT id FROM public.next_documents_for_integrity_check(1000) WHERE id = $1`,
        [documentId],
      )
      return rows.length
    }

    expect(await queued()).toBe(1)

    const { rows: doc } = await getPool().query<{ company_id: string }>(
      `SELECT company_id FROM public.document_attachments WHERE id = $1`,
      [documentId],
    )
    await recordCheck({ companyId: doc[0].company_id, documentId })

    // Still in the table (the queue is least-recently-checked, not
    // check-once), but it now carries a checked_at instead of NULL.
    const { rows } = await getPool().query<{ last_checked_at: string | null }>(
      `SELECT last_checked_at FROM public.next_documents_for_integrity_check(1000) WHERE id = $1`,
      [documentId],
    )
    expect(rows[0]?.last_checked_at ?? null).not.toBeNull()
  })
})

describe('next_documents_for_integrity_check ordering', () => {
  it('returns never-checked documents before the least recently checked', async () => {
    const s = await seedCompany()
    const never = await attachDocument({
      userId: s.userId,
      companyId: s.companyId,
      journalEntryId: null,
      fileName: 'never.pdf',
    })
    const stale = await attachDocument({
      userId: s.userId,
      companyId: s.companyId,
      journalEntryId: null,
      fileName: 'stale.pdf',
    })
    const fresh = await attachDocument({
      userId: s.userId,
      companyId: s.companyId,
      journalEntryId: null,
      fileName: 'fresh.pdf',
    })
    await recordCheck({ companyId: s.companyId, documentId: stale, checkedAt: '2026-01-01' })
    await recordCheck({ companyId: s.companyId, documentId: fresh, checkedAt: '2026-08-31' })

    const { rows } = await getPool().query<{ id: string }>(
      `SELECT id FROM public.next_documents_for_integrity_check(1000)`,
    )
    const mine = rows.map((r) => r.id).filter((id) => [never, stale, fresh].includes(id))
    expect(mine).toEqual([never, stale, fresh])
  })

  it('takes an unreadable outcome (migration 20261113041501) and puts the document behind the never-checked and older ones', async () => {
    const s = await seedCompany()
    const never = await attachDocument({ userId: s.userId, companyId: s.companyId, journalEntryId: null, fileName: 'never.pdf' })
    const older = await attachDocument({ userId: s.userId, companyId: s.companyId, journalEntryId: null, fileName: 'older.pdf' })
    const refused = await attachDocument({ userId: s.userId, companyId: s.companyId, journalEntryId: null, fileName: 'refused.pdf' })
    await recordCheck({ companyId: s.companyId, documentId: older, checkedAt: '2026-01-01' })
    // Storage refused it tonight: before the migration this row could not be written, and it headed the queue every night.
    await recordCheck({ companyId: s.companyId, documentId: refused, result: 'unreadable' })

    const { rows } = await getPool().query<{ id: string }>(`SELECT id FROM public.next_documents_for_integrity_check(1000)`)
    const mine = rows.map((r) => r.id).filter((id) => [never, older, refused].includes(id))
    expect(mine).toEqual([never, older, refused])
  })

  it('reads only the newest check per document', async () => {
    const s = await seedCompany()
    const documentId = await attachDocument({
      userId: s.userId,
      companyId: s.companyId,
      journalEntryId: null,
    })
    await recordCheck({ companyId: s.companyId, documentId, checkedAt: '2026-01-01' })
    await recordCheck({ companyId: s.companyId, documentId, checkedAt: '2026-08-31' })

    const { rows } = await getPool().query<{ last_checked_at: Date }>(
      `SELECT last_checked_at FROM public.next_documents_for_integrity_check(1000) WHERE id = $1`,
      [documentId],
    )
    expect(new Date(rows[0].last_checked_at).toISOString().slice(0, 10)).toBe('2026-08-31')
  })

  it('honours p_limit and clamps it to a sane range', async () => {
    const one = await getPool().query(`SELECT * FROM public.next_documents_for_integrity_check(1)`)
    expect(one.rows.length).toBeLessThanOrEqual(1)

    // 0 and negatives clamp up to 1 rather than returning nothing, and the
    // upper clamp keeps a runaway env override from scanning the world.
    const zero = await getPool().query(`SELECT * FROM public.next_documents_for_integrity_check(0)`)
    expect(zero.rows.length).toBeLessThanOrEqual(1)
    const huge = await getPool().query(
      `SELECT * FROM public.next_documents_for_integrity_check(999999)`,
    )
    expect(huge.rows.length).toBeLessThanOrEqual(1000)
  })

  it('is executable by service_role only', async () => {
    const { rows } = await getPool().query<{ role: string; ok: boolean }>(
      `SELECT r.role,
              has_function_privilege(r.role, 'public.next_documents_for_integrity_check(integer)', 'execute') AS ok
         FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(role)`,
    )
    expect(Object.fromEntries(rows.map((r) => [r.role, r.ok]))).toEqual({
      anon: false,
      authenticated: false,
      service_role: true,
    })
  })
})

/**
 * 20261204070100 reads the batch from idx_document_attachments_integrity_queue
 * (20261204070000) instead of ordering every current document: the shipped
 * body scanned the whole table, probed the ledger once per document and
 * sorted all of them, so its cost grew with every document stored until the
 * call passed the 8 s statement timeout and the nightly check did not run.
 * The answer must not move: the shipped body of 20260901130000 runs next to
 * the function on the same rows, in one statement so both see the same
 * snapshot.
 *
 * The documents and their checks are seeded inside a transaction that is
 * rolled back, dated in 1990 and 1991 so they lead both halves of the queue,
 * a minute apart so no two tie: the order and the cut at the limit are the
 * same whichever plan reads them. Every other document in the database is
 * given a check dated 2999 in that transaction, so the seeded ones lead
 * however many documents the other suites left behind.
 */
describe('next_documents_for_integrity_check reads its batch from an index (20261204070100)', () => {
  const shippedBody = readFileSync(
    new URL('../../supabase/migrations/20260901130000_document_integrity_checks.sql', import.meta.url),
    'utf8',
  )
    .split('CREATE OR REPLACE FUNCTION public.next_documents_for_integrity_check')[1]!
    .split('AS $$')[1]!
    .split('$$;')[0]!
    .trim()
    .replace(/;$/, '')
    .replaceAll('p_limit', '$1::int')

  let company: { userId: string; companyId: string }

  beforeAll(async () => {
    company = await seedCompany()
  })

  interface Seeded {
    /** The current versions in the order the queue owes them: never checked by age, then by newest check. */
    queueOrder: string[]
    /** Superseded versions: never queued, checked or not. */
    superseded: string[]
  }

  /** Seeds on one client in an open transaction. The caller rolls back. */
  async function seed(client: PoolClient): Promise<Seeded> {
    // Every document other suites left behind gets a check dated 2999: it leaves the never-checked half and goes to
    // the back of the other one, so the seeded documents lead both halves however many documents the database holds.
    await client.query(
      `INSERT INTO public.document_integrity_checks
         (company_id, document_id, checked_at, expected_sha256, computed_sha256, storage_path, result)
       SELECT d.company_id, d.id, '2999-01-01', d.sha256_hash, d.sha256_hash, d.storage_path, 'passed'
         FROM public.document_attachments d
        WHERE NOT EXISTS (SELECT 1 FROM public.document_integrity_checks c WHERE c.document_id = d.id)`,
    )
    let minute = 0
    const doc = async (isCurrent = true) => {
      const id = randomUUID()
      await client.query(
        `INSERT INTO public.document_attachments
           (id, user_id, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source, is_current_version, created_at)
         VALUES ($1, $2, $3, 'underlag.pdf', 'application/pdf', 1024, $4, $5, 'file_upload', $6, $7)`,
        [id, company.userId, company.companyId, `documents/${company.companyId}/${id}.pdf`, makeHash(), isCurrent, new Date(Date.UTC(1990, 0, 1, 0, minute++)).toISOString()],
      )
      return id
    }
    const check = async (documentId: string, minuteOf1991: number, result = 'passed') => {
      await client.query(
        `INSERT INTO public.document_integrity_checks
           (company_id, document_id, checked_at, expected_sha256, computed_sha256, storage_path, result)
         VALUES ($1, $2, $3, $4, $4, 'documents/x.pdf', $5)`,
        [company.companyId, documentId, new Date(Date.UTC(1991, 0, 1, 0, minuteOf1991)).toISOString(), makeHash(), result],
      )
    }

    // Checked and never-checked documents interleave in created_at order: the walk passes the checked ones.
    const checkedAt5 = await doc()
    const never1 = await doc()
    const checkedTwice = await doc()
    const never2 = await doc()
    const supersededNever = await doc(false)
    const unreadableAt3 = await doc()
    const never3 = await doc()
    const supersededChecked = await doc(false)
    const checkedAt2 = await doc()
    const never4 = await doc()
    const never5 = await doc()
    const checkedAt6 = await doc()
    await check(checkedAt5, 5)
    await check(checkedTwice, 1)
    await check(checkedTwice, 8)
    await check(unreadableAt3, 3, 'unreadable')
    await check(supersededChecked, 0)
    await check(checkedAt2, 2)
    await check(checkedAt6, 6)

    return {
      queueOrder: [never1, never2, never3, never4, never5, checkedAt2, unreadableAt3, checkedAt5, checkedAt6, checkedTwice],
      superseded: [supersededNever, supersededChecked],
    }
  }

  /** Seeds, then runs fn as the service role in the same transaction, which is rolled back. `before` runs first, as the superuser. */
  async function seeded<T>(fn: (client: PoolClient, rows: Seeded) => Promise<T>, before: string[] = []): Promise<T> {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      for (const statement of before) await client.query(statement)
      const rows = await seed(client)
      await client.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true)`)
      await client.query('SET LOCAL ROLE service_role')
      return await fn(client, rows)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  }

  it('answers as the shipped body did, row for row and in order, at every limit', async () => {
    const { compared, rows } = await seeded(async (client, rows) => {
      const mine = [...rows.queueOrder, ...rows.superseded]
      const compared: Array<{ limit: number | null; before: string[]; after: string[] }> = []
      for (const limit of [null, -1, 0, 1, 2, 4, 5, 6, 7, 1000, 5000]) {
        const { rows: answer } = await client.query<{ before: string[]; after: string[] }>(
          `SELECT
             (SELECT coalesce(array_agg(o.id), '{}') FROM (${shippedBody}) o) AS before,
             (SELECT coalesce(array_agg(f.id ORDER BY f.n), '{}')
                FROM public.next_documents_for_integrity_check($1)
                  WITH ORDINALITY AS f(id, user_id, company_id, storage_path, sha256_hash, file_name, last_checked_at, n)) AS after`,
          [limit],
        )
        compared.push({
          limit,
          before: answer[0]!.before.filter((id) => mine.includes(id)),
          after: answer[0]!.after.filter((id) => mine.includes(id)),
        })
      }
      return { compared, rows }
    })
    for (const { limit, before, after } of compared) expect(after, `limit ${limit}`).toEqual(before)
    // The seed reaches both steps: never-checked by age, then by the newest check; never a superseded version.
    expect(compared.find((c) => c.limit === 1000)!.after).toEqual(rows.queueOrder)
    expect(compared.find((c) => c.limit === 2)!.after).toEqual(rows.queueOrder.slice(0, 2))
  })

  it('walks the index in created_at order and stops at the batch: no sort, no scan of the whole table', async () => {
    interface Node { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Actual Rows'?: number; Plans?: Node[] }
    const notices: string[] = []
    const onNotice = (notice: { message?: string }) => {
      if (notice.message) notices.push(notice.message)
    }
    await seeded(
      async (client) => {
        client.on('notice', onNotice)
        try {
          await client.query('SELECT count(*) FROM public.next_documents_for_integrity_check(3)')
        } finally {
          client.off('notice', onNotice)
        }
      },
      [
        // auto_explain's settings are the superuser's to set: before the role changes.
        ...['log_min_duration = 0', 'log_nested_statements = on', 'log_analyze = on', 'log_format = json', 'log_level = notice'].map((s) => `SET LOCAL auto_explain.${s}`),
        // A table this small is cheaper to read whole, or to hash: priced out to show the shape a large table gets
        // (the plan the function gets on 600,000 documents, with every setting at its default).
        ...['enable_seqscan', 'enable_bitmapscan', 'enable_hashjoin', 'enable_mergejoin'].map((s) => `SET LOCAL ${s} = off`),
      ],
    )
    const plans = notices
      .filter((m) => m.includes('"Plan"'))
      .map((m) => JSON.parse(m.slice(m.indexOf('{'))) as { 'Query Text': string; Plan: Node })
    const neverChecked = plans.find((p) => p['Query Text'].includes('NOT EXISTS'))
    expect(neverChecked, 'the never-checked step ran').toBeDefined()
    const nodes: Node[] = []
    const visit = (node: Node) => {
      nodes.push(node)
      for (const child of node.Plans ?? []) visit(child)
    }
    visit(neverChecked!.Plan)
    expect(nodes.map((n) => n['Node Type'])).not.toContain('Sort')
    const documentScans = nodes.filter((n) => n['Relation Name'] === 'document_attachments')
    const queueWalk = documentScans.find((n) => n['Index Name'] === 'idx_document_attachments_integrity_queue')
    expect(queueWalk, 'the walk reads the queue index').toBeDefined()
    // Three never-checked documents come after three checked ones in created_at order: six entries, then it stops.
    expect(queueWalk!['Actual Rows']).toBe(6)
    // The table itself is read for the batch only, by id: through the primary key, or through the (id, company_id)
    // key of 20261211063010, which costs the same on a table this small, so the planner may take either.
    const batchReads = documentScans.filter((n) => n !== queueWalk).map((n) => n['Index Name'])
    expect(batchReads).toHaveLength(1)
    expect(['document_attachments_pkey', 'document_attachments_id_company_id_key']).toContain(batchReads[0])
    // The batch was full, so the least-recently-checked step never ran.
    expect(plans.some((p) => p['Query Text'].includes('CROSS JOIN LATERAL'))).toBe(false)
  })

  it("is the queue's alone: a company's newest current documents are never read through it", async () => {
    // GET /api/documents reads a company's newest current documents. Through an index keyed on created_at, a company
    // whose documents are all old is found only after every other company's newer row: the queue's index is keyed
    // on the UTC time instead, which only the queue orders by. A sort is priced out, so an index on created_at
    // would be taken here.
    interface Node { 'Index Name'?: string; Plans?: Node[] }
    const client = await getClient()
    try {
      await client.query('BEGIN')
      for (const setting of ['enable_seqscan', 'enable_bitmapscan', 'enable_sort']) await client.query(`SET LOCAL ${setting} = off`)
      const { rows } = await client.query<{ 'QUERY PLAN': Array<{ Plan: Node }> }>(
        `EXPLAIN (FORMAT JSON)
         SELECT * FROM public.document_attachments
          WHERE company_id = $1 AND is_current_version = true
          ORDER BY created_at DESC
          LIMIT 50`,
        [company.companyId],
      )
      const indexes: string[] = []
      const visit = (node: Node) => {
        if (node['Index Name']) indexes.push(node['Index Name'])
        for (const child of node.Plans ?? []) visit(child)
      }
      visit(rows[0]!['QUERY PLAN'][0]!.Plan)
      expect(indexes).not.toContain('idx_document_attachments_integrity_queue')
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })
})

describe('document_integrity_checks: RLS and grants', () => {
  let userId: string
  let companyId: string
  let documentId: string

  beforeAll(async () => {
    const s = await seedCompany()
    userId = s.userId
    companyId = s.companyId
    documentId = await attachDocument({
      userId,
      companyId,
      journalEntryId: null,
      fileName: 'rls.pdf',
    })
    await recordCheck({ companyId, documentId })
  })

  it('lets a company member read its own ledger rows', async () => {
    const rows = await withUserContext(userId, async (client) => {
      const res = await client.query<{ document_id: string }>(
        `SELECT document_id FROM public.document_integrity_checks WHERE company_id = $1`,
        [companyId],
      )
      return res.rows
    })
    expect(rows).toEqual([{ document_id: documentId }])
  })

  it('hides them from a user outside the company', async () => {
    const outsiderId = await insertAuthUser()
    const rows = await withUserContext(outsiderId, async (client) => {
      const res = await client.query(
        `SELECT id FROM public.document_integrity_checks WHERE company_id = $1`,
        [companyId],
      )
      return res.rows
    })
    expect(rows).toHaveLength(0)
  })

  it('has no INSERT/UPDATE/DELETE policy: only the service role appends', async () => {
    const { rows } = await getPool().query<{ polcmd: string }>(
      `SELECT polcmd FROM pg_policy
        WHERE polrelid = 'public.document_integrity_checks'::regclass`,
    )
    // 'r' = SELECT. Anything else would be a write policy.
    expect(rows.map((r) => r.polcmd)).toEqual(['r'])

    const rls = await getPool().query<{ relrowsecurity: boolean }>(
      `SELECT relrowsecurity FROM pg_class WHERE oid = 'public.document_integrity_checks'::regclass`,
    )
    expect(rls.rows[0].relrowsecurity).toBe(true)
  })

  it('grants only what each role needs: member reads, cron appends, nobody updates', async () => {
    const { rows } = await getPool().query<{
      role: string
      can_select: boolean
      can_insert: boolean
      can_update: boolean
      can_delete: boolean
    }>(
      `SELECT r.role,
              has_table_privilege(r.role, 'public.document_integrity_checks', 'SELECT') AS can_select,
              has_table_privilege(r.role, 'public.document_integrity_checks', 'INSERT') AS can_insert,
              has_table_privilege(r.role, 'public.document_integrity_checks', 'UPDATE') AS can_update,
              has_table_privilege(r.role, 'public.document_integrity_checks', 'DELETE') AS can_delete
         FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(role)`,
    )
    const byRole = Object.fromEntries(
      rows.map((r) => [
        r.role,
        {
          select: r.can_select,
          insert: r.can_insert,
          update: r.can_update,
          delete: r.can_delete,
        },
      ]),
    )
    expect(byRole).toEqual({
      anon: { select: false, insert: false, update: false, delete: false },
      authenticated: { select: true, insert: false, update: false, delete: false },
      // Append-only: even the cron's role cannot rewrite or erase a check.
      service_role: { select: true, insert: true, update: false, delete: false },
    })
  })

  it('rejects an authenticated INSERT even inside the user own company', async () => {
    await withUserContext(userId, async (client) => {
      await expect(
        client.query(
          `INSERT INTO public.document_integrity_checks
             (company_id, document_id, expected_sha256, storage_path, result)
           VALUES ($1, $2, $3, 'documents/x.pdf', 'passed')`,
          [companyId, documentId, makeHash()],
        ),
      ).rejects.toThrow(/permission denied|row-level security/i)
    })
  })

  it('is append-only: an UPDATE raises in this table own voice', async () => {
    // Not the shared audit_log_immutable() message. "Audit log entries cannot
    // be modified" from a table that is not the audit log misleads whoever
    // reads the log, and app/api/transactions/[id]/route.ts pattern-matches
    // that exact string as an audit-log signal.
    await expect(
      getPool().query(
        `UPDATE public.document_integrity_checks SET result = 'passed' WHERE document_id = $1`,
        [documentId],
      ),
    ).rejects.toThrow(/Document integrity check entries cannot be modified or deleted/i)
  })

  it('rejects an unknown result value', async () => {
    await expect(
      getPool().query(
        `INSERT INTO public.document_integrity_checks
           (company_id, document_id, expected_sha256, storage_path, result)
         VALUES ($1, $2, $3, 'documents/x.pdf', 'probably_fine')`,
        [companyId, documentId, makeHash()],
      ),
    ).rejects.toThrow(/document_integrity_checks_result_check|violates check constraint/)
  })

  it('carries the indexes the queue and the tenant read need', async () => {
    const { rows } = await getPool().query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'document_integrity_checks'
        ORDER BY indexname`,
    )
    expect(rows.map((r) => r.indexname)).toContain('idx_document_integrity_checks_document')
    expect(rows.map((r) => r.indexname)).toContain('idx_document_integrity_checks_company')

    // The queue's walk over the never-checked documents (20261204070000): current versions, by their UTC creation
    // time, holding what the walk reads.
    const { rows: queue } = await getPool().query<{ indexdef: string; valid: boolean }>(
      `SELECT pg_get_indexdef(i.indexrelid) AS indexdef, i.indisvalid AS valid
         FROM pg_index i
        WHERE i.indexrelid = 'public.idx_document_attachments_integrity_queue'::regclass`,
    )
    expect(queue).toHaveLength(1)
    expect(queue[0]!.valid).toBe(true)
    // pg_get_indexdef spells the key either way, depending on the server version.
    expect(queue[0]!.indexdef).toMatch(
      /ON public\.document_attachments USING btree \(\(?(timezone\('UTC'::text, created_at\)|created_at AT TIME ZONE 'UTC'::text)\)?\) INCLUDE \(id, created_at\) WHERE \(?is_current_version( = true)?\)?$/,
    )
  })

  it('retires the index that served the old queue', async () => {
    // idx_document_attachments_integrity_check (20260330120000) indexed
    // last_integrity_check_at for the cron's old ORDER BY. That query is gone
    // and the column is frozen, so the index was pure write cost on the
    // busiest document table. If it comes back, so has a writer to the legacy
    // column, which is the thing migration 017 rejects.
    const { rows } = await getPool().query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'document_attachments'`,
    )
    expect(rows.map((r) => r.indexname)).not.toContain('idx_document_attachments_integrity_check')
  })

  it('keeps the legacy column itself: historical values are evidence', async () => {
    const { rows } = await getPool().query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'document_attachments'
          AND column_name = 'last_integrity_check_at'`,
    )
    expect(rows).toHaveLength(1)
  })
})
