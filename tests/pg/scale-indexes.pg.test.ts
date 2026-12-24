import { describe, expect, it } from 'vitest'
import { getClient, getPool } from './setup'

/**
 * The indexes of 2026-11-12 (migrations 20261112214701 to 20261112214705)
 * serve the statements they were built for; the read cron's backfill since
 * 20261115130917 dropped the older index its function's plan preferred, and
 * the run ledger's last report since 20261223110000.
 *
 * Each of those statements read a whole table on production because no index
 * matched it: a lookup by a column with no index, a foreign-key check on a
 * child with no index on the key, a cron's "next rows to work on" across all
 * companies. An index only helps if the planner can use it for the statement
 * as the application sends it, and for a partial index that means proving the
 * index predicate from the statement's own WHERE clause on a generic plan
 * (SQL functions and prepared statements never see the parameter values).
 * That proof is what this file checks: the statement is planned the way it
 * runs in production, with sequential scans, bitmap scans and sorts priced
 * out, and the plan must name the index, or, for a company's rows, read them
 * through an index that starts with company_id.
 *
 * A statement is planned on a copy of its table (statementPlan): the same
 * columns and indexes, never analyzed, which the planner sizes at ten pages.
 * On the table itself the plan turns on what the files before this one left
 * there: once autovacuum has counted a table empty, or at one row, every index
 * scan that returns the rows a statement asks for costs the same, and the
 * planner keeps the newest index.
 * A function's statements name their table and are planned on it, so those
 * cases accept each index the planner may take there. Nothing is said about
 * speed: the before and after plans from production are in the migrations.
 */

interface PlanNode {
  'Node Type': string
  'Relation Name'?: string
  'Index Name'?: string
  'Index Cond'?: string
  Plans?: PlanNode[]
}

/** Priced out so the plan shows what an index can do for the statement, not what is cheapest on an empty table. */
const PLANNER_SETTINGS = ['enable_seqscan = off', 'enable_bitmapscan = off', 'enable_sort = off']

/** Every node of a plan, the root first. */
function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)]
}

function indexNames(node: PlanNode): string[] {
  return planNodes(node).flatMap((each) => (each['Index Name'] ? [each['Index Name']] : []))
}

/**
 * The generic plan of one statement, planned as a prepared statement with its
 * parameters unknown, on a copy of each table it names: the same columns, and
 * the same indexes under the same names and in the same order, made in pg_temp
 * and dropped with the transaction. The copy has never been analyzed, so the
 * planner sizes it at ten pages, whatever the files before this one and
 * autovacuum left in the table itself.
 */
async function statementPlan(sql: string, paramTypes: string[], args: string[]): Promise<PlanNode> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    let statement = sql
    for (const table of new Set([...sql.matchAll(/\bpublic\.(\w+)/g)].map((match) => match[1]))) {
      await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table})`)
      const { rows } = await client.query<{ definition: string }>(
        `SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index
          WHERE indrelid = $1::regclass AND indisvalid AND indisready AND indislive
          ORDER BY indexrelid`,
        [`public.${table}`],
      )
      for (const { definition } of rows) {
        const copy = definition.replace(` ON public.${table} USING `, ` ON pg_temp.${table} USING `)
        if (copy === definition) throw new Error(`not an index of public.${table}: ${definition}`)
        await client.query(copy)
      }
      statement = statement.replace(new RegExp(`\\bpublic\\.${table}\\b`, 'g'), `pg_temp.${table}`)
    }
    for (const setting of PLANNER_SETTINGS) await client.query(`SET LOCAL ${setting}`)
    await client.query('SET LOCAL plan_cache_mode = force_generic_plan')
    await client.query(`PREPARE scale_index_probe${paramTypes.length ? ` (${paramTypes.join(', ')})` : ''} AS ${statement}`)
    const { rows } = await client.query<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(
      `EXPLAIN (FORMAT JSON) EXECUTE scale_index_probe${args.length ? ` (${args.join(', ')})` : ''}`,
    )
    return rows[0]['QUERY PLAN'][0].Plan
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    // A prepared statement outlives the transaction and the pool reuses the connection.
    await client.query('DEALLOCATE scale_index_probe').catch(() => {})
    client.release()
  }
}

/** The indexes in the generic plan of one statement (statementPlan). */
async function statementIndexes(sql: string, paramTypes: string[], args: string[]): Promise<string[]> {
  return indexNames(await statementPlan(sql, paramTypes, args))
}

/** The first key column of a public index; the copies statementPlan plans on carry the names of the indexes they copy. */
async function leadingColumn(index: string): Promise<string | null> {
  const { rows } = await getPool().query<{ column: string }>(
    `SELECT a.attname AS column FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
      WHERE i.indexrelid = to_regclass(format('public.%I', $1::text))`,
    [index],
  )
  return rows[0]?.column ?? null
}

/**
 * How a statement reads `table`: each scan of it in the generic plan
 * (statementPlan), with the index it walks and that index's first key column,
 * and the plan's sorts.
 */
async function tableRead(sql: string, paramTypes: string[], args: string[], table: string) {
  const nodes = planNodes(await statementPlan(sql, paramTypes, args))
  const scans = await Promise.all(
    nodes
      .filter((node) => node['Relation Name'] === table)
      .map(async (node) => ({
        type: node['Node Type'],
        index: node['Index Name'] ?? null,
        leading: node['Index Name'] ? await leadingColumn(node['Index Name']) : null,
        cond: node['Index Cond'] ?? null,
      })),
  )
  return { scans, sorts: nodes.map((node) => node['Node Type']).filter((type) => type.endsWith('Sort')) }
}

/**
 * The indexes in the plans of the statements a function call runs, the SQL
 * function's own query included: auto_explain, preloaded in the
 * supabase/postgres image, reports nested statements to the client as
 * NOTICEs (the pattern of arkiv-folder-pages.pg.test.ts). `before` runs in the
 * same transaction, which is rolled back.
 */
async function functionIndexes(call: string, before: string[] = []): Promise<string[]> {
  const client = await getClient()
  const notices: string[] = []
  const onNotice = (notice: { message?: string }) => {
    if (notice.message) notices.push(notice.message)
  }
  client.on('notice', onNotice)
  try {
    await client.query('BEGIN')
    for (const statement of before) await client.query(statement)
    for (const setting of PLANNER_SETTINGS) await client.query(`SET LOCAL ${setting}`)
    for (const setting of ['log_min_duration = 0', 'log_nested_statements = on', 'log_format = json', 'log_level = notice']) {
      await client.query(`SET LOCAL auto_explain.${setting}`)
    }
    await client.query(call)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.off('notice', onNotice)
    client.release()
  }
  return notices
    .filter((message) => message.includes('"Plan"'))
    .flatMap((message) => indexNames((JSON.parse(message.slice(message.indexOf('{'))) as { Plan: PlanNode }).Plan))
}

const NO_ONE = `'00000000-0000-4000-8000-000000000001'::uuid`

describe('document_attachments: lookups and cron scans', () => {
  it('finds the document behind a proxied download by its storage path', async () => {
    // GET /api/storage/[...path]: every document view read the whole table (1 430 ms cold at 363 000 rows).
    const indexes = await statementIndexes(
      `SELECT mime_type, file_name FROM public.document_attachments WHERE storage_path = $1 LIMIT $2 OFFSET $3`,
      ['text', 'int', 'int'],
      [`'documents/company/file.pdf'`, '1', '0'],
    )
    expect(indexes).toContain('idx_document_attachments_storage_path')
  })

  it('hands the read cron its retry shelf oldest stamp first, the reasons a parameter', async () => {
    // "read_error = ANY (p_reasons)" is strict, which proves the index's "read_error IS NOT NULL".
    const indexes = await functionIndexes(
      `SELECT * FROM public.document_retry_candidates(ARRAY['ai_gated', 'ai_unconfigured', 'partial:ai_gated', 'partial:ai_unconfigured', 'partial:budget']::text[], 100)`,
    )
    expect(indexes).toContain('idx_document_attachments_read_retry')
  })

  it('finds the newest untyped, read documents across companies for the classify cron', async () => {
    // The statement as PostgREST sends it: the page_count bound and the limit are parameters.
    const indexes = await statementIndexes(
      `SELECT company_id FROM public.document_attachments
       WHERE doc_type IS NULL AND NOT pages_read_at IS NULL AND page_count > $1
       ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      ['int', 'int', 'int'],
      ['0', '500', '0'],
    )
    expect(indexes).toContain('idx_document_attachments_untyped_recent')
  })

  it('hands the read cron its unread documents without the structured archives', async () => {
    // The function is planned with its limit as an unknown parameter. While idx_document_attachments_pages_unread
    // (unread rows by created_at, archives included: most of its entries)
    // existed, production's plan was a parallel scan of it. 20261115130917 dropped it, so the
    // function's own predicate must be enough for the planner to take the narrower index.
    const { rows } = await getPool().query<{ dropped: boolean }>(
      `SELECT to_regclass('public.idx_document_attachments_pages_unread') IS NULL AS dropped`,
    )
    expect(rows[0].dropped).toBe(true)
    // Two indexes carry the function's predicate. 20261126000300's walk reads only columns that
    // idx_document_attachments_backfill_walk holds, so the planner takes it once vacuum has marked the table's pages
    // all-visible; on a table with none marked (as here, at times) the narrower idx_document_attachments_backfill_unread
    // is cheaper. Either one is a plan by the function's own predicate.
    const indexes = await functionIndexes(`SELECT * FROM public.document_backfill_candidates(200)`)
    expect(indexes.some((name) => ['idx_document_attachments_backfill_walk', 'idx_document_attachments_backfill_unread'].includes(name))).toBe(true)
    // Without the narrower one (dropped, and rolled back), the plan names the walk index: its predicate is proven
    // from the function's WHERE clause, so a predicate that drifted from the function's would show here.
    const walkOnly = await functionIndexes(`SELECT * FROM public.document_backfill_candidates(200)`, [
      'DROP INDEX public.idx_document_attachments_backfill_unread',
    ])
    expect(walkOnly).toContain('idx_document_attachments_backfill_walk')
  })
})

describe("a company's rows by company", () => {
  // 20261112214703: none of these tables had an index that starts with company_id, so each read walked every
  // company's rows. What has to hold is that the read is bounded by the company: one index scan, on an index whose
  // first column is company_id, with company_id = $1 in its Index Cond, and an ORDER BY served by the index, so
  // nothing sorts. The Index Cond alone does not show it: an index that holds company_id further in checks it there
  // too, on its way through every company's entries.
  const byCompany = {
    scans: [
      expect.objectContaining({
        type: expect.stringMatching(/^Index (Only )?Scan$/),
        leading: 'company_id',
        cond: expect.stringContaining('(company_id = $1)'),
      }),
    ],
    sorts: [],
  }

  it("locks a company's bank connections in id order", async () => {
    // lock_cash_account_booking_state() and guard_bank_booking_context(), on every bank row booked.
    // idx_bank_connections_company_id (company_id, id) serves it. bank_connections_id_company_id_key (id, company_id,
    // 20261211063030) returns the rows in id order too, with company_id = $1 as its Index Cond, by walking every
    // company's entries.
    const read = await tableRead(
      `SELECT 1 FROM public.bank_connections WHERE company_id = $1 ORDER BY id FOR SHARE`,
      ['uuid'],
      [NO_ONE],
      'bank_connections',
    )
    expect(read).toEqual(byCompany)
  })

  it("reads a company's mapping rules by priority", async () => {
    // lib/transactions/propose.ts, on every booking proposal. idx_mapping_rules_priority returns every company's rules
    // in priority order.
    const read = await tableRead(
      `SELECT * FROM public.mapping_rules WHERE company_id = $1 AND is_active = $2 ORDER BY priority DESC`,
      ['uuid', 'boolean'],
      [NO_ONE, 'true'],
      'mapping_rules',
    )
    expect(read).toEqual(byCompany)
  })

  it("reads a company's supplier payments from a date", async () => {
    const read = await tableRead(
      `SELECT supplier_invoice_id, transaction_id FROM public.supplier_invoice_payments WHERE company_id = $1 AND payment_date >= $2`,
      ['uuid', 'date'],
      [NO_ONE, `'2026-01-01'::date`],
      'supplier_invoice_payments',
    )
    expect(read).toEqual(byCompany)
  })
})

describe('document_classifications', () => {
  it('answers whether documents were classified before, current or not', async () => {
    // classifyUnclassifiedDocuments: the only document_id index was partial on is_current.
    const indexes = await statementIndexes(
      `SELECT document_id FROM public.document_classifications WHERE document_id = ANY ($1)`,
      ['uuid[]'],
      [`ARRAY[${NO_ONE}]`],
    )
    expect(indexes).toContain('idx_document_classifications_document_id')
  })

  it("lists a company's classifications newest first", async () => {
    const indexes = await statementIndexes(
      `SELECT id, document_id, doc_type, decided_by, created_at FROM public.document_classifications
       WHERE company_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      ['uuid', 'int', 'int'],
      [NO_ONE, '50', '0'],
    )
    expect(indexes).toContain('idx_document_classifications_company_created')
  })
})

describe('cron_runs', () => {
  it("finds a scheduled job's last report without reading the job's runs", async () => {
    // lastReportedAt (lib/cron/watch.ts), as PostgREST sends it. idx_cron_runs_path_started holds neither the status nor
    // alerted_at, so through it every run of the job was read and sorted, tens of thousands for a job run every minute.
    const read = await tableRead(
      `SELECT alerted_at FROM public.cron_runs
       WHERE path = $1 AND status = $2 AND NOT alerted_at IS NULL
       ORDER BY alerted_at DESC LIMIT $3 OFFSET $4`,
      ['text', 'text', 'int', 'int'],
      [`'/api/events/dispatch/cron'`, `'failed'`, '1', '0'],
      'cron_runs',
    )
    expect(read).toEqual({
      scans: [
        {
          type: expect.stringMatching(/^Index (Only )?Scan$/),
          index: 'idx_cron_runs_reported',
          leading: 'path',
          cond: '((path = $1) AND (status = $2))',
        },
      ],
      sorts: [],
    })
  })
})

describe('foreign-key checks when a document, a company or a user is deleted', () => {
  // The lookup Postgres runs per deleted parent row. Without an index on the
  // key each one read the child table whole (seen: 1.4 s per deleted sandbox user).
  const checks: Array<[table: string, key: string, index: string]> = [
    ['document_classifications', 'document_id', 'idx_document_classifications_document_id'],
    ['document_classifications', 'company_id', 'idx_document_classifications_company_created'],
    ['document_classifications', 'decided_by_user_id', 'idx_document_classifications_decided_by_user'],
    ['document_jobs', 'company_id', 'idx_document_jobs_company_id'],
    ['payment_match_log', 'company_id', 'idx_payment_match_log_company_id'],
    ['categorization_templates', 'user_id', 'idx_categorization_templates_user_id'],
    ['suggestion_log', 'resolved_by', 'idx_suggestion_log_resolved_by'],
    ['sie_import_chunks', 'user_id', 'idx_sie_import_chunks_user_id'],
    ['parties', 'user_id', 'idx_parties_user_id'],
    ['party_facts', 'user_id', 'idx_party_facts_user_id'],
  ]

  it.each(checks)('%s by %s', async (table, key, index) => {
    const indexes = await statementIndexes(`SELECT 1 FROM ONLY public.${table} x WHERE ${key} = $1 FOR KEY SHARE OF x`, ['uuid'], [NO_ONE])
    expect(indexes).toContain(index)
  })
})
