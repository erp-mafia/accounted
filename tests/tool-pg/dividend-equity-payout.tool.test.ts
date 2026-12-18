/**
 * A dividend paid straight from eget kapital, on a real PostgREST over a real
 * ledger.
 *
 * The "who received" step (Utdelning som redan är bokförd) and the KU31 check
 * found only payouts through 2898, so a dividend booked D 2091 / K 1930 was
 * invisible to both, and KU31 left it out without a word. A posted verifikat
 * that debits 2091 or 2098 with every credit on an asset and no 2898 line is
 * now offered as a payout, and KU31 warns about it until who received it is
 * recorded. Nothing else that debits eget kapital may be offered: the result
 * moved within eget kapital, a decision to 2898, a correction against a
 * liability, an opening balance, a storno, a system posting such as the K3
 * transition.
 *
 * Judge: the reads PostgREST actually runs (the `in` and `not in` filters on
 * the entries and the lines), over rows written the way the ledger stores
 * them.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { payoutsAwaitingRecipients, recordLedgerDividend } from '@/lib/bolaget/capital/dividends'
import type { OperationContext } from '@/lib/operations/types'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

type Seed = Awaited<ReturnType<typeof seedCompany>>
type Line = [account: string, debit: number, credit: number]

let client: ReturnType<typeof createToolPgClient>
let seed: Seed
let voucherNumber = 0
const ids: Record<string, string> = {}

/** A verifikat as it stands in the ledger, written directly as the other tool-pg ledger tests do. */
async function book(lines: Line[], options: { entryDate: string; sourceType?: string; status?: 'posted' | 'reversed'; reversesId?: string; fiscalPeriodId?: string }): Promise<string> {
  const id = randomUUID()
  const connection = await getPool().connect()
  try {
    await connection.query('BEGIN')
    await connection.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
          description, source_type, status, reverses_id)
       VALUES ($1, $2, $3, $4, $5, 'B', $6, 'Utdelning', $7, $8, $9)`,
      [id, seed.userId, seed.companyId, options.fiscalPeriodId ?? seed.fiscalPeriodId, (voucherNumber += 1), options.entryDate, options.sourceType ?? 'manual', options.status ?? 'posted', options.reversesId ?? null],
    )
    for (const [account, debit, credit] of lines) {
      await connection.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
         VALUES ($1, $2, $3, $4)`,
        [id, account, debit, credit],
      )
    }
    await connection.query('COMMIT')
    return id
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    connection.release()
  }
}

function ctx(): OperationContext {
  return { supabase: client as never, companyId: seed.companyId, userId: seed.userId, log: { warn() {}, error() {}, info() {}, debug() {} } as never }
}

beforeAll(async () => {
  client = createToolPgClient()
  seed = await seedCompany()
  // Paid out in two verifikat straight from 2091: from the bank, and a payout first booked as a placement, moved by a rättelse.
  ids.bank = await book([['2091', 600_000, 0], ['1930', 0, 600_000]], { entryDate: '2026-05-20' })
  await book([['1880', 150_000, 0], ['1930', 0, 150_000]], { entryDate: '2026-05-21' })
  ids.rattelse = await book([['2091', 150_000, 0], ['1880', 0, 150_000]], { entryDate: '2026-05-21', sourceType: 'correction' })
  // A payout through 2898, as before.
  ids.liability = await book([['2898', 50_000, 0], ['1930', 0, 50_000]], { entryDate: '2026-06-01' })
  // Debits eget kapital, but no money to a holder.
  ids.disposition = await book([['2098', 300_000, 0], ['2091', 0, 300_000]], { entryDate: '2026-05-01' })
  ids.decision = await book([['2098', 50_000, 0], ['2898', 0, 50_000]], { entryDate: '2026-05-02' })
  ids.correction = await book([['2091', 5_000, 0], ['2440', 0, 5_000]], { entryDate: '2026-05-03' })
  ids.opening = await book([['2091', 40_000, 0], ['1229', 0, 40_000]], { entryDate: '2026-01-01', sourceType: 'opening_balance' })
  // A transition to K3 written down against eget kapital: a system posting, not a payout.
  ids.system = await book([['2091', 20_000, 0], ['1229', 0, 20_000]], { entryDate: '2026-01-01', sourceType: 'system' })
  // A payout undone by storno: neither the original nor its storno is one.
  ids.undone = await book([['2091', 9_000, 0], ['1930', 0, 9_000]], { entryDate: '2026-07-01', status: 'reversed' })
  await book([['1930', 9_000, 0], ['2091', 0, 9_000]], { entryDate: '2026-07-02', sourceType: 'storno', reversesId: ids.undone })
  // Last year's payout belongs to last year.
  const prior = await insertFiscalPeriod({ userId: seed.userId, companyId: seed.companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31' })
  await book([['2091', 70_000, 0], ['1930', 0, 70_000]], { entryDate: '2025-04-01', fiscalPeriodId: prior })
})

describe('a dividend paid straight from eget kapital', () => {
  it('is offered once per verifikat with the account it came from, beside the 2898 payout, and nothing else that debits eget kapital is', async () => {
    const payouts = await payoutsAwaitingRecipients(client as never, seed.companyId, 2026, [])
    expect(payouts.map((p) => [p.journal_entry_id, p.entry_date, p.amount, p.account])).toEqual([
      [ids.bank, '2026-05-20', 600_000, '2091'],
      [ids.rattelse, '2026-05-21', 150_000, '2091'],
      [ids.liability, '2026-06-01', 50_000, '2898'],
    ])
  })

  it('takes recipients against its 2091 debit, and refuses a verifikat that credits a liability or only moves eget kapital', async () => {
    const input = { decided_on: '2026-05-20', decided_by: 'arsstamma' as const, paid_on: '2026-05-20', recipients: [{ name: 'Anna Ek', amount: 150_000 }] }
    expect(await recordLedgerDividend(ctx(), { ...input, payout_entry_id: ids.rattelse! }, { dryRun: true })).toMatchObject({ ok: true, dryRun: true, preview: { total_amount: 150_000 } })
    expect(await recordLedgerDividend(ctx(), { ...input, payout_entry_id: ids.bank! }, { dryRun: true })).toMatchObject({ ok: false, code: 'DIVIDEND_RECIPIENTS_MISMATCH' })
    for (const other of [ids.correction, ids.disposition, ids.opening, ids.system, ids.undone]) {
      expect(await recordLedgerDividend(ctx(), { ...input, payout_entry_id: other! }, { dryRun: true })).toEqual({ ok: false, code: 'DIVIDEND_PAYOUT_ENTRY_INVALID' })
    }
  })

  it('is no longer offered once a dividend in the register names it', async () => {
    await getPool().query(
      `INSERT INTO public.dividends
         (company_id, decided_on, decided_by, origin, total_amount, record_date, record_date_basis, payment_date, payout_entry_id, created_by)
       VALUES ($1, '2026-05-20', 'arsstamma', 'ledger', 150000, '2026-05-20', 'decision_date', '2026-05-21', $2, $3)`,
      [seed.companyId, ids.rattelse, seed.userId],
    )
    const payouts = await payoutsAwaitingRecipients(client as never, seed.companyId, 2026, [])
    expect(payouts.map((p) => p.journal_entry_id)).toEqual([ids.bank, ids.liability])
  })
})
