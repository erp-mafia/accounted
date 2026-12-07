import { createHash, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember } from '@/tests/pg/fixtures'
import { getClient, getPool, withUserContext } from '@/tests/pg/setup'

/**
 * pg-real coverage for the search_path part of
 * 20261130122726_api_keys_hash_columns_and_function_search_path.sql.
 *
 * PINNED are the functions that migration gave `SET search_path = public`.
 * LEFT_UNPINNED is every other function that still has no search_path of its
 * own, with the reason it is left. The sweep fails in both directions: a new
 * function without a search_path (pin it in the migration that creates it,
 * or list it here with the reason), and a listed function that has one now
 * (take it off the list). A CREATE OR REPLACE FUNCTION without a SET clause
 * also drops a pinned search_path, so the sweep catches that too.
 */
const PINNED = [
  'assign_specification_number()',
  'categorization_templates_sync_mode()',
  'complete_annual_report_version_signing()',
  'generate_inbox_local_part(text)',
  'invoices_derive_remaining_amount()',
  'ledger_key(text)',
  'normalize_counterparty_key(text)',
  'normalize_org_number(text)',
  'pre_request_statement_timeout()',
  'release_webshop_order_on_invoice_cancel()',
  'serialize_annual_report_signature_signing()',
  'write_audit_log()',
]

const REFUSES_A_WRITE = 'trigger function that refuses a write: changed only by its own migration'
const INLINED_SQL = 'LANGUAGE sql, inlined by the planner; a SET clause stops that, and the body qualifies every name'

const LEFT_UNPINNED: Record<string, string> = {
  'enforce_retention_journal_entries()': 'migration 20240101000017 enforcement trigger: never modified',
  'block_annual_report_version_deletion()': REFUSES_A_WRITE,
  'block_contradictory_invoice_denorm()': REFUSES_A_WRITE,
  'check_salary_day_hours_cap()': REFUSES_A_WRITE,
  'company_facts_guard()': REFUSES_A_WRITE,
  'enforce_annual_report_version_immutability()': REFUSES_A_WRITE,
  'enforce_arsred_submission_immutability()': REFUSES_A_WRITE,
  'enforce_company_lock_date()': REFUSES_A_WRITE,
  'enforce_company_member_role_on_insert()': REFUSES_A_WRITE,
  'enforce_document_journal_entry_immutability()': REFUSES_A_WRITE,
  'enforce_ef_no_owner_employee()': REFUSES_A_WRITE,
  'enforce_first_of_month_for_subsequent_periods()': REFUSES_A_WRITE,
  'enforce_opening_balances_lock()': REFUSES_A_WRITE,
  'enforce_payment_company_consistency()': REFUSES_A_WRITE,
  'enforce_pending_operations_immutability()': REFUSES_A_WRITE,
  'enforce_pending_operations_input_frozen()': REFUSES_A_WRITE,
  'enforce_pending_operations_no_delete()': REFUSES_A_WRITE,
  'enforce_rot_rut_request_reactivation()': REFUSES_A_WRITE,
  'enforce_signed_signature_request_immutability()': REFUSES_A_WRITE,
  'enforce_single_active_rot_rut_request()': REFUSES_A_WRITE,
  'enforce_supplier_payment_batch_immutability()': REFUSES_A_WRITE,
  'enforce_team_kind_ops_only()': REFUSES_A_WRITE,
  'enforce_transactions_document_immutability()': REFUSES_A_WRITE,
  'enforce_webshop_order_financial_freeze()': REFUSES_A_WRITE,
  'franvaro_audit_immutable()': REFUSES_A_WRITE,
  'guard_sie_repair_item()': REFUSES_A_WRITE,
  'skatteverket_audit_immutable()': REFUSES_A_WRITE,
  'validate_annual_report_company_links()': REFUSES_A_WRITE,
  'is_transaction_booked(uuid)': INLINED_SQL,
  'ledger_located_entries(uuid,uuid,text,text,text)': INLINED_SQL,
  'ledger_period_account_days(uuid,uuid,uuid[])': INLINED_SQL,
  'ledger_period_dimension_days(uuid,uuid,text,text,uuid[])': INLINED_SQL,
  'org_number_key(text)': INLINED_SQL,
  'party_org_key(text)': INLINED_SQL,
  'rot_rut_customer_outstanding(numeric,numeric,numeric,numeric)': INLINED_SQL,
}

/**
 * Functions with no search_path of their own: application schemas only, the
 * functions an extension owns left out.
 */
async function unpinnedFunctions(): Promise<string[]> {
  const { rows } = await getPool().query<{ fn: string }>(`
    SELECT regexp_replace(p.oid::regprocedure::text, '^public\\.', '') AS fn
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      LEFT JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e'
     WHERE d.objid IS NULL
       AND n.nspname NOT IN (
         'auth', 'cron', 'extensions', 'graphql', 'graphql_public', 'information_schema', 'net',
         'pgbouncer', 'pg_catalog', 'pgmq', 'pgsodium', 'pgsodium_masks', 'pgtle', 'realtime',
         'repack', 'storage', 'supabase_functions', 'supabase_migrations', 'vault'
       )
       AND n.nspname NOT LIKE 'pg\\_temp\\_%'
       AND n.nspname NOT LIKE 'pg\\_toast%'
       AND NOT EXISTS (
         SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) AS c WHERE c LIKE 'search\\_path=%'
       )
     ORDER BY 1`)
  return rows.map((r) => r.fn)
}

describe('function search_path: the catalog', () => {
  it('pins search_path to public on each function the migration names', async () => {
    const { rows } = await getPool().query<{ fn: string; proconfig: string[] | null }>(
      `SELECT regexp_replace(p.oid::regprocedure::text, '^public\\.', '') AS fn, p.proconfig
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.oid = ANY ($1::regprocedure[])`,
      [PINNED.map((fn) => `public.${fn}`)],
    )
    expect(rows.map((r) => r.fn).sort()).toEqual([...PINNED].sort())
    for (const row of rows) {
      expect(row.proconfig, row.fn).toContain('search_path=public')
    }
  })

  it('leaves every other function without a search_path on the list, with its reason', async () => {
    const unpinned = await unpinnedFunctions()
    const unlisted = unpinned.filter((fn) => !(fn in LEFT_UNPINNED))
    expect(
      unlisted,
      'these functions have no search_path: add SET search_path = public (or a schema list that resolves every name in the body) in the migration that creates them, or list them in LEFT_UNPINNED with the reason',
    ).toEqual([])
    const pinnedNow = Object.keys(LEFT_UNPINNED).filter((fn) => !unpinned.includes(fn))
    expect(pinnedNow, 'these listed functions have a search_path now: take them off LEFT_UNPINNED').toEqual([])
  })
})

describe('function search_path: the pinned functions still run', () => {
  it('normalises counterparties and org numbers as before', async () => {
    const { rows } = await getPool().query(
      `SELECT public.ledger_key('KORTKÖP 241105 ICA SUPERMARKET AB') AS ledger,
              public.normalize_counterparty_key('PAYPAL *SPOTIFY AB') AS counterparty,
              public.normalize_org_number('556036-0793') AS valid_org,
              public.normalize_org_number('556036-0794') AS invalid_org`,
    )
    expect(rows[0]).toEqual({ ledger: 'ica supermarket', counterparty: 'spotify', valid_org: '5560360793', invalid_org: null })
  })

  it('generates an inbox local part from a company name', async () => {
    const { rows } = await getPool().query<{ local_part: string }>(
      `SELECT public.generate_inbox_local_part('Åkesson & Co AB') AS local_part`,
    )
    expect(rows[0]!.local_part).toMatch(/^akesson-co-ab-[a-z2-9]{4}$/)
  })

  it('keeps the statement_timeout the pre-request hook sets after the call returns', async () => {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      await client.query(`SELECT set_config('request.path', '/rpc/import_sie_chunk', true)`)
      await client.query(`SET LOCAL ROLE authenticated`)
      await client.query(`SET LOCAL statement_timeout = '8s'`)
      await client.query(`SET LOCAL search_path = pg_catalog`)
      await client.query('SELECT public.pre_request_statement_timeout()')
      const { rows } = await client.query<{ timeout: string; path: string }>(
        `SELECT current_setting('statement_timeout') AS timeout, current_setting('search_path') AS path`,
      )
      expect(rows[0]!.timeout).toBe('30s')
      // The function's own search_path ends with the call.
      expect(rows[0]!.path).toBe('pg_catalog')
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('writes the audit row of a session write, with the session user as actor', async () => {
    const ownerId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: ownerId })
    await insertCompanyMember({ companyId, userId: ownerId, role: 'owner' })
    // A key is minted on the service role (20261207022000); the session's own
    // write is a change to it.
    const { rows: minted } = await getPool().query<{ id: string }>(
      `INSERT INTO public.api_keys (user_id, company_id, key_hash, key_prefix, name, scopes)
       VALUES ($1, $2, $3, 'gnubok_sk_audit000', 'Audited key', ARRAY['companies:read'])
       RETURNING id`,
      [ownerId, companyId, createHash('sha256').update(randomUUID()).digest('hex')],
    )
    const keyId = minted[0]!.id
    const audit = await withUserContext(ownerId, async (client) => {
      await client.query('UPDATE public.api_keys SET unattended_commit_limit = 5000 WHERE id = $1', [keyId])
      const res = await client.query<{ action: string; user_id: string; company_id: string }>(
        `SELECT action, user_id, company_id FROM public.audit_log
          WHERE table_name = 'api_keys' AND record_id = $1 AND action = 'UPDATE'`,
        [keyId],
      )
      return res.rows
    })
    expect(audit).toEqual([{ action: 'UPDATE', user_id: ownerId, company_id: companyId }])
  })

  it('derives an invoice remaining amount on insert', async () => {
    const ownerId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: ownerId })
    await insertCompanyMember({ companyId, userId: ownerId, role: 'owner' })
    const invoiceId = randomUUID()
    const { rows } = await getPool().query<{ remaining_amount: string }>(
      `INSERT INTO public.invoices (id, user_id, company_id, invoice_number, invoice_date, due_date, status, total)
       VALUES ($1, $2, $3, $4, '2026-08-01', '2026-08-31', 'sent', 1250)
       RETURNING remaining_amount`,
      [invoiceId, ownerId, companyId, `F-${invoiceId.slice(0, 8)}`],
    )
    expect(Number(rows[0]!.remaining_amount)).toBe(1250)
  })
})
