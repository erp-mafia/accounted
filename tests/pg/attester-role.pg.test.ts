import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import {
  NEVER_DUE,
  insertAuthUser,
  insertCashAccount,
  insertCompanyMember,
  insertPostedJournalEntry,
  insertTransaction,
  seedCompany,
  setActiveCompany,
} from './fixtures'

// pg-real coverage for 20270101145710_attester_company_role: the attester
// role reads its company row and its own membership and nothing else, writes
// nothing, attests only an invoice the company's policy names it for, and
// every role that existed before answers as it did.

interface Seed {
  companyId: string
  fiscalPeriodId: string
  owner: string
  member: string
  viewer: string
  invoicer: string
  attester: string
  /** An unattested supplier invoice that waits for the attester. */
  invoiceId: string
  customerInvoiceId: string
  supplierId: string
  documentId: string
  /** A bank row that no verifikat books. */
  transactionId: string
  /** An article and an order without a number. The order is completed without a line, which a refresh corrects. */
  articleId: string
  orderId: string
}

let seed: Seed

/** Every seeded table of the company, with the join that ties a child table to it. */
const COMPANY_TABLES: Record<string, string> = {
  employees: 'company_id = $1',
  salary_runs: 'company_id = $1',
  agi_declarations: 'company_id = $1',
  journal_entries: 'company_id = $1',
  journal_entry_lines: 'journal_entry_id IN (SELECT id FROM public.journal_entries WHERE company_id = $1)',
  transactions: 'company_id = $1',
  cash_accounts: 'company_id = $1',
  document_attachments: 'company_id = $1',
  webhooks: 'company_id = $1',
  suppliers: 'company_id = $1',
  supplier_invoices: 'company_id = $1',
  company_attest_policies: 'company_id = $1',
  customers: 'company_id = $1',
  articles: 'company_id = $1',
  sales_orders: 'company_id = $1',
  invoices: 'company_id = $1',
  fiscal_periods: 'company_id = $1',
  company_settings: 'company_id = $1',
}

async function countRows(client: PoolClient, table: string): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.${table} WHERE ${COMPANY_TABLES[table]}`,
    [seed.companyId],
  )
  return rows[0].n
}

async function countAll(user: string): Promise<Record<string, number>> {
  return withUserContext(user, async (client) => {
    const out: Record<string, number> = {}
    for (const table of Object.keys(COMPANY_TABLES)) out[table] = await countRows(client, table)
    return out
  })
}

/** Run one statement as the user, expecting it to fail, without aborting the transaction. */
async function refusal(client: PoolClient, sql: string, params: unknown[]): Promise<string> {
  await client.query('SAVEPOINT refused')
  try {
    await client.query(sql, params)
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT refused')
    return (err as Error).message
  }
  await client.query('ROLLBACK TO SAVEPOINT refused')
  throw new Error(`expected the statement to be refused: ${sql}`)
}

/** An unattested supplier invoice the member registered, not due. */
async function registeredInvoice(total = 10000): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.supplier_invoices
       (id, user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date,
        subtotal, vat_amount, total, remaining_amount)
     VALUES ($1, $2, $3, $4, floor(random() * 2000000000)::int, $5, '2026-10-01', $6, $7, $8, $9, $9)`,
    [id, seed.member, seed.companyId, seed.supplierId, `F-${id.slice(0, 8)}`, NEVER_DUE, total * 0.8, total * 0.2, total],
  )
  return id
}

/** A reversed verifikat with a document on it, and the posted correction of it. */
async function correctedEntry(): Promise<{ reversed: string; correction: string }> {
  const { companyId, fiscalPeriodId, owner: userId } = seed
  const lines = [
    { accountNumber: '7010', debitAmount: 500, creditAmount: 0 },
    { accountNumber: '1940', debitAmount: 0, creditAmount: 500 },
  ]
  const reversed = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, voucherNumber: 2, lines })
  const correction = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, voucherNumber: 3, lines, correctionOfId: reversed })
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`SET LOCAL session_replication_role = replica`)
    await client.query(`UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1`, [reversed])
    await client.query(
      `INSERT INTO public.document_attachments
         (user_id, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source, journal_entry_id)
       VALUES ($1, $2, 'lonebesked.pdf', 'application/pdf', 1024, $3, $4, 'file_upload', $5)`,
      [userId, companyId, `documents/${companyId}/${reversed}.pdf`, 'ef'.repeat(32), reversed],
    )
    await client.query('COMMIT')
  } finally {
    client.release()
  }
  return { reversed, correction }
}

/** The attest as every door of the app sends it: the service role, naming the signed-in person. */
async function attestAs(user: string, invoiceId: string): Promise<{ ok: boolean; code?: string; reason?: string }> {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query(
      `SELECT public.attest_supplier_invoice(p_company_id => $1, p_invoice_id => $2, p_user_id => $3, p_source => 'app') AS r`,
      [seed.companyId, invoiceId, user],
    )
    return rows[0].r
  })
}

async function policy(attesters: string[], threshold: number | null = null): Promise<void> {
  await getPool().query(
    `INSERT INTO public.company_attest_policies (company_id, enabled, threshold_amount, mode, attesters, preparer_may_attest, updated_by)
     VALUES ($1, true, $2, 'any', $3::uuid[], false, $4)
     ON CONFLICT (company_id) DO UPDATE SET threshold_amount = EXCLUDED.threshold_amount, attesters = EXCLUDED.attesters`,
    [seed.companyId, threshold, attesters, seed.owner],
  )
}

/** What the four functions that answer in jsonb say: the refusal's code, or what stopped someone they let in. */
const VIEWER_REFUSED_SQL = `
  SELECT public.book_counterparty_setoff($1, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 100, '2026-10-01') ->> 'code' AS book,
         public.reverse_counterparty_setoff($1, gen_random_uuid(), gen_random_uuid()) ->> 'code' AS reverse,
         COALESCE(public.redate_fiscal_period($1, $2, '2026-01-01', '2026-12-31', NULL, true) ->> 'code', 'answered') AS redate,
         COALESCE(public.delete_empty_fiscal_period_preview($1, $2) ->> 'code', 'answered') AS remove`
const viewerRefusedParams = () => [seed.companyId, seed.fiscalPeriodId]

/** A Peppol delivery of a customer invoice with an XML of the caller's own. */
const STAGE_PEPPOL_SQL = `SELECT public.stage_peppol_delivery($1, $2, '0007', '5560000000', 'c', 'p', 'f.xml', '<Invoice/>', repeat('a', 64))`
const stagePeppolParams = () => [seed.companyId, randomUUID()]

/** A new version of the company's document, in the caller's own name. */
const NEW_VERSION_SQL = `SELECT public.create_document_version($1, $2, $3, 'v2.pdf', 11, 'application/pdf', repeat('b', 64)) AS id`
const newVersionParams = (user: string) => [user, seed.documentId, `documents/${seed.companyId}/${user}/2.pdf`]

beforeAll(async () => {
  const { userId: owner, companyId, fiscalPeriodId } = await seedCompany()
  const pool = getPool()
  const people = { member: '', viewer: '', invoicer: '', attester: '' }
  for (const role of ['member', 'viewer', 'invoicer', 'attester'] as const) {
    people[role] = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: people[role], role })
  }
  for (const user of [owner, ...Object.values(people)]) await setActiveCompany(user, companyId)

  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, accounting_method)
     VALUES ($1, $2, 'Test AB', 'accrual')
     ON CONFLICT (company_id) DO UPDATE SET accounting_method = 'accrual'`,
    [owner, companyId],
  )
  const supplier = await pool.query<{ id: string }>(
    `INSERT INTO public.suppliers (user_id, company_id, name) VALUES ($1, $2, 'Kontorsvaror AB') RETURNING id::text`,
    [owner, companyId],
  )
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type)
     VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
    [customerId, owner, companyId],
  )
  const customerInvoiceId = randomUUID()
  await pool.query(
    `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_date, due_date, currency)
     VALUES ($1, $2, $3, $4, '2026-10-01', '2026-10-31', 'SEK')`,
    [customerInvoiceId, owner, companyId, customerId],
  )
  await pool.query(
    `INSERT INTO public.employees
       (company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start, monthly_salary)
     VALUES ($1, $2, 'Anna', 'Anställd', 'enc-payload', '0000', '2026-01-01', 41000)`,
    [companyId, owner],
  )
  await pool.query(
    `INSERT INTO public.salary_runs (company_id, user_id, period_year, period_month, payment_date)
     VALUES ($1, $2, 2026, 9, '2026-09-25')`,
    [companyId, owner],
  )
  await pool.query(
    `INSERT INTO public.agi_declarations (company_id, user_id, period_year, period_month, xml_content, individuppgifter)
     VALUES ($1, $2, 2026, 9, '<xml/>', '[]'::jsonb)`,
    [companyId, owner],
  )
  await insertPostedJournalEntry({ userId: owner, companyId, fiscalPeriodId })
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1940' })
  const transactionId = await insertTransaction({ companyId, userId: owner, amount: -41000, description: 'Lön Anna', cashAccountId })
  await pool.query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance, is_active)
     VALUES ($1, $2, '1940', 'Bankkonto', 1, 'asset', 'debit', true), ($1, $2, '7010', 'Löner', 7, 'expense', 'debit', true)`,
    [owner, companyId],
  )
  const [articleId, orderId] = [randomUUID(), randomUUID()]
  await pool.query(`INSERT INTO public.articles (id, company_id, user_id, name) VALUES ($1, $2, $3, 'Timme')`, [articleId, companyId, owner])
  await pool.query(
    `INSERT INTO public.sales_orders (id, company_id, user_id, customer_id, status, order_date)
     VALUES ($1, $2, $3, $4, 'completed', '2026-10-01')`,
    [orderId, companyId, owner, customerId],
  )
  const documentId = randomUUID()
  await pool.query(
    `INSERT INTO public.document_attachments
       (id, user_id, company_id, file_name, mime_type, file_size_bytes, storage_path, sha256_hash, upload_source)
     VALUES ($1, $2, $3, 'lonespec.pdf', 'application/pdf', 1024, $4, $5, 'file_upload')`,
    [documentId, owner, companyId, `documents/${companyId}/${documentId}.pdf`, 'cd'.repeat(32)],
  )
  await pool.query(
    `INSERT INTO public.webhooks (company_id, event_type, webhook_url, secret)
     VALUES ($1, 'invoice.created', 'https://hooks.example.test/in', 'secret')`,
    [companyId],
  )

  seed = {
    companyId,
    fiscalPeriodId,
    owner,
    ...people,
    invoiceId: '',
    customerInvoiceId,
    supplierId: supplier.rows[0].id,
    documentId,
    transactionId,
    articleId,
    orderId,
  }
  seed.invoiceId = await registeredInvoice()
  await policy([people.attester])
})

describe('attester role: reads', () => {
  it('gets zero rows from every table of the company, its own supplier invoices included', async () => {
    const counts = await countAll(seed.attester)
    expect(Object.entries(counts).filter(([, n]) => n > 0)).toEqual([])
  })

  it('sees the company row and its own membership, never the other members', async () => {
    const result = await withUserContext(seed.attester, async (client) => {
      const companies = await client.query<{ id: string }>(`SELECT id FROM public.companies`)
      const members = await client.query<{ user_id: string }>(`SELECT user_id FROM public.company_members`)
      return { companies: companies.rows.map((r) => r.id), members: members.rows.map((r) => r.user_id) }
    })
    expect(result).toEqual({ companies: [seed.companyId], members: [seed.attester] })
  })

  it('is left out of the shared membership checks and of the invoicing role', async () => {
    const { rows } = await withUserContext(seed.attester, (client) =>
      client.query(
        `SELECT (SELECT count(*)::int FROM public.user_company_ids()) AS reads,
                (SELECT count(*)::int FROM public.invoicer_company_ids()) AS invoices,
                public.current_user_can_write() AS writes,
                public.caller_can_write_company($1) AS writes_company,
                public.current_active_company_id() AS active`,
        [seed.companyId],
      ),
    )
    expect(rows[0]).toEqual({ reads: 0, invoices: 0, writes: false, writes_company: false, active: seed.companyId })
  })

  it('loses the company row when the company is archived', async () => {
    const other = await seedCompany()
    await insertCompanyMember({ companyId: other.companyId, userId: seed.attester, role: 'attester' })
    const visible = () =>
      withUserContext(seed.attester, async (client) =>
        (await client.query(`SELECT 1 FROM public.companies WHERE id = $1`, [other.companyId])).rowCount,
      )
    expect(await visible()).toBe(1)
    await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [other.companyId])
    expect(await visible()).toBe(0)
  })
})

describe('attester role: writes and definer functions', () => {
  it('cannot write through PostgREST', async () => {
    const messages = await withUserContext(seed.attester, async (client) => [
      await refusal(
        client,
        `INSERT INTO public.suppliers (user_id, company_id, name) VALUES ($1, $2, 'Ny leverantör')`,
        [seed.attester, seed.companyId],
      ),
      await refusal(
        client,
        `INSERT INTO public.customers (user_id, company_id, name, customer_type) VALUES ($1, $2, 'Ny kund', 'swedish_business')`,
        [seed.attester, seed.companyId],
      ),
      await refusal(client, `DELETE FROM public.company_attest_policies WHERE company_id = $1`, [seed.companyId]),
    ])
    for (const message of messages) expect(message).toMatch(/row-level security|no write access|permission denied/i)

    const changed = await withUserContext(seed.attester, async (client) => [
      (await client.query(`UPDATE public.supplier_invoices SET approved_at = now() WHERE id = $1`, [seed.invoiceId])).rowCount,
      (await client.query(`UPDATE public.company_members SET role = 'owner' WHERE user_id = $1`, [seed.attester])).rowCount,
    ])
    expect(changed).toEqual([0, 0])
  })

  it('is refused by the definer functions a session can call', async () => {
    const { companyId } = seed
    const booking = {
      description: 'Lön Anna',
      lines: [
        { account_number: '7010', debit_amount: 41000, credit_amount: 0 },
        { account_number: '1940', debit_amount: 0, credit_amount: 41000 },
      ],
    }
    const payment = [{ kind: 'supplier_invoice', supplier_invoice_id: await registeredInvoice(41000), amount: 41000 }]
    const { reversed, correction } = await correctedEntry()
    const calls: Array<[string, unknown[]]> = [
      [`SELECT * FROM public.list_invoice_delivery_summaries($1, $2)`, [companyId, randomUUID()]],
      [`SELECT public.latest_sent_invoice_delivery_document($1, $2)`, [companyId, randomUUID()]],
      [`SELECT public.get_next_arrival_number($1)`, [companyId]],
      [`SELECT public.invoice_number_series_status($1)`, [companyId]],
      [`SELECT public.generate_quote_number($1)`, [companyId]],
      [`SELECT public.undo_register_import($1, $2)`, [companyId, randomUUID()]],
    ]
    // These ask for a membership only: what refuses is the write itself, or the
    // bank lock (lock_cash_account_company) for the two that book a bank row.
    const writes: Array<[string, unknown[]]> = [
      [`SELECT public.generate_invoice_number($1, $2, 'invoice')`, [companyId, seed.customerInvoiceId]],
      [`SELECT public.generate_article_number($1, $2)`, [companyId, seed.articleId]],
      [`SELECT public.generate_sales_order_number($1, $2)`, [companyId, seed.orderId]],
      [`SELECT public.refresh_sales_order_completion($1)`, [seed.orderId]],
      [`SELECT public.bulk_book_transactions(ARRAY[$1]::uuid[], NULL, $2::jsonb, $3)`, [seed.transactionId, JSON.stringify(booking), companyId]],
      [`SELECT public.match_batch_allocate($1, $2::jsonb, $3)`, [seed.transactionId, JSON.stringify(payment), companyId]],
      [`SELECT public.relink_documents_to_correction($1, $2, $3)`, [seed.attester, reversed, correction]],
    ]
    await withUserContext(seed.attester, async (client) => {
      for (const [sql, params] of calls) {
        expect(await refusal(client, sql, params), sql).toMatch(/not authorized|unauthorized|no write access|row-level security|behörighet/i)
      }
      for (const [sql, params] of writes) {
        expect(await refusal(client, sql, params), sql).toMatch(/no write access to company|CASH_ACCOUNT_COMPANY_WRITE_DENIED/)
      }
    })
  })

  it('is refused by the definer functions that left out a viewer only', async () => {
    const { rows: codes } = await withUserContext(seed.attester, (client) => client.query(VIEWER_REFUSED_SQL, viewerRefusedParams()))
    expect(codes[0]).toEqual({
      book: 'SETOFF_FORBIDDEN',
      reverse: 'SETOFF_FORBIDDEN',
      redate: 'FORBIDDEN',
      remove: 'FORBIDDEN',
    })
    const staging = await withUserContext(seed.attester, (client) => refusal(client, STAGE_PEPPOL_SQL, stagePeppolParams()))
    expect(staging).toMatch(/not authorized to stage/)
    const version = await withUserContext(seed.attester, (client) => refusal(client, NEW_VERSION_SQL, newVersionParams(seed.attester)))
    expect(version).toMatch(/read-only role cannot create document versions/)
  })

  it('is refused by the customer merges, the review commit, the spend link and the daily batch, past which a member gets', async () => {
    const { companyId } = seed
    const nothing = randomUUID()
    const merges = async (user: string) =>
      withUserContext(user, async (client) => {
        const { rows } = await client.query(
          `SELECT public.customer_merge_preview($1, $2, ARRAY[$3]::uuid[]) ->> 'code' AS preview,
                  public.merge_customers($1, $2, ARRAY[$3]::uuid[]) ->> 'code' AS merge,
                  public.undo_customer_merge($1, $2) ->> 'code' AS undo`,
          [companyId, nothing, randomUUID()],
        )
        return Object.values(rows[0])
      })
    expect(await merges(seed.attester)).toEqual(Array(3).fill('CUSTOMER_MERGE_FORBIDDEN'))
    expect(await merges(seed.member)).not.toContain('CUSTOMER_MERGE_FORBIDDEN')

    const batch = await getPool().query<{ id: string }>(
      `INSERT INTO public.pending_operations (company_id, user_id, operation_type, title, params, status, risk_level, actor_type)
       VALUES ($1, $2, 'reminder_daily_batch', 'Påminnelser', '{"items": []}'::jsonb, 'rejected', 'high', 'cron') RETURNING id`,
      [companyId, seed.owner],
    )
    const removeItem = (user: string) =>
      withUserContext(user, (client) =>
        refusal(client, `SELECT public.remove_collection_batch_items($1, ARRAY[$2]::uuid[])`, [batch.rows[0].id, nothing]),
      )
    expect(await removeItem(seed.attester)).toMatch(/COLLECTION_BATCH_NOT_FOUND/)
    expect(await removeItem(seed.member)).toMatch(/COLLECTION_BATCH_ADMIN_ONLY/)

    // The server names the person to these two.
    const review = `SELECT public.commit_reviewed_journal_entry($1, $2, $3)`
    const link = `SELECT public.link_spend_item_to_entry($1, $2, $2, $3, repeat('a', 64), NULL, 'manual', '{}'::jsonb)`
    await runAsServiceRole(async (client) => {
      expect(await refusal(client, review, [companyId, nothing, seed.attester])).toMatch(/BOOKING_REVIEW_REVIEWER_DENIED/)
      expect(await refusal(client, review, [companyId, nothing, seed.member])).not.toMatch(/REVIEWER_DENIED/)
      expect(await refusal(client, link, [companyId, nothing, seed.attester])).toMatch(/may not write in the company/)
      expect((await client.query(link, [companyId, nothing, seed.member])).rowCount).toBe(1)
    })
  })

  it('has no client on a byrå\'s task list, while the other reading roles have theirs', async () => {
    const { userId: owner, companyId } = await seedCompany()
    const person = await insertAuthUser()
    const team = await getPool().query<{ id: string }>(
      `INSERT INTO public.teams (name, created_by, kind) VALUES ('Byrån', $1, 'byra') RETURNING id`,
      [owner],
    )
    await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'member')`, [team.rows[0].id, person])
    await getPool().query(`UPDATE public.companies SET team_id = $1 WHERE id = $2`, [team.rows[0].id, companyId])
    await getPool().query(`DELETE FROM public.company_members WHERE company_id = $1 AND user_id = $2`, [companyId, person])
    await insertCompanyMember({ companyId, userId: person, role: 'member' })
    const clients: Record<string, number | null> = {}
    for (const role of ['admin', 'member', 'viewer', 'invoicer', 'attester']) {
      await getPool().query(`UPDATE public.company_members SET role = $3 WHERE company_id = $1 AND user_id = $2`, [companyId, person, role])
      clients[role] = (await getPool().query(`SELECT * FROM public.byra_task_clients_for($1, false)`, [person])).rowCount
    }
    expect(clients).toEqual({ admin: 1, member: 1, viewer: 1, invoicer: 0, attester: 0 })
  })

  it('no longer reads the invoice mails it sent before the role was changed to it', async () => {
    const person = await insertAuthUser()
    await insertCompanyMember({ companyId: seed.companyId, userId: person, role: 'member' })
    await setActiveCompany(person, seed.companyId)
    await getPool().query(
      `INSERT INTO public.invoice_deliveries (company_id, user_id, invoice_id, channel, status, sent_at)
       VALUES ($1, $2, $3, 'manual', 'marked_sent', now())`,
      [seed.companyId, person, seed.customerInvoiceId],
    )
    const reads: Record<string, number | null> = {}
    for (const role of ['owner', 'admin', 'member', 'viewer', 'invoicer', 'attester']) {
      await getPool().query(`UPDATE public.company_members SET role = $3 WHERE company_id = $1 AND user_id = $2`, [seed.companyId, person, role])
      reads[role] = await withUserContext(person, async (client) => (await client.query(`SELECT 1 FROM public.invoice_deliveries`)).rowCount)
    }
    expect(reads).toEqual({ owner: 1, admin: 1, member: 1, viewer: 1, invoicer: 1, attester: 0 })
  })

  it('learns nothing from the definer readers of the ledger, the documents and the bank', async () => {
    const { companyId, fiscalPeriodId } = seed
    const read = (user: string) =>
      withUserContext(user, async (client) => {
        const gl = await client.query(`SELECT * FROM public.get_account_gl_lines_for_matching($1, '1930', NULL, NULL, true)`, [companyId])
        const entries = await client.query<{ ids: string[] }>(
          `SELECT public.bank_account_candidate_entries($1, '1930', NULL, NULL, true) AS ids`,
          [companyId],
        )
        return { gl: gl.rowCount, entries: entries.rows[0].ids.length }
      })
    expect(await read(seed.owner)).toEqual({ gl: 1, entries: 1 })
    expect(await read(seed.attester)).toEqual({ gl: 0, entries: 0 })

    const messages = await withUserContext(seed.attester, async (client) => [
      await refusal(client, `SELECT public.detect_voucher_gaps($1, $2, 'A')`, [companyId, fiscalPeriodId]),
      await refusal(client, `SELECT * FROM public.search_documents_by_reading($1, '%', NULL, 10)`, [companyId]),
      await refusal(client, `SELECT public.supplier_invoice_attest_ruling($1, $2, $3, false, NULL)`, [
        companyId,
        seed.invoiceId,
        seed.attester,
      ]),
    ])
    for (const message of messages) expect(message).toMatch(/not a member|permission denied/)
  })

  it('no function of the schema decides a role by naming the invoicer as left out', async () => {
    // A deny-list admits every role added after it. Each function names who
    // it lets in, so the next role starts from nothing too. A NOT IN that
    // names the owner is such a list of who gets in, turned around.
    const { rows } = await getPool().query<{ proname: string }>(
      `SELECT p.proname FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
          AND (p.prosrc ~* 'role\\s*(<>|!=)\\s*''(invoicer|attester)''' OR p.prosrc ~* 'role\\s+NOT\\s+IN\\s*\\((?![^)]*''owner'')[^)]*''(invoicer|attester)''')`,
    )
    expect(rows).toEqual([])
    // The same list with only a viewer on it, in a function a session can call.
    const viewerOnly = await getPool().query(
      `SELECT p.proname FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
          AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
          AND (p.prosrc ~* 'role\\s*(<>|!=)\\s*''viewer''' OR p.prosrc ~* 'role\\s*=\\s*''viewer''\\s*(OR[^;]*)?THEN\\s+(RAISE|RETURN)')`,
    )
    expect(viewerOnly.rows).toEqual([])
    const policies = await getPool().query(
      `SELECT tablename, policyname FROM pg_policies
        WHERE coalesce(qual, '') || coalesce(with_check, '') ~ '<> ''(invoicer|attester)'''`,
    )
    expect(policies.rows).toEqual([])
  })

  it('only the functions named here let a session in on its membership alone, and no policy does', async () => {
    const { rows } = await getPool().query<{ proname: string }>(
      `SELECT DISTINCT p.proname FROM pg_proc p
        CROSS JOIN LATERAL regexp_split_to_table(regexp_replace(p.prosrc, '--[^\\n]*', '', 'g'), ';') AS statement
        WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f' AND p.prosecdef
          AND p.prorettype <> 'trigger'::regtype
          AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
          AND statement ~ '\\mcompany_members\\M' AND statement ~ '\\muser_id\\M' AND statement !~ '\\mrole\\M'`,
    )
    expect(rows.map((row) => row.proname).sort()).toEqual([
      // What these answer is every role's own: an attest the ruling decides,
      // whether the company's seats are paid, and the company on screen.
      'attest_supplier_invoice',
      'company_multi_user_ok',
      'company_multi_user_state',
      'current_active_company_id',
      // These write, and the write triggers refuse the session of a role that
      // may not (the refusals above). A new one names its roles instead.
      'bulk_book_transactions',
      'generate_article_number',
      'generate_invoice_number',
      'generate_sales_order_number',
      'match_batch_allocate',
      'refresh_sales_order_completion',
      'relink_documents_to_correction',
    ].sort())
    // A policy on the active company, which every role has, asks for a role too.
    const policies = await getPool().query(
      `SELECT tablename, policyname FROM pg_policies
        WHERE coalesce(qual, '') || coalesce(with_check, '') ~ 'current_active_company_id|company_members'
          AND coalesce(qual, '') || coalesce(with_check, '') !~ 'user_company_ids|(invoicer|attester)_company_ids|current_user_can_write|caller_can_write_company|\\mrole\\M'`,
    )
    expect(policies.rows).toEqual([])
  })
})

describe('attester role: the attest', () => {
  it('attests an invoice the policy names it for', async () => {
    const invoiceId = await registeredInvoice()
    expect(await attestAs(seed.attester, invoiceId)).toMatchObject({ ok: true, approved: true, status: 'approved' })
  })

  it('cannot set the marker on its own session, past the app: that attest is the server\'s to write', async () => {
    const message = await withUserContext(seed.attester, (client) =>
      refusal(client, `SELECT public.attest_supplier_invoice(p_company_id => $1, p_invoice_id => $2)`, [
        seed.companyId,
        seed.invoiceId,
      ]),
    )
    expect(message).toMatch(/no write access/)
  })

  it('is refused where the policy names someone else, and where no policy governs the invoice', async () => {
    const invoiceId = await registeredInvoice()
    try {
      await policy([seed.owner])
      expect(await attestAs(seed.attester, invoiceId)).toMatchObject({ ok: false, code: 'ATTEST_NOT_ALLOWED' })

      // Below the threshold only someone who keeps the books gives the one click.
      await policy([seed.attester], 50000)
      expect(await attestAs(seed.attester, invoiceId)).toMatchObject({ ok: false, code: 'FORBIDDEN' })
      expect(await attestAs(seed.member, invoiceId)).toMatchObject({ ok: true })
    } finally {
      await policy([seed.attester])
    }
  })

  it('leaves the invoicing role without an attest, named or not', async () => {
    const invoiceId = await registeredInvoice()
    try {
      await policy([seed.invoicer])
      expect(await attestAs(seed.invoicer, invoiceId)).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    } finally {
      await policy([seed.attester])
    }
  })
})

describe('the roles that existed before', () => {
  it('owner, member and viewer read every seeded table', async () => {
    for (const user of [seed.owner, seed.member, seed.viewer]) {
      const counts = await countAll(user)
      expect(Object.entries(counts).filter(([, n]) => n === 0), user).toEqual([])
    }
  })

  it('answer the shared checks as before', async () => {
    const answers: Record<string, unknown> = {}
    for (const role of ['owner', 'member', 'viewer', 'invoicer'] as const) {
      const { rows } = await withUserContext(seed[role], (client) =>
        client.query(
          `SELECT (SELECT count(*)::int FROM public.user_company_ids()) AS reads,
                  public.current_user_can_write() AS writes, public.caller_can_write_company($1) AS writes_company`,
          [seed.companyId],
        ),
      )
      answers[role] = rows[0]
    }
    expect(answers).toEqual({
      owner: { reads: 1, writes: true, writes_company: true },
      member: { reads: 1, writes: true, writes_company: true },
      viewer: { reads: 1, writes: false, writes_company: false },
      invoicer: { reads: 0, writes: false, writes_company: false },
    })
  })

  it('pass or fail the functions that left out a viewer only, as before', async () => {
    for (const role of ['owner', 'member', 'invoicer'] as const) {
      const { rows } = await withUserContext(seed[role], (client) => client.query(VIEWER_REFUSED_SQL, viewerRefusedParams()))
      for (const code of Object.values(rows[0])) expect(code, role).not.toMatch(/FORBIDDEN/)
      const staging = await withUserContext(seed[role], (client) => refusal(client, STAGE_PEPPOL_SQL, stagePeppolParams()))
      expect(staging, role).toMatch(/invoice not found/)
    }
    const { rows } = await withUserContext(seed.viewer, (client) => client.query(VIEWER_REFUSED_SQL, viewerRefusedParams()))
    expect(Object.values(rows[0])).toEqual(['SETOFF_FORBIDDEN', 'SETOFF_FORBIDDEN', 'FORBIDDEN', 'FORBIDDEN'])
  })

  it('make a new version of a document, or are refused it, as before', async () => {
    for (const user of [seed.owner, seed.member]) {
      const { rows } = await withUserContext(user, (client) => client.query(NEW_VERSION_SQL, newVersionParams(user)))
      expect(rows[0].id).toBeTruthy()
    }
    for (const user of [seed.viewer, seed.invoicer]) {
      await expect(withUserContext(user, (client) => client.query(NEW_VERSION_SQL, newVersionParams(user)))).rejects.toMatchObject({ code: '42501' })
    }
  })

  it('keep the number series and the delivery history they had', async () => {
    for (const role of ['owner', 'member', 'viewer', 'invoicer'] as const) {
      const { rows } = await withUserContext(seed[role], (client) =>
        client.query(
          `SELECT public.get_next_arrival_number($1) AS arrival, public.invoice_number_series_status($1) AS series,
                  (SELECT count(*)::int FROM public.list_invoice_delivery_summaries($1, $2)) AS deliveries`,
          [seed.companyId, randomUUID()],
        ),
      )
      expect(rows[0].arrival, role).toBeGreaterThan(0)
      expect(rows[0].deliveries, role).toBe(0)
    }
    for (const role of ['owner', 'member', 'invoicer'] as const) {
      const { rows } = await withUserContext(seed[role], (client) =>
        client.query(`SELECT public.generate_quote_number($1) AS n`, [seed.companyId]),
      )
      expect(rows[0].n, role).toMatch(/^OF-\d+/)
    }
    const viewer = await withUserContext(seed.viewer, (client) =>
      refusal(client, `SELECT public.generate_quote_number($1)`, [seed.companyId]),
    )
    expect(viewer).toMatch(/unauthorized/)
  })
})

describe('the role value', () => {
  it('is admitted for members and invitations, and ranks with the other narrow roles in an account merge', async () => {
    await getPool().query(
      `INSERT INTO public.company_invitations (company_id, email, role, invited_by, token_hash, expires_at)
       VALUES ($1, $2, 'attester', $3, $4, now() + interval '7 days')`,
      [seed.companyId, `attest-${randomUUID()}@example.test`, seed.owner, randomUUID()],
    )
    const { rows } = await getPool().query(
      `SELECT r, public.account_merge_company_role_rank(r) AS rank
         FROM unnest(ARRAY['member', 'viewer', 'invoicer', 'attester', 'unknown']) AS r`,
    )
    expect(Object.fromEntries(rows.map((x) => [x.r, x.rank]))).toEqual({
      member: 2,
      viewer: 1,
      invoicer: 1,
      attester: 1,
      unknown: 0,
    })
  })
})
