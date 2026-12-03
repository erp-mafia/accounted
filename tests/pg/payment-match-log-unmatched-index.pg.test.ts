/**
 * The koppla-bort history a rättelse asks (wasUnlinkedFromBankRow,
 * lib/reconciliation/voucher-bank-link.ts) is read through an index per
 * read, on real Postgres: the pointer read through
 * 20261129171317_payment_match_log_unmatched_verifikat_index, the split read
 * through 20261129183517_payment_match_log_unmatched_split_index, never
 * through a scan of every 'unmatched' row, a slice every koppla bort grows
 * across all companies.
 *
 * Both of its queries, as a custom plan sees them: PostgREST binds the
 * action and the JSON keys, and a custom plan folds them in, which is what
 * lets the partial index match. An 'unmatched' row with no reason naming the
 * verifikat as the row's pointer (an index lookup), and one naming it among a
 * split row's journal_entry_ids (a GIN lookup). With sequential scans priced
 * out, a plan that can use a partial index does; the controls, the same
 * questions without the reason, cannot, so the assertions tell an index read
 * from a table read. The split read never reads the pointer index's slice.
 * And the indexes answer what the table answers. Whether the planner picks
 * them at production sizes shows only there (pg_stat_user_indexes).
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { insertTransaction, seedCompany } from './fixtures'

const POINTER_INDEX = 'payment_match_log_unmatched_entry_idx'
const SPLIT_INDEX = 'payment_match_log_unmatched_entry_ids_idx'

/** The pointer read, .eq('previous_state->>journal_entry_id', id), with the bound action and keys folded in. */
const BY_POINTER = `SELECT id FROM public.payment_match_log
  WHERE action = 'unmatched' AND (previous_state->>'reason') IS NULL
    AND (previous_state->>'journal_entry_id') = $1
  LIMIT 1`

/** The split read, .contains('previous_state', { journal_entry_ids: [id] }), with the bound action and keys folded in. */
const BY_SPLIT = `SELECT id FROM public.payment_match_log
  WHERE action = 'unmatched' AND (previous_state->>'reason') IS NULL
    AND previous_state @> $1::jsonb
  LIMIT 1`

/** The controls: both reads without the reason, which the indexes' predicates do not cover. */
const POINTER_WITHOUT_REASON = `SELECT id FROM public.payment_match_log
  WHERE action = 'unmatched' AND (previous_state->>'journal_entry_id') = $1
  LIMIT 1`
const SPLIT_WITHOUT_REASON = `SELECT id FROM public.payment_match_log
  WHERE action = 'unmatched' AND previous_state @> $1::jsonb
  LIMIT 1`

/** The index names a plan reads, with sequential scans priced out. */
async function indexesUsed(sql: string, params: unknown[]): Promise<string[]> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL enable_seqscan = off')
    const { rows } = await client.query<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${sql}`, params)
    const names: string[] = []
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return
      const record = node as Record<string, unknown>
      if (typeof record['Index Name'] === 'string') names.push(record['Index Name'])
      for (const value of Object.values(record)) {
        if (Array.isArray(value)) value.forEach(walk)
        else if (value && typeof value === 'object') walk(value)
      }
    }
    walk(rows[0]!['QUERY PLAN'])
    return names
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

describe('the koppla-bort history a rättelse asks', () => {
  it('is read through a partial index each way, and answers what the table answers', { timeout: 60_000 }, async () => {
    const { userId, companyId } = await seedCompany()
    const tx = await insertTransaction({ companyId, userId, amount: -500, date: '2026-03-10' })
    const unlinkedByPointer = randomUUID()
    const unlinkedInSplit = randomUUID()
    const ignoredRelease = randomUUID()
    const never = randomUUID()

    // The log as it fills: mostly matches and suggestions, a few koppla bort.
    await getPool().query(
      `INSERT INTO public.payment_match_log (user_id, transaction_id, action, new_state)
       SELECT $1, $2, 'matched', jsonb_build_object('journal_entry_id', gen_random_uuid())
       FROM generate_series(1, 500)`,
      [userId, tx],
    )
    for (const [previous] of [
      [{ journal_entry_id: unlinkedByPointer, journal_entry_ids: [unlinkedByPointer], reconciliation_method: 'auto_exact' }],
      [{ journal_entry_id: randomUUID(), journal_entry_ids: [randomUUID(), unlinkedInSplit], reconciliation_method: 'manual' }],
      [{ journal_entry_id: ignoredRelease, reconciliation_method: null, reason: 'verifikat_books_no_bank_line' }],
    ]) {
      await getPool().query(
        `INSERT INTO public.payment_match_log (user_id, transaction_id, action, previous_state) VALUES ($1, $2, 'unmatched', $3)`,
        [userId, tx, JSON.stringify(previous)],
      )
    }
    await getPool().query('ANALYZE public.payment_match_log')

    const split = JSON.stringify({ journal_entry_ids: [unlinkedInSplit] })
    // Each read uses its own index; the split read never reads the pointer index's slice.
    expect(await indexesUsed(BY_POINTER, [unlinkedByPointer])).toContain(POINTER_INDEX)
    expect(await indexesUsed(BY_SPLIT, [split])).toEqual([SPLIT_INDEX])
    // The controls cannot: the assertions above tell an index read from a table read.
    expect(await indexesUsed(POINTER_WITHOUT_REASON, [unlinkedByPointer])).toEqual([])
    expect(await indexesUsed(SPLIT_WITHOUT_REASON, [split])).toEqual([])

    // And it answers what the table answers.
    const found = async (sql: string, param: unknown) => (await getPool().query(sql, [param])).rows.length > 0
    expect(await found(BY_POINTER, unlinkedByPointer)).toBe(true)
    expect(await found(BY_SPLIT, JSON.stringify({ journal_entry_ids: [unlinkedInSplit] }))).toBe(true)
    expect(await found(BY_POINTER, ignoredRelease)).toBe(false)
    expect(await found(BY_POINTER, never)).toBe(false)
    expect(await found(BY_SPLIT, JSON.stringify({ journal_entry_ids: [never] }))).toBe(false)
  })
})
