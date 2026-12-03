import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

/**
 * pg-real coverage for
 * 20261203180000_verifikat_needs_doc_spend_item_current_signature.sql:
 * spend_item joins the needs-doc list of verifikat_without_documents and
 * list_verifikat_missing_underlag on their current signatures (with
 * p_include_imported, 20261127194500), and each function has exactly one
 * definition. Also where a six- or eleven-argument copy existed before the
 * migration ran: the order production would have applied an earlier draft
 * of the spend family in, after 20261127194500. Two definitions would make
 * every call that names only the parameters both share ambiguous (42725 in
 * Postgres, PGRST203 from PostgREST).
 */

const MIGRATION = readFileSync(
  join(process.cwd(), 'supabase/migrations', '20261203180000_verifikat_needs_doc_spend_item_current_signature.sql'),
  'utf8',
)

const CURRENT = [
  {
    name: 'list_verifikat_missing_underlag',
    args:
      'p_company_id uuid, p_period_id uuid, p_series text, p_date_from date, p_date_to date, p_search_pattern text, ' +
      'p_search_voucher_series text, p_search_voucher_number integer, p_order text[], p_limit integer, p_offset integer, ' +
      'p_include_imported boolean',
    secdef: true,
  },
  {
    name: 'verifikat_without_documents',
    args:
      'p_company_id uuid, p_since date, p_min_amount numeric, p_limit integer, p_offset integer, p_until date, ' +
      'p_include_imported boolean',
    secdef: true,
  },
]

async function definitions(client: PoolClient): Promise<Array<{ name: string; args: string; secdef: boolean }>> {
  const { rows } = await client.query<{ name: string; args: string; secdef: boolean }>(
    `SELECT p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args, p.prosecdef AS secdef
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('verifikat_without_documents', 'list_verifikat_missing_underlag')
      ORDER BY 1, 2`,
  )
  return rows
}

describe('the needs-doc functions with spend_item: one definition each', () => {
  it('has exactly one definition of each function, on its current arguments', async () => {
    const client = await getPool().connect()
    try {
      expect(await definitions(client)).toEqual(CURRENT)
    } finally {
      client.release()
    }
  })

  it('leaves one definition of each where a six- or eleven-argument copy existed', async () => {
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      // The copies an earlier draft would have added beside the current
      // signatures (CREATE OR REPLACE on the old argument lists).
      await client.query(
        `CREATE FUNCTION public.verifikat_without_documents(
           p_company_id uuid, p_since date DEFAULT NULL, p_min_amount numeric DEFAULT 0,
           p_limit integer DEFAULT 20, p_offset integer DEFAULT 0, p_until date DEFAULT NULL)
         RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"ok": false}'::jsonb $$`,
      )
      await client.query(
        `CREATE FUNCTION public.list_verifikat_missing_underlag(
           p_company_id uuid, p_period_id uuid DEFAULT NULL, p_series text DEFAULT NULL,
           p_date_from date DEFAULT NULL, p_date_to date DEFAULT NULL, p_search_pattern text DEFAULT NULL,
           p_search_voucher_series text DEFAULT NULL, p_search_voucher_number integer DEFAULT NULL,
           p_order text[] DEFAULT NULL, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0)
         RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"ok": false}'::jsonb $$`,
      )
      expect(await definitions(client)).toHaveLength(4)
      await client.query('SAVEPOINT ambiguous')
      await expect(
        client.query('SELECT public.verifikat_without_documents(p_company_id => $1::uuid, p_limit => 1, p_offset => 0)', [randomUUID()]),
      ).rejects.toMatchObject({ code: '42725' })
      await client.query('ROLLBACK TO SAVEPOINT ambiguous')

      await client.query(MIGRATION)

      expect(await definitions(client)).toEqual(CURRENT)
      const { rows } = await client.query<{ answer: { ok: boolean } }>(
        'SELECT public.verifikat_without_documents(p_company_id => $1::uuid, p_limit => 1, p_offset => 0) AS answer',
        [randomUUID()],
      )
      expect(rows[0].answer.ok).toBe(true)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('lists a posted spend_item verifikat without underlag on both surfaces, called with the old parameters only', async () => {
    const seed = await seedCompany()
    const entryId = await insertPostedJournalEntry({
      ...seed,
      entryDate: '2026-09-30',
      voucherSeries: 'A',
      sourceType: 'spend_item',
      sourceId: randomUUID(),
      description: 'Kortköp Papper & Penna AB (Anna Exempel), Pleo',
      lines: [
        { accountNumber: '6110', debitAmount: 500, creditAmount: 0 },
        { accountNumber: '2641', debitAmount: 125, creditAmount: 0 },
        { accountNumber: '1940', debitAmount: 0, creditAmount: 625 },
      ],
    })
    const pool = getPool()

    const surface = await pool.query<{ answer: { ok: boolean; verifikat: Array<{ journal_entry_id: string }> } }>(
      'SELECT public.verifikat_without_documents(p_company_id => $1::uuid, p_limit => 100, p_offset => 0) AS answer',
      [seed.companyId],
    )
    expect(surface.rows[0].answer.ok).toBe(true)
    expect(surface.rows[0].answer.verifikat.map((v) => v.journal_entry_id)).toContain(entryId)

    const list = await pool.query<{ answer: { ok: boolean; ids: string[] } }>(
      'SELECT public.list_verifikat_missing_underlag(p_company_id => $1::uuid, p_limit => 100, p_offset => 0) AS answer',
      [seed.companyId],
    )
    expect(list.rows[0].answer.ok).toBe(true)
    expect(list.rows[0].answer.ids).toContain(entryId)
  })
})
