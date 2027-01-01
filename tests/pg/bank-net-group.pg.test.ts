import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getClient, getPool } from './setup'
import { insertCashAccount, insertPostedJournalEntry, insertTransaction, seedCompany } from './fixtures'

// pg-real coverage for 20270101121158: a verifikat booked net on the bank
// account takes the bank rows that make up its net, together. A slice against
// everything the verifikat books on the account is accepted at COMMIT only
// when the rows that hold the verifikat sum to its net there.

type Db = Pick<PoolClient, 'query'>
type Ctx = Awaited<ReturnType<typeof seed>>

/** A day report booking 3 500 net on 1930, and the bank's three rows: 4 000 in, two refunds of 250 out. */
async function seed(options: { cashAccount?: boolean } = {}) {
  const owner = await seedCompany()
  const cashAccountId = await insertCashAccount({ companyId: owner.companyId, ledgerAccount: '1930' })
  const ctx = { ...owner, cashAccountId }
  const own = options.cashAccount === false ? null : cashAccountId
  const deposit = await bankRow(ctx, 4000, own)
  const refunds = [await bankRow(ctx, -250, own), await bankRow(ctx, -250, own)]
  const day = await entry(ctx, [['1930', 3500], ['3001', -3500]])
  return { ...ctx, deposit, refunds, day }
}

type Owner = Awaited<ReturnType<typeof seedCompany>> & { cashAccountId: string }

function bankRow(ctx: Owner, amount: number, cashAccountId: string | null = ctx.cashAccountId, currency?: string) {
  return insertTransaction({
    companyId: ctx.companyId,
    userId: ctx.userId,
    amount,
    date: '2026-06-02',
    cashAccountId,
    ...(currency ? { currency } : {}),
  })
}

/** A posted verifikat; positive amounts in debet. */
function entry(ctx: Owner, lines: Array<[string, number]>) {
  return insertPostedJournalEntry({
    ...ctx,
    entryDate: '2026-06-02',
    description: 'Dagrapport',
    lines: lines.map(([accountNumber, amount]) => ({
      accountNumber,
      debitAmount: Math.max(amount, 0),
      creditAmount: Math.max(-amount, 0),
    })),
  })
}

/** A draft verifikat: each line's debet and kredit as given, null for an empty side. */
async function draft(ctx: Owner, lines: Array<[string, number | null, number | null]>) {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries
       (id, company_id, user_id, fiscal_period_id, voucher_number, entry_date, description, source_type, status)
     VALUES ($1, $2, $3, $4, 0, '2026-06-02', 'Utkast', 'manual', 'draft')`,
    [id, ctx.companyId, ctx.userId, ctx.fiscalPeriodId],
  )
  for (const line of lines) {
    await getPool().query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
       VALUES ($1, $2, $3, $4)`,
      [id, ...line],
    )
  }
  return id
}

/** The links of one request: one INSERT, as PostgREST sends them. */
function link(ctx: Owner, journalEntryId: string, rows: Array<[string, number]>, db: Db = getPool(), role = 'bank_line') {
  const values = rows.map((_, i) => `($1, $2, $3, $4, $${5 + 2 * i}, $${6 + 2 * i})`).join(', ')
  return db.query(
    `INSERT INTO public.transaction_voucher_links
       (company_id, user_id, journal_entry_id, role, transaction_id, allocated_amount)
     VALUES ${values}`,
    [ctx.companyId, ctx.userId, journalEntryId, role, ...rows.flat()],
  )
}

function linkDay(ctx: Ctx, db?: Db) {
  return link(ctx, ctx.day, [[ctx.deposit, 4000], [ctx.refunds[0], -250], [ctx.refunds[1], -250]], db)
}

function unlink(transactionIds: string[]) {
  return getPool().query('DELETE FROM public.transaction_voucher_links WHERE transaction_id = ANY($1)', [transactionIds])
}

async function held(journalEntryId: string): Promise<number[]> {
  const { rows } = await getPool().query<{ allocated_amount: string }>(
    'SELECT allocated_amount FROM public.transaction_voucher_links WHERE journal_entry_id = $1 ORDER BY allocated_amount',
    [journalEntryId],
  )
  return rows.map((r) => Number(r.allocated_amount))
}

const REFUSED = { code: 'PT409', message: 'BANK_ANCHOR_SETTLEMENT_CHANGED' }
const BUSY = { code: 'PT409', message: 'CASH_ACCOUNT_OPERATION_BUSY' }

describe('bank rows both ways link to the verifikat that books their net', () => {
  it('links the deposit and the refunds together, and every row reads as booked', async () => {
    const ctx = await seed()
    await linkDay(ctx)
    expect(await held(ctx.day)).toEqual([-250, -250, 4000])
    const { rows } = await getPool().query<{ open: string }>(
      'SELECT count(*) AS open FROM public.open_bank_rows WHERE company_id = $1',
      [ctx.companyId],
    )
    expect(Number(rows[0].open)).toBe(0)
  })

  it('links a payout net the other way: refunds larger than the deposits on a credit line', async () => {
    const ctx = await seed()
    const day = await entry(ctx, [['1930', -300], ['3001', 300]])
    const rows: Array<[string, number]> = [[await bankRow(ctx, 200), 200], [await bankRow(ctx, -500), -500]]
    await link(ctx, day, rows)
    expect(await held(day)).toEqual([-500, 200])
  })

  it('refuses the whole group when it is one ore from the net', async () => {
    const ctx = await seed()
    const offByOne = await bankRow(ctx, -250.01)
    await expect(
      link(ctx, ctx.day, [[ctx.deposit, 4000], [ctx.refunds[0], -250], [offByOne, -250.01]]),
    ).rejects.toMatchObject(REFUSED)
    expect(await held(ctx.day)).toEqual([])
  })

  it('still refuses a refund alone, and the refunds without the deposit', async () => {
    const ctx = await seed()
    await expect(link(ctx, ctx.day, [[ctx.refunds[0], -250]])).rejects.toMatchObject(REFUSED)
    await expect(
      link(ctx, ctx.day, [[ctx.refunds[0], -250], [ctx.refunds[1], -250]]),
    ).rejects.toMatchObject(REFUSED)
  })

  it('still refuses a refund through the pointer', async () => {
    const ctx = await seed()
    await expect(
      getPool().query('UPDATE public.transactions SET journal_entry_id = $2 WHERE id = $1', [ctx.refunds[0], ctx.day]),
    ).rejects.toMatchObject(REFUSED)
  })

  it('counts a row that already holds the verifikat through its pointer', async () => {
    const ctx = await seed()
    const other = await bankRow(ctx, 3500)
    await getPool().query('UPDATE public.transactions SET journal_entry_id = $2 WHERE id = $1', [other, ctx.day])
    await expect(linkDay(ctx)).rejects.toMatchObject(REFUSED)
  })

  it('takes no group beside a row that holds the verifikat through its pointer, even when the sum is right', async () => {
    const ctx = await seed()
    await getPool().query('UPDATE public.transactions SET journal_entry_id = $2 WHERE id = $1', [ctx.deposit, ctx.day])
    await expect(link(ctx, ctx.day, [[ctx.refunds[0], -250], [ctx.refunds[1], -250]])).rejects.toMatchObject(REFUSED)
    expect(await held(ctx.day)).toEqual([])
  })

  it('reads an empty side of a ledger line as 0: a refund alone is still refused', async () => {
    const ctx = await seed()
    const id = await draft(ctx, [['1930', 3500, null], ['3001', null, 3500]])
    await expect(link(ctx, id, [[ctx.refunds[0], -250]])).rejects.toMatchObject(REFUSED)
  })

  it('refuses one more row on a verifikat a group already makes up', async () => {
    const ctx = await seed()
    await linkDay(ctx)
    await expect(link(ctx, ctx.day, [[await bankRow(ctx, 100), 100]])).rejects.toMatchObject(REFUSED)
    expect(await held(ctx.day)).toEqual([-250, -250, 4000])
  })

  it('judges a group on a draft again when the draft is posted, on the lines it has by then', async () => {
    const ctx = await seed()
    const draftOf = (amount: number) => draft(ctx, [['1930', amount, 0], ['3001', 0, amount]])
    const post = (id: string) => getPool().query("UPDATE public.journal_entries SET status = 'posted' WHERE id = $1", [id])
    const rows: Array<[string, number]> = [[ctx.deposit, 4000], [ctx.refunds[0], -250], [ctx.refunds[1], -250]]

    await expect(link(ctx, await draftOf(3400), rows)).rejects.toMatchObject(REFUSED)
    const id = await draftOf(3500)
    await link(ctx, id, rows)
    const edit = (amount: number) =>
      getPool().query(
        `UPDATE public.journal_entry_lines
            SET debit_amount = CASE WHEN debit_amount > 0 THEN $2::numeric ELSE 0 END,
                credit_amount = CASE WHEN credit_amount > 0 THEN $2::numeric ELSE 0 END
          WHERE journal_entry_id = $1`,
        [id, amount],
      )
    await edit(3400)
    await expect(post(id)).rejects.toMatchObject(REFUSED)
    await edit(3500)
    // A draft lets go of a row freely, and is not posted with the rest.
    await unlink([ctx.refunds[0]])
    await expect(post(id)).rejects.toMatchObject(REFUSED)
    await link(ctx, id, [[ctx.refunds[0], -250]])
    await post(id)
    expect(await held(id)).toEqual([-250, -250, 4000])
  })

  it('judges rows without a cash account one by one, as before', async () => {
    const ctx = await seed({ cashAccount: false })
    await expect(linkDay(ctx)).rejects.toMatchObject(REFUSED)
    // The deposit alone goes the verifikat's way.
    await link(ctx, ctx.day, [[ctx.deposit, 4000]])
  })

  it('sums the rows of one bank account only: the other leg of a transfer does not count', async () => {
    const ctx = await seed()
    const savings = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1940' })
    const transfer = await entry(ctx, [['1930', 3500], ['1940', -3500]])
    await link(ctx, transfer, [[await bankRow(ctx, -3500, savings), -3500]])
    await link(ctx, transfer, [[ctx.deposit, 4000], [ctx.refunds[0], -250], [ctx.refunds[1], -250]])
    expect(await held(transfer)).toEqual([-3500, -250, -250, 4000])
  })

  it('leaves rows that go the ways the verifikat books alone, whatever they sum to', async () => {
    const ctx = await seed()
    const gross = await entry(ctx, [['1930', 4000], ['1930', -500], ['3001', -3500]])
    await link(ctx, gross, [[ctx.refunds[0], -250]])
    await link(ctx, gross, [[ctx.deposit, 4000]])
    expect(await held(gross)).toEqual([-250, 4000])
  })

  it('measures a currency account in its own currency, and refuses a line that has no amount in it', async () => {
    const ctx = await seed()
    const eur = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1932', currency: 'EUR' })
    const eurRow = (amount: number) => bankRow(ctx, amount, eur, 'EUR')
    const eurEntry = async (amountInCurrency: number | null) => {
      const id = await insertPostedJournalEntry({
        ...ctx,
        entryDate: '2026-06-02',
        description: 'Dagrapport EUR',
        lines: [
          {
            accountNumber: '1932',
            debitAmount: 1000,
            creditAmount: 0,
            ...(amountInCurrency === null ? {} : { currency: 'EUR', amountInCurrency }),
          },
          { accountNumber: '3001', debitAmount: 0, creditAmount: 1000 },
        ],
      })
      return id
    }
    const day = await eurEntry(90)
    await link(ctx, day, [[await eurRow(100), 100], [await eurRow(-10), -10]])
    expect(await held(day)).toEqual([-10, 100])
    // 1 000 SEK in the ledger columns is never read as 1 000 EUR.
    const unlabelled = await eurEntry(null)
    await expect(
      link(ctx, unlabelled, [[await eurRow(1100), 1100], [await eurRow(-100), -100]]),
    ).rejects.toMatchObject(REFUSED)
  })
})

describe('a group is let go of together', () => {
  it('refuses removing one row of the group, but not the whole group', async () => {
    const ctx = await seed()
    await linkDay(ctx)
    await expect(unlink([ctx.refunds[0]])).rejects.toMatchObject(REFUSED)
    await expect(unlink([ctx.deposit])).rejects.toMatchObject(REFUSED)
    expect(await held(ctx.day)).toHaveLength(3)
    await unlink([ctx.deposit, ...ctx.refunds])
    expect(await held(ctx.day)).toEqual([])
  })

  it('refuses an amount changed on one of its links', async () => {
    const ctx = await seed()
    await linkDay(ctx)
    await expect(
      getPool().query('UPDATE public.transaction_voucher_links SET allocated_amount = -200 WHERE transaction_id = $1', [
        ctx.refunds[0],
      ]),
    ).rejects.toMatchObject(REFUSED)
  })

  it('moves to a correction with the same net, and to one that books both ways, but not to another net', async () => {
    const ctx = await seed()
    await linkDay(ctx)
    const move = (from: string, to: string) =>
      getPool().query('UPDATE public.transaction_voucher_links SET journal_entry_id = $2 WHERE journal_entry_id = $1', [from, to])

    const otherNet = await entry(ctx, [['1930', 3400], ['3001', -3400]])
    await expect(move(ctx.day, otherNet)).rejects.toMatchObject(REFUSED)
    const sameNet = await entry(ctx, [['1930', 3500], ['3002', -3500]])
    await move(ctx.day, sameNet)
    const gross = await entry(ctx, [['1930', 4000], ['1930', -500], ['3001', -3500]])
    await move(sameNet, gross)
    expect(await held(gross)).toEqual([-250, -250, 4000])
  })

  it('lets a storno release the rows, one statement at a time', async () => {
    const ctx = await seed()
    await linkDay(ctx)
    await getPool().query("UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1", [ctx.day])
    await unlink([ctx.refunds[0]])
    await unlink([ctx.deposit, ctx.refunds[1]])
    expect(await held(ctx.day)).toEqual([])
  })

  it('still removes one of several links whose cash account has moved to another ledger', async () => {
    const ctx = await seed()
    const deposits = [await bankRow(ctx, 1500), await bankRow(ctx, 2000)]
    await link(ctx, ctx.day, [[deposits[0], 1500], [deposits[1], 2000]])
    await getPool().query("UPDATE public.cash_accounts SET ledger_account = '1935' WHERE id = $1", [ctx.cashAccountId])
    await unlink([deposits[0]])
    expect(await held(ctx.day)).toEqual([2000])
  })
})

describe('links that all go against their verifikat', () => {
  it('are let go of one by one: two bank accounts changed ledgers after the links', async () => {
    const ctx = await seed()
    const savings = await insertCashAccount({ companyId: ctx.companyId, ledgerAccount: '1940' })
    const transfer = await entry(ctx, [['1930', 500], ['1940', -500]])
    const into = await bankRow(ctx, 500)
    const out = [await bankRow(ctx, -250, savings), await bankRow(ctx, -250, savings)]
    await link(ctx, transfer, [[into, 500], [out[0], -250], [out[1], -250]])
    const move = (cashAccountId: string, ledger: string) =>
      getPool().query('UPDATE public.cash_accounts SET ledger_account = $2 WHERE id = $1', [cashAccountId, ledger])
    await move(savings, '1935')
    await move(ctx.cashAccountId, '1940')
    await move(savings, '1930')

    for (const row of [out[0], into, out[1]]) await unlink([row])
    expect(await held(transfer)).toEqual([])
  })
})

describe('links and marks are one write', () => {
  type RowState = { reconciliation_method: string | null; is_business: boolean | null; journal_entry_id: string | null }
  const linkGroup = (ctx: Ctx, rows: string[], db: Db = getPool(), entryId = ctx.day) =>
    db.query(`SELECT public.link_bank_net_group($1, $2, $3, $4, 'user_confirmed', NULL)`, [ctx.companyId, ctx.userId, rows, entryId])
  const unlinkGroup = async (ctx: Ctx, rows: string[], db: Db = getPool()) =>
    (await db.query<{ n: number }>('SELECT public.unlink_bank_net_group($1, $2, $3) AS n', [ctx.companyId, rows, ctx.day])).rows[0].n
  const rowsOf = (ctx: Ctx) => [ctx.deposit, ...ctx.refunds]
  async function marks(ctx: Ctx) {
    const { rows } = await getPool().query<RowState>(
      `SELECT DISTINCT reconciliation_method, is_business, journal_entry_id FROM public.transactions WHERE id = ANY($1)`,
      [rowsOf(ctx)],
    )
    return rows
  }
  const LINKED = [{ reconciliation_method: 'manual', is_business: true, journal_entry_id: null }]
  const OPEN = [{ reconciliation_method: null, is_business: null, journal_entry_id: null }]

  it('links and marks the rows, and lets go of both', async () => {
    const ctx = await seed()
    await linkGroup(ctx, rowsOf(ctx))
    expect(await held(ctx.day)).toEqual([-250, -250, 4000])
    expect(await marks(ctx)).toEqual(LINKED)
    expect(await unlinkGroup(ctx, rowsOf(ctx))).toBe(3)
    expect(await held(ctx.day)).toEqual([])
    expect(await marks(ctx)).toEqual(OPEN)
    expect(await unlinkGroup(ctx, rowsOf(ctx))).toBe(0)
  })

  it('leaves neither when the sum is refused at COMMIT', async () => {
    const ctx = await seed()
    await expect(linkGroup(ctx, [ctx.deposit, ctx.refunds[0]])).rejects.toMatchObject(REFUSED)
    expect(await held(ctx.day)).toEqual([])
    expect(await marks(ctx)).toEqual(OPEN)
    await linkGroup(ctx, rowsOf(ctx))
    await expect(unlinkGroup(ctx, [ctx.deposit])).rejects.toMatchObject(REFUSED)
    expect(await marks(ctx)).toEqual(LINKED)
  })

  it('takes no row that is linked or ignored, and clears a pointer left on a reversed verifikat', async () => {
    const ctx = await seed()
    const taken = { code: '23505', message: 'BANK_ROW_ALREADY_LINKED' }
    const refund = ctx.refunds[0]
    await getPool().query('UPDATE public.transactions SET is_ignored = true WHERE id = $1', [refund])
    await expect(linkGroup(ctx, rowsOf(ctx))).rejects.toMatchObject(taken)
    const own = await entry(ctx, [['1930', -250], ['3001', 250]])
    await getPool().query('UPDATE public.transactions SET is_ignored = false, journal_entry_id = $2 WHERE id = $1', [refund, own])
    await expect(linkGroup(ctx, rowsOf(ctx))).rejects.toMatchObject(taken)
    await getPool().query("UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1", [own])
    await linkGroup(ctx, rowsOf(ctx))
    expect(await marks(ctx)).toEqual(LINKED)
  })

  it('of two requests for the same rows the second waits, and finds them taken', async () => {
    const ctx = await seed()
    const [a, b] = [await getClient(), await getClient()]
    try {
      await a.query('BEGIN')
      await linkGroup(ctx, rowsOf(ctx), a)
      const second = linkGroup(ctx, rowsOf(ctx), b)
      const settled = expect(second).rejects.toMatchObject({ code: '23505' })
      await a.query('COMMIT')
      await settled
    } finally {
      await a.query('ROLLBACK').catch(() => {})
      a.release()
      b.release()
    }
    expect(await held(ctx.day)).toEqual([-250, -250, 4000])
    expect(await marks(ctx)).toEqual(LINKED)
  })

  it('is refused for a person who is no member of the company, links and marks alike', async () => {
    const ctx = await seed()
    const other = await seedCompany()
    const client = await getClient()
    try {
      const asOther = async (run: () => Promise<unknown>) => {
        await client.query('BEGIN')
        await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
          JSON.stringify({ sub: other.userId, role: 'authenticated' }),
        ])
        await client.query('SET LOCAL ROLE authenticated')
        try {
          await expect(run()).rejects.toMatchObject({ code: '42501' })
        } finally {
          await client.query('ROLLBACK')
        }
      }
      await asOther(() => linkGroup(ctx, rowsOf(ctx), client))
      await linkGroup(ctx, rowsOf(ctx))
      await asOther(() => unlinkGroup(ctx, rowsOf(ctx), client))
    } finally {
      client.release()
    }
    expect(await marks(ctx)).toEqual(LINKED)
    const { rows } = await getPool().query(
      `SELECT has_function_privilege('anon', 'public.link_bank_net_group(uuid, uuid, uuid[], uuid, text, jsonb)', 'EXECUTE') AS link,
              has_function_privilege('anon', 'public.unlink_bank_net_group(uuid, uuid[], uuid)', 'EXECUTE') AS unlink`,
    )
    expect(rows).toEqual([{ link: false, unlink: false }])
  })
})

describe('a deleted correction gives the rows back to the original', () => {
  const giveBack = (to: string, from: string) =>
    getPool().query('UPDATE public.transaction_voucher_links SET journal_entry_id = $1 WHERE journal_entry_id = $2', [to, from])

  it('on a reversed original with the same net, never with another', async () => {
    const ctx = await seed()
    const correction = await entry(ctx, [['1930', 4000], ['1930', -500], ['3001', -3500]])
    await link(ctx, correction, [[ctx.deposit, 4000], [ctx.refunds[0], -250], [ctx.refunds[1], -250]])
    await getPool().query("UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1", [ctx.day])
    await giveBack(ctx.day, correction)
    expect(await held(ctx.day)).toEqual([-250, -250, 4000])

    const partly = await entry(ctx, [['1930', 4000], ['1930', -500], ['3001', -3500]])
    const [deposit, refund] = [await bankRow(ctx, 4000), await bankRow(ctx, -250)]
    await link(ctx, partly, [[deposit, 4000], [refund, -250]])
    const original = await entry(ctx, [['1930', 3500], ['3001', -3500]])
    await getPool().query("UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1", [original])
    await expect(giveBack(original, partly)).rejects.toMatchObject(REFUSED)
  })
})

describe('two requests at once', () => {
  it('lets one group in, never two on the same verifikat', async () => {
    const ctx = await seed()
    const second: Array<[string, number]> = [[await bankRow(ctx, 3600), 3600], [await bankRow(ctx, -100), -100]]
    const [a, b] = [await getClient(), await getClient()]
    try {
      await a.query('BEGIN')
      await b.query('BEGIN')
      await linkDay(ctx, a)
      await link(ctx, ctx.day, second, b)
      // Each has linked and neither sees the other: the check cannot be sure of the sum.
      await expect(a.query('COMMIT')).rejects.toMatchObject(BUSY)
      await b.query('COMMIT')
    } finally {
      await a.query('ROLLBACK').catch(() => {})
      await b.query('ROLLBACK').catch(() => {})
      a.release()
      b.release()
    }
    expect(await held(ctx.day)).toEqual([-100, 3600])
    await expect(linkDay(ctx)).rejects.toMatchObject(REFUSED)
  })
})
