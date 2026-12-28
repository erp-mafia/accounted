import { describe, expect, it } from 'vitest'
import { getPool } from '@/tests/pg/setup'

/**
 * pg-real coverage for 20261207234000_change_feed_updated_at_indexes.sql,
 * 20261211010843_payroll_days_change_feed_indexes.sql and
 * 20261226101943_articles_change_feed_index.sql.
 *
 * ?updated_since on the v1 invoice, supplier invoice, customer, supplier, article,
 * employee, absence day and worked day lists reads one company's rows with updated_at at or after the
 * watermark, ordered (updated_at, id). What makes each page one range scan is
 * a catalog property: a plain btree keyed (company_id, updated_at, id) on each
 * table. That is what this asserts, so a later index cleanup cannot drop or
 * reorder them unnoticed.
 *
 * Deliberately NOT asserted: the EXPLAIN shape. A fresh fixture holds a
 * handful of rows, where the planner rightly prefers a sort or a seq scan
 * whatever indexes exist (same reasoning as
 * journal-entries-list-order-indexes.pg.test.ts).
 */

const EXPECTED: Array<{ table: string; index: string }> = [
  { table: 'invoices', index: 'idx_invoices_company_updated_at' },
  { table: 'supplier_invoices', index: 'idx_supplier_invoices_company_updated_at' },
  { table: 'customers', index: 'idx_customers_company_updated_at' },
  { table: 'suppliers', index: 'idx_suppliers_company_updated_at' },
  { table: 'articles', index: 'idx_articles_company_updated_at' },
  { table: 'employees', index: 'idx_employees_company_updated_at' },
  { table: 'salary_absence_days', index: 'idx_salary_absence_days_company_updated_at' },
  { table: 'salary_worked_days', index: 'idx_salary_worked_days_company_updated_at' },
]

type IndexRow = {
  table_name: string
  index_name: string
  columns: string[]
  predicate: string | null
  is_unique: boolean
  is_valid: boolean
}

async function loadIndexes(): Promise<Map<string, IndexRow>> {
  const { rows } = await getPool().query<IndexRow>(
    `SELECT ct.relname AS table_name,
            ci.relname AS index_name,
            array_agg(a.attname::text ORDER BY k.ord) AS columns,
            pg_get_expr(i.indpred, i.indrelid) AS predicate,
            i.indisunique AS is_unique,
            i.indisvalid AS is_valid
       FROM pg_index i
       JOIN pg_class ci ON ci.oid = i.indexrelid
       JOIN pg_class ct ON ct.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = ct.relnamespace
       CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE n.nspname = 'public'
        AND ci.relname = ANY($1::text[])
      GROUP BY ct.relname, ci.relname, i.indpred, i.indrelid, i.indisunique, i.indisvalid`,
    [EXPECTED.map((e) => e.index)],
  )
  return new Map(rows.map((row) => [row.index_name, row]))
}

describe('change feed updated_at indexes.pg', () => {
  it('creates one index per change-feed table, on that table', async () => {
    const found = await loadIndexes()
    for (const { table, index } of EXPECTED) {
      expect({ index, table: found.get(index)?.table_name }).toEqual({ index, table })
    }
  })

  it('keys each on (company_id, updated_at, id), the change feed filter and order', async () => {
    const found = await loadIndexes()
    for (const { index } of EXPECTED) {
      expect({ index, columns: found.get(index)?.columns }).toEqual({
        index,
        columns: ['company_id', 'updated_at', 'id'],
      })
    }
  })

  it('keeps them plain and valid: no predicate, not unique', async () => {
    const found = await loadIndexes()
    for (const { index } of EXPECTED) {
      const row = found.get(index)
      expect({ index, predicate: row?.predicate ?? null, unique: row?.is_unique, valid: row?.is_valid }).toEqual({
        index,
        predicate: null,
        unique: false,
        valid: true,
      })
    }
  })
})
