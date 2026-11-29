/**
 * The koppla-bort history a rättelse asks (wasUnlinkedFromBankRow,
 * lib/reconciliation/voucher-bank-link.ts) is an index read, not a read of
 * the whole payment_match_log, on real Postgres
 * (20261129171317_payment_match_log_unmatched_verifikat_index).
 *
 * Both of its queries, as PostgREST runs them: an 'unmatched' row with no
 * reason naming the verifikat as the row's pointer, and one naming it among a
 * split row's journal_entry_ids. With sequential scans priced out, a plan
 * that can use the partial indexes does; the control, the same question
 * without the reason, cannot, so the assertion tells the two apart. And the
 * indexes answer what the table answers.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool } from './setup'
import { insertTransaction, seedCompany } from './fixtures'

const POINTER_INDEX = 'payment_match_log_unmatched_entry_idx'
const SPLIT_INDEX = 'payment_match_log_unmatched_entry_ids_idx'

/** The pointer read, as PostgREST runs .eq('previous_state->>journal_entry_id', id). */
const BY_POINTER = `SELECT id FROM public.payment_match_log
  WHERE action = 'unmatched' AND (previous_state->>'reason') IS NULL
    AND (previous_state->>'journal_entry_id') = $1
  LIMIT 1`

/** The split read, as PostgREST runs .contains('previous_state', { journal_entry_ids: [id] }). */
const BY_SPLIT = `SELECT id FROM public.payment_match_log
  WHERE action = 'unmatched' AND (previous_state->>'reason') IS NULL
    AND previous_state @> $1::jsonb
  LIMIT 1`

/** The control: the pointer read without the reason, which the indexes' predicate does not cover. */
const WITHOUT_REASON = `SELECT id FROM public.payment_match_log
  WHERE action = 'unmatched' AND (previous_state->>'journal_entry_id') = $1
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
  it('is read through the partial indexes, both ways, and answers what the table answers', { timeout: 60_000 }, async () => {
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

    // Both reads use their index.
    expect(await indexesUsed(BY_POINTER, [unlinkedByPointer])).toContain(POINTER_INDEX)
    expect(await indexesUsed(BY_SPLIT, [JSON.stringify({ journal_entry_ids: [unlinkedInSplit] })])).toContain(SPLIT_INDEX)
    // The control cannot: the assertion above tells an index read from a table read.
    const control = await indexesUsed(WITHOUT_REASON, [unlinkedByPointer])
    expect(control).not.toContain(POINTER_INDEX)
    expect(control).not.toContain(SPLIT_INDEX)

    // And they answer what the table answers.
    const found = async (sql: string, param: unknown) => (await getPool().query(sql, [param])).rows.length > 0
    expect(await found(BY_POINTER, unlinkedByPointer)).toBe(true)
    expect(await found(BY_SPLIT, JSON.stringify({ journal_entry_ids: [unlinkedInSplit] }))).toBe(true)
    expect(await found(BY_POINTER, ignoredRelease)).toBe(false)
    expect(await found(BY_POINTER, never)).toBe(false)
    expect(await found(BY_SPLIT, JSON.stringify({ journal_entry_ids: [never] }))).toBe(false)
  })
})
