/**
 * One bank row linked to MAX_BANK_ROW_VOUCHER_LINKS existing verifikat (a
 * payment provider's payout that settles one verifikat per sale), and unlinked
 * again, through the action every door calls and the real triggers.
 *
 * The triggers check every link row, and the deferred split guard sums them at
 * commit, so the cap only holds if the database takes a full split in one
 * statement inside its timeout. No mocked client can say that.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { matchPairs, unmatchLink } from '@/lib/reconciliation/actions'
import { unlinkReconciliation } from '@/lib/reconciliation/bank-reconciliation'
import { MAX_BANK_ROW_VOUCHER_LINKS } from '@/lib/reconciliation/limits'
import { insertCashAccount, insertTransaction, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const SALE = 100
/** The statement timeout of the hosted database's API roles. */
const STATEMENT_TIMEOUT = '8s'

let companyId: string
let userId: string
let accountKey: string
let transactionId: string
const entryIds = Array.from({ length: MAX_BANK_ROW_VOUCHER_LINKS }, () => randomUUID())

/** One posted verifikat per sale, 1930 against 3001, posted together. */
async function postSales(fiscalPeriodId: string): Promise<void> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
       SELECT id, $2, $3, $4, ordinality, 'A', '2026-06-01', 'Försäljning', 'manual', 'draft'
         FROM unnest($1::uuid[]) WITH ORDINALITY AS sale (id, ordinality)`,
      [entryIds, userId, companyId, fiscalPeriodId],
    )
    await client.query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, currency, sort_order)
       SELECT id, account_number, debit_amount, credit_amount, 'SEK', sort_order
         FROM unnest($1::uuid[]) AS sale (id),
              (VALUES ('1930', $2::numeric, 0::numeric, 0), ('3001', 0, $2::numeric, 1))
                AS line (account_number, debit_amount, credit_amount, sort_order)`,
      [entryIds, SALE],
    )
    await client.query("UPDATE public.journal_entries SET status = 'posted' WHERE id = ANY ($1::uuid[])", [entryIds])
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

const linksOf = async (): Promise<{ links: number; total: number }> => {
  const { rows } = await getPool().query<{ links: number; total: number }>(
    `SELECT count(*)::int AS links, coalesce(sum(allocated_amount), 0)::float AS total
       FROM public.transaction_voucher_links WHERE transaction_id = $1`,
    [transactionId],
  )
  return rows[0]
}

beforeAll(async () => {
  const seeded = await seedCompany()
  companyId = seeded.companyId
  userId = seeded.userId
  const cashAccountId = await insertCashAccount({ companyId, ledgerAccount: '1930' })
  accountKey = `bank:${cashAccountId}`
  await postSales(seeded.fiscalPeriodId)
  transactionId = await insertTransaction({
    companyId,
    userId,
    amount: SALE * entryIds.length,
    date: '2026-06-01',
    cashAccountId,
  })
}, 120_000)

describe('one bank row against MAX_BANK_ROW_VOUCHER_LINKS verifikat', () => {
  it('takes the links, and lets go of them, in one statement each inside the statement timeout', async () => {
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`)
      const inserted = await client.query(
        `INSERT INTO public.transaction_voucher_links
           (user_id, company_id, transaction_id, journal_entry_id, allocated_amount, role)
         SELECT $2, $3, $4, id, $5, 'bank_line' FROM unnest($1::uuid[]) AS sale (id)`,
        [entryIds, userId, companyId, transactionId, SALE],
      )
      expect(inserted.rowCount).toBe(entryIds.length)
      await client.query('SET CONSTRAINTS ALL IMMEDIATE')
      const deleted = await client.query('DELETE FROM public.transaction_voucher_links WHERE company_id = $1 AND transaction_id = $2', [
        companyId,
        transactionId,
      ])
      expect(deleted.rowCount).toBe(entryIds.length)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }, 60_000)

  it('links every verifikat, announces each, and unlinks them all again', async () => {
    const supabase = createToolPgClient({ actingUserId: userId })
    // Counted, not delivered: what a delivery does is not under test here.
    const emit = vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined)
    const announced = (type: string) => emit.mock.calls.filter(([event]) => event.type === type).length

    const linked = await matchPairs(supabase, companyId, userId, accountKey, {
      pairs: [{ external_ids: [transactionId], journal_entry_ids: entryIds }],
    })

    expect(linked?.skipped).toEqual([])
    expect(linked?.applied).toHaveLength(entryIds.length)
    expect(await linksOf()).toEqual({ links: entryIds.length, total: SALE * entryIds.length })
    expect(announced('transaction.reconciled')).toBe(entryIds.length)
    expect(announced('reconciliation.matched')).toBe(entryIds.length)

    const unlinked = await unmatchLink(supabase, companyId, userId, accountKey, transactionId)

    expect(unlinked).toMatchObject({ external_id: transactionId })
    expect(await linksOf()).toEqual({ links: 0, total: 0 })
    const { rows } = await getPool().query<{ named: number }>(
      `SELECT jsonb_array_length(previous_state -> 'journal_entry_ids') AS named
         FROM public.payment_match_log WHERE transaction_id = $1 AND action = 'unmatched'`,
      [transactionId],
    )
    expect(rows).toEqual([{ named: entryIds.length }])
    emit.mockRestore()
  }, 180_000)

  /** Links the row to every verifikat again, and counts its logged unlinks. */
  const linkAll = async (): Promise<number> => {
    await matchPairs(createToolPgClient({ actingUserId: userId }), companyId, userId, accountKey, {
      pairs: [{ external_ids: [transactionId], journal_entry_ids: entryIds }],
    })
    expect(await linksOf()).toEqual({ links: entryIds.length, total: SALE * entryIds.length })
    return unlinksLogged()
  }
  const unlinksLogged = async (): Promise<number> => {
    const { rows } = await getPool().query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.payment_match_log WHERE transaction_id = $1 AND action = 'unmatched'",
      [transactionId],
    )
    return rows[0].n
  }

  it('is let go of once when two people unlink it at the same moment', async () => {
    const emit = vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined)
    const loggedBefore = await linkAll()
    // Both have read the linked row before either clears it: each clear waits
    // until the other call has come as far.
    let waiting = 0
    let release = () => {}
    const bothHaveRead = new Promise<void>((resolve) => {
      release = resolve
    })
    const supabase = createToolPgClient({
      actingUserId: userId,
      beforeRequest: async (method, url) => {
        if (method !== 'PATCH' || !url.includes('/transactions?')) return
        waiting += 1
        if (waiting === 2) release()
        await bothHaveRead
      },
    })

    const answers = await Promise.all(
      [1, 2].map(() => unlinkReconciliation(supabase, companyId, transactionId, userId)),
    )

    expect(waiting).toBe(2)
    expect(answers.filter((answer) => answer.success)).toHaveLength(1)
    expect(answers.find((answer) => !answer.success)).toMatchObject({ code: 'NOT_LINKED' })
    expect(await linksOf()).toEqual({ links: 0, total: 0 })
    expect(await unlinksLogged()).toBe(loggedBefore + 1)
    emit.mockRestore()
  }, 180_000)

  it('is unlinked, and logged, when the links went but the answer was lost', async () => {
    const emit = vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined)
    const loggedBefore = await linkAll()
    let deletes = 0
    const supabase = createToolPgClient({
      actingUserId: userId,
      afterResponse: async (method) => {
        if (method === 'DELETE' && ++deletes === 1) throw new Error('connection reset')
      },
    })

    const answer = await unlinkReconciliation(supabase, companyId, transactionId, userId)

    expect(answer).toMatchObject({ success: true })
    expect(answer.previousJournalEntryIds).toHaveLength(entryIds.length)
    expect(await linksOf()).toEqual({ links: 0, total: 0 })
    const { rows } = await getPool().query(
      'SELECT journal_entry_id, reconciliation_method, is_business FROM public.transactions WHERE id = $1',
      [transactionId],
    )
    expect(rows).toEqual([{ journal_entry_id: null, reconciliation_method: null, is_business: null }])
    expect(await unlinksLogged()).toBe(loggedBefore + 1)
    emit.mockRestore()
  }, 180_000)
})
