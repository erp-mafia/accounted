/**
 * Bank rows both ways linked together to the verifikat that books their net:
 * the day's deposit and its refunds against a day report with one line on 1930.
 * Through the MCP tools and the action every door calls, over a real PostgREST
 * and the real triggers: the rule is the database's as much as the engine's,
 * and no mocked client can say that the two agree.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { eventBus } from '@/lib/events/bus'
import { matchPairs, unmatchLink } from '@/lib/reconciliation/actions'
import { insertCashAccount, insertPostedJournalEntry, insertTransaction, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { installClaimsAuthUid } from './claims-auth-uid'
import { createToolPgClient } from './client'

// delete_last_voucher asks who is signed in.
beforeAll(installClaimsAuthUid)

const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }

type Day = Awaited<ReturnType<typeof dayOf>>

/** 4 000 in and two refunds of 250 out on the bank; the day report books 3 500 in debet on 1930. */
async function dayOf(options: { refunds?: number[] } = {}) {
  const seeded = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type) VALUES ($1, $2, 'Butik AB', 'aktiebolag')`,
    [seeded.userId, seeded.companyId],
  )
  await getPool().query(`SELECT public.seed_chart_of_accounts($1::uuid, 'aktiebolag')`, [seeded.companyId])
  const cashAccountId = await insertCashAccount({ companyId: seeded.companyId, ledgerAccount: '1930' })
  const c = {
    ...seeded,
    cashAccountId,
    accountKey: `bank:${cashAccountId}`,
    db: createToolPgClient({ actingUserId: seeded.userId }),
  }
  const deposit = await row(c, 4000)
  const refunds: string[] = []
  for (const amount of options.refunds ?? [-250, -250]) refunds.push(await row(c, amount))
  const report = await voucher(c, [['1930', 3500], ['3001', -3500]])
  return { ...c, deposit, refunds, rows: [deposit, ...refunds], report }
}

type Books = { companyId: string; userId: string; fiscalPeriodId: string; cashAccountId: string }

function row(c: Books, amount: number): Promise<string> {
  return insertTransaction({ companyId: c.companyId, userId: c.userId, amount, date: '2026-06-02', cashAccountId: c.cashAccountId })
}

/** A posted verifikat; positive amounts in debet. Numbered clear of the ones a storno takes from the sequence. */
function voucher(c: Books, lines: Array<[string, number]>, voucherNumber = 101): Promise<string> {
  return insertPostedJournalEntry({
    companyId: c.companyId,
    userId: c.userId,
    fiscalPeriodId: c.fiscalPeriodId,
    entryDate: '2026-06-02',
    description: 'Dagrapport',
    voucherNumber,
    lines: lines.map(([accountNumber, amount]) => ({
      accountNumber,
      debitAmount: Math.max(amount, 0),
      creditAmount: Math.max(-amount, 0),
    })),
  })
}

async function call(c: Day, name: string, args: Record<string, unknown>) {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`no MCP tool named ${name}`)
  return (await tool.execute(args, c.companyId, c.userId, c.db as never, actor)) as Record<string, unknown>
}

const approve = (c: Day, staged: Record<string, unknown>) =>
  call(c, 'gnubok_approve_pending_operation', { operation_id: staged.operation_id, confirmed: true })

const link = (c: Day, rows: string[], entryId = c.report, options: { dryRun?: boolean } = {}) =>
  matchPairs(c.db, c.companyId, c.userId, c.accountKey, { pairs: [{ external_ids: rows, journal_entry_ids: [entryId] }] }, options)

/** Every link of the company's bank rows, and what the rows themselves say. */
async function state(c: Day) {
  const { rows: links } = await getPool().query<{ transaction_id: string; journal_entry_id: string; amount: number }>(
    `SELECT transaction_id, journal_entry_id, allocated_amount::float AS amount
       FROM public.transaction_voucher_links WHERE company_id = $1 ORDER BY allocated_amount, transaction_id`,
    [c.companyId],
  )
  const { rows: marked } = await getPool().query<{ id: string }>(
    `SELECT id FROM public.transactions WHERE company_id = $1 AND reconciliation_method = 'manual' AND is_business`,
    [c.companyId],
  )
  const { rows: open } = await getPool().query<{ id: string }>('SELECT id FROM public.open_bank_rows WHERE company_id = $1', [c.companyId])
  return { links, marked: marked.map((r) => r.id).sort(), open: open.map((r) => r.id).sort() }
}

const allLinkedTo = (c: Day, entryId: string) => ({
  links: expect.arrayContaining(c.rows.map((id) => expect.objectContaining({ transaction_id: id, journal_entry_id: entryId }))),
  marked: [...c.rows].sort(),
  open: [],
})
const allOpen = (c: Day) => ({ links: [], marked: [], open: [...c.rows].sort() })

describe('through the MCP tools', () => {
  it('previews, stages and links the day in one pair, balances the account, and unlinks it whole', async () => {
    const c = await dayOf()
    const pair = { account_key: c.accountKey, pairs: [{ external_ids: c.rows, journal_entry_ids: [c.report] }] }

    const staged = await call(c, 'gnubok_reconcile_match', pair)
    expect(staged.preview).toMatchObject({
      pair_count: 1,
      pairs: [{ external_ids: c.rows, journal_entry_ids: [c.report] }],
      skipped_at_stage: [],
    })
    expect(await state(c)).toEqual(allOpen(c))

    await approve(c, staged)
    expect(await state(c)).toEqual(allLinkedTo(c, c.report))
    // Without dates the status counts from 1 January of the year the test runs in.
    const status = await call(c, 'gnubok_get_reconciliation_status', { account_key: c.accountKey, date_from: '2026-01-01', date_to: '2026-12-31' })
    expect(status).toMatchObject({ unexplained_difference: 0, is_reconciled: true })

    const unlink = await call(c, 'gnubok_reconcile_unmatch', { account_key: c.accountKey, external_id: c.refunds[0] })
    expect([...(unlink.preview as { released_external_ids: string[] }).released_external_ids].sort()).toEqual([...c.rows].sort())
    const { rows: [proposal] } = await getPool().query<{ title: string }>(
      'SELECT title FROM public.pending_operations WHERE id = $1',
      [unlink.operation_id],
    )
    expect(proposal.title).toContain('3 rader som kopplats tillsammans')
    await approve(c, unlink)
    expect(await state(c)).toEqual(allOpen(c))
  }, 60_000)

  it('stages nothing when a row is missing from the pair, and says what the sums are', async () => {
    const c = await dayOf()
    await expect(
      call(c, 'gnubok_reconcile_match', {
        account_key: c.accountKey,
        pairs: [{ external_ids: [c.deposit, c.refunds[0]], journal_entry_ids: [c.report] }],
      }),
    ).rejects.toMatchObject({ code: 'BANK_ANCHOR_REFUSED', message: expect.stringMatching(/tillsammans 3750.*bokför 3500 på 1930/) })
  })
})

describe('all rows or none', () => {
  it('takes a payout less its fees on 1686, to the öre', async () => {
    const c = await dayOf()
    const cash = await insertCashAccount({ companyId: c.companyId, ledgerAccount: '1686' })
    const rows: string[] = []
    for (const amount of [595, 129, -64.5, -10.73, -4.17, -3.74, -0.9, -0.65]) rows.push(await row({ ...c, cashAccountId: cash }, amount))
    const payout = await voucher(c, [['1686', 639.31], ['1930', -639.31]], 102)
    const pairs = [{ external_ids: rows, journal_entry_ids: [payout] }]
    expect(await matchPairs(c.db, c.companyId, c.userId, `bank:${cash}`, { pairs })).toMatchObject({
      skipped: [],
      applied: rows.map((external_id) => ({ external_id, journal_entry_id: payout })),
    })
  })

  it('announces every row, on the link and on the unlink', async () => {
    const c = await dayOf()
    const emit = vi.spyOn(eventBus, 'emit').mockResolvedValue(undefined)
    const announced = (type: string) =>
      emit.mock.calls.flatMap(([e]) => (e.type === type ? [(e.payload as { externalId: string }).externalId] : [])).sort()
    try {
      expect(await link(c, c.rows)).toMatchObject({ skipped: [], applied: c.rows.map((id) => ({ external_id: id, journal_entry_id: c.report })) })
      expect(announced('reconciliation.matched')).toEqual([...c.rows].sort())
      const undone = await unmatchLink(c.db, c.companyId, c.userId, c.accountKey, c.deposit)
      expect(undone).toMatchObject({ external_id: c.deposit, previous_journal_entry_id: c.report })
      expect(undone?.released_external_ids).toHaveLength(3)
      expect(announced('reconciliation.unmatched')).toEqual([...c.rows].sort())
    } finally {
      emit.mockRestore()
    }
    const { rows } = await getPool().query(
      `SELECT action, count(*)::int AS n FROM public.payment_match_log WHERE transaction_id = ANY($1) GROUP BY action ORDER BY action`,
      [c.rows],
    )
    expect(rows).toEqual([{ action: 'matched', n: 3 }, { action: 'unmatched', n: 3 }])
  })

  it('skips the whole pair for one row that is ignored, linked elsewhere, on another account or on none', async () => {
    const c = await dayOf()
    const refusedFor = async (sql: string, params: unknown[]) => {
      await getPool().query(sql, params)
      const answer = await link(c, c.rows)
      expect(answer?.applied).toEqual([])
      expect(answer?.skipped).toHaveLength(1)
      expect((await state(c)).links.filter((l) => l.journal_entry_id === c.report)).toEqual([])
      return answer!.skipped[0].code
    }
    const refund = c.refunds[1]
    expect(await refusedFor('UPDATE public.transactions SET is_ignored = true WHERE id = $1', [refund])).toBe('ROW_IGNORED')
    await getPool().query('UPDATE public.transactions SET is_ignored = false WHERE id = $1', [refund])

    const other = await insertCashAccount({ companyId: c.companyId, ledgerAccount: '1940' })
    expect(await refusedFor('UPDATE public.transactions SET cash_account_id = $2 WHERE id = $1', [refund, other])).toBe('NOT_FOUND')
    expect(await refusedFor('UPDATE public.transactions SET cash_account_id = NULL WHERE id = $1', [refund])).toBe('BANK_ANCHOR_REFUSED')
    await getPool().query('UPDATE public.transactions SET cash_account_id = $2 WHERE id = $1', [refund, c.cashAccountId])

    const own = await voucher(c, [['3001', 250], ['1930', -250]], 102)
    expect(
      await refusedFor("UPDATE public.transactions SET journal_entry_id = $2, reconciliation_method = 'manual' WHERE id = $1", [refund, own]),
    ).toBe('ALREADY_LINKED')
  })

  it('refuses the group while another row holds the verifikat, and says to unlink that one first', async () => {
    const c = await dayOf()
    // What a person could do before: rows that go the verifikat's way, one by one.
    const part = await row(c, 3500)
    expect((await link(c, [part]))?.applied).toHaveLength(1)
    expect((await link(c, c.rows))?.skipped).toMatchObject([
      { code: 'VOUCHER_BANK_LEG_CONSUMED', message: expect.stringContaining('koppla från de andra först') },
    ])
    // The refunds without their deposit are told the way: all at once.
    expect((await link(c, c.refunds))?.applied).toEqual([])
  })

  it('previews what the link does when two pairs of one request name the same verifikat', async () => {
    const c = await dayOf()
    const second = [await row(c, 3600), await row(c, -100)]
    const pairs = [c.rows, second].map((external_ids) => ({ external_ids, journal_entry_ids: [c.report] }))
    const run = (dryRun: boolean) => matchPairs(c.db, c.companyId, c.userId, c.accountKey, { pairs }, { dryRun })
    const preview = await run(true)
    const live = await run(false)
    for (const answer of [preview, live]) {
      expect(answer?.applied.map((a) => a.external_id)).toEqual(c.rows)
      expect(answer?.skipped).toMatchObject([{ pair: pairs[1], code: 'VOUCHER_BANK_LEG_CONSUMED' }])
    }
  })

  it.each(['the row first', 'the group first'])('previews a row that two pairs name as the link does: %s', async (order) => {
    const c = await dayOf()
    const lone = await voucher(c, [['1930', 4000], ['3001', -4000]], 102)
    const pairs = [
      { external_ids: [c.deposit], journal_entry_ids: [lone] },
      { external_ids: c.rows, journal_entry_ids: [c.report] },
    ]
    if (order === 'the group first') pairs.reverse()
    for (const dryRun of [true, false]) {
      const answer = await matchPairs(c.db, c.companyId, c.userId, c.accountKey, { pairs }, { dryRun })
      expect(answer?.applied.map((a) => a.external_id)).toEqual(pairs[0].external_ids)
      expect(answer?.skipped).toMatchObject([{ pair: pairs[1], code: 'ALREADY_LINKED' }])
    }
  })

  it('lets at most one of two groups in when both are sent at the same moment', async () => {
    const c = await dayOf()
    const second = [await row(c, 3600), await row(c, -100)]
    const answers = await Promise.all([link(c, c.rows), link(c, second)])
    const linked = answers.flatMap((a) => a?.applied ?? []).map((a) => a.external_id).sort()
    const { links, marked } = await state(c)
    expect(links.map((l) => l.transaction_id).sort()).toEqual(linked)
    expect(marked).toEqual(linked)
    expect([[], [...c.rows].sort(), [...second].sort()]).toContainEqual(linked)
  })

  it('is one link when the same request is sent twice at the same moment', async () => {
    const c = await dayOf()
    await Promise.all([link(c, c.rows), link(c, c.rows)])
    const { links, marked } = await state(c)
    // Both may be refused (busy), never half a group and never an unmarked one.
    expect([[], [...c.rows].sort()]).toContainEqual(links.map((l) => l.transaction_id).sort())
    expect(marked).toEqual(links.map((l) => l.transaction_id).sort())
  })

  it('leaves rows one way alone: each is linked on its own, by its pointer', async () => {
    const c = await dayOf({ refunds: [] })
    const parts = [await row(c, 1500), await row(c, 2000)]
    expect((await link(c, parts))?.applied).toHaveLength(2)
    const { rows } = await getPool().query('SELECT count(*)::int AS n FROM public.transactions WHERE journal_entry_id = $1', [c.report])
    expect(rows).toEqual([{ n: 2 }])
    const undone = await unmatchLink(c.db, c.companyId, c.userId, c.accountKey, parts[0])
    expect(undone).not.toHaveProperty('released_external_ids')
  })
})

describe('when the verifikat changes', () => {
  it('a storno sends every row back to open', async () => {
    const c = await dayOf()
    await link(c, c.rows)
    await reverseEntry(c.db, c.companyId, c.userId, c.report)
    const after = await state(c)
    expect(after.open).toEqual([...c.rows].sort())
    expect(after.links).toEqual([])
  })

  it.each([
    ['the same net on another income account', [['1930', 3500], ['3002', -3500]]],
    ['both ways on the bank account', [['1930', 4000], ['1930', -500], ['3001', -3500]]],
  ] as Array<[string, Array<[string, number]>]>)('a correction with %s takes the rows along', async (_name, lines) => {
    const c = await dayOf()
    await link(c, c.rows)
    const result = await correctEntry(c.db, c.companyId, c.userId, c.report, lines.map(([account_number, amount]) => ({
      account_number,
      debit_amount: Math.max(amount, 0),
      credit_amount: Math.max(-amount, 0),
    })))
    expect(result).not.toHaveProperty('transactionRelinkError')
    expect(await state(c)).toEqual(allLinkedTo(c, result.corrected.id))
  })

  it('deleting the correction, and then its storno, gives the original its rows again', async () => {
    const c = await dayOf()
    await link(c, c.rows)
    // Only the last number of a series can be deleted: the storno and the correction come after the report's.
    await getPool().query(
      `INSERT INTO public.voucher_sequences (user_id, company_id, fiscal_period_id, voucher_series, last_number) VALUES ($1, $2, $3, 'A', 101)`,
      [c.userId, c.companyId, c.fiscalPeriodId],
    )
    const { corrected, reversal } = await correctEntry(c.db, c.companyId, c.userId, c.report, [
      { account_number: '1930', debit_amount: 3500, credit_amount: 0 },
      { account_number: '3002', debit_amount: 0, credit_amount: 3500 },
    ])
    for (const id of [corrected.id, reversal.id]) {
      const { error } = await c.db.rpc('delete_last_voucher', { p_company_id: c.companyId, p_entry_id: id })
      expect(error).toBeNull()
    }
    const { rows } = await getPool().query('SELECT status FROM public.journal_entries WHERE id = $1', [c.report])
    expect(rows).toEqual([{ status: 'posted' }])
    expect(await state(c)).toEqual(allLinkedTo(c, c.report))
    expect((await unmatchLink(c.db, c.companyId, c.userId, c.accountKey, c.deposit))?.released_external_ids).toHaveLength(3)
  })

  it('a correction to another net sends every row back to open, and says so', async () => {
    const c = await dayOf()
    await link(c, c.rows)
    const result = await correctEntry(c.db, c.companyId, c.userId, c.report, [
      { account_number: '1930', debit_amount: 3400, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 3400 },
    ])
    expect(result.transactionRelinkError).toBe('BANK_ANCHOR_SETTLEMENT_CHANGED')
    expect(await state(c)).toEqual(allOpen(c))
  })
})
