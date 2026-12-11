/**
 * A transfer between two of the company's own accounts, from the suggestion
 * to the verifikat, over a real PostgREST and Postgres: the company moved
 * money from 1930 to 1935 under the same text before, so
 * gnubok_suggest_categories names 1935 for the next row
 * (lib/transactions/booking-precedent.ts precedentTransferProposal), its
 * arguments stage in gnubok_categorize_transaction, and the approval
 * (commitPendingOperation, the one every approval path calls) posts 1935
 * against 1930. The booking teaches a counterparty rule, whose two legs are
 * both a bank's: the row after that still names 1935, never its own account.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import type { PendingOperation } from '@/types'
import { insertCashAccount, insertPostedBankJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const suggest = tools.find((t) => t.name === 'gnubok_suggest_categories')!
const categorize = tools.find((t) => t.name === 'gnubok_categorize_transaction')!
const actor = { type: 'api_key' as const, id: randomUUID(), client: 'claude' }

const TEXT = 'Buffert Nordhamn'

type Seeded = Awaited<ReturnType<typeof seedCompany>> & { cashAccountId: string }

interface Proposal {
  id: string
  source: string
  account: string
  vat_treatment: string
  books_without_review: boolean
  hint?: string
  categorize_args: { category: string; account_override: string; vat_treatment: string; proposal_id: string } | null
}

async function company(): Promise<Seeded> {
  const s = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, accounting_method, entity_type) VALUES ($1, $2, 'accrual', 'aktiebolag')`,
    [s.userId, s.companyId],
  )
  await getPool().query(
    `INSERT INTO public.chart_of_accounts (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     SELECT $1, $2, n, 'Konto ' || n, c, t, b FROM (VALUES
       ('1930', 1, 'asset', 'debit'), ('1935', 1, 'asset', 'debit'), ('6991', 6, 'expense', 'debit')) AS a(n, c, t, b)`,
    [s.userId, s.companyId],
  )
  return { ...s, cashAccountId: await insertCashAccount({ companyId: s.companyId, ledgerAccount: '1930', isPrimary: true }) }
}

async function bankRow(s: Seeded, amount: number, date: string): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.transactions (id, company_id, user_id, currency, amount, date, description, original_description, cash_account_id, category)
     VALUES ($1, $2, $3, 'SEK', $4, $5, $6, $6, $7, 'uncategorized')`,
    [id, s.companyId, s.userId, amount, date, TEXT, s.cashAccountId],
  )
  return id
}

/** The row as the company booked it before: 1935 against 1930, moving the way the money did. */
async function bookedTransfer(s: Seeded, amount: number, date: string, voucherNumber: number): Promise<void> {
  const id = await bankRow(s, amount, date)
  const kr = Math.abs(amount)
  const [debit, credit] = amount < 0 ? ['1935', '1930'] : ['1930', '1935']
  const entryId = await insertPostedBankJournalEntry({
    userId: s.userId,
    companyId: s.companyId,
    fiscalPeriodId: s.fiscalPeriodId,
    entryDate: date,
    voucherNumber,
    transactionId: id,
    lines: [
      { accountNumber: debit, debitAmount: kr, creditAmount: 0 },
      { accountNumber: credit, debitAmount: 0, creditAmount: kr },
    ],
  })
  await getPool().query('UPDATE public.transactions SET journal_entry_id = $2 WHERE id = $1', [id, entryId])
}

async function proposalsFor(s: Seeded, transactionId: string): Promise<Proposal[]> {
  const out = (await suggest.execute({ transaction_ids: [transactionId] }, s.companyId, s.userId, supabase as never, actor)) as {
    proposals: Record<string, Proposal[]>
  }
  return out.proposals[transactionId] ?? []
}

/** Stages the row with the proposal's own arguments, approves it and answers the posted lines. */
async function book(s: Seeded, transactionId: string, proposal: Proposal): Promise<[string, number, number][]> {
  const staged = (await categorize.execute(
    { transaction_id: transactionId, ...proposal.categorize_args },
    s.companyId,
    s.userId,
    supabase as never,
    actor,
  )) as Record<string, unknown>
  const operationId = staged.operation_id as string
  expect(operationId, JSON.stringify(staged)).toBeTruthy()

  const { data: op, error } = await supabase.from('pending_operations').select('*').eq('id', operationId).single()
  if (error) throw error
  const result = await commitPendingOperation(supabase as never, s.userId, s.companyId, op as PendingOperation, { commitMethod: 'user_accept' })
  expect(result.status, JSON.stringify(result)).toBe('committed')

  const { rows } = await getPool().query<{ account_number: string; debit_amount: string; credit_amount: string }>(
    `SELECT l.account_number, l.debit_amount, l.credit_amount
       FROM public.transactions t
       JOIN public.journal_entries je ON je.id = t.journal_entry_id AND je.status = 'posted'
       JOIN public.journal_entry_lines l ON l.journal_entry_id = je.id
      WHERE t.id = $1 ORDER BY l.account_number`,
    [transactionId],
  )
  return rows.map((r) => [r.account_number, Number(r.debit_amount), Number(r.credit_amount)])
}

describe('a transfer between two own accounts, from the suggestion to the verifikat', () => {
  let s: Seeded

  beforeAll(async () => {
    // An earlier booking counts for a year: the clock stands where the rows do.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-11T12:00:00Z') })
    s = await company()
    await bookedTransfer(s, -500, '2026-10-12', 901)
    await bookedTransfer(s, 120, '2026-10-20', 902)
    await bookedTransfer(s, -900, '2026-11-12', 903)
  })

  afterAll(() => {
    vi.useRealTimers()
  })

  it('names the account the last one went to, and its arguments book the row there', async () => {
    const row = await bankRow(s, -742, '2026-12-01')
    const [first] = await proposalsFor(s, row)
    expect(first).toMatchObject({
      id: 'precedent:1935',
      source: 'precedent',
      account: '1935',
      vat_treatment: 'exempt',
      books_without_review: false,
      categorize_args: { account_override: '1935', vat_treatment: 'exempt' },
    })
    expect(first!.hint).toContain('bokförs en gång')

    expect(await book(s, row, first!)).toEqual([
      ['1930', 0, 742],
      ['1935', 742, 0],
    ])
  }, 120_000)

  it('a rule learned from that booking names the other account too, out and back', async () => {
    const learned = await getPool().query(
      `SELECT debit_account, credit_account FROM public.categorization_templates WHERE company_id = $1 AND is_active`,
      [s.companyId],
    )
    expect(learned.rows).toEqual([{ debit_account: '1935', credit_account: '1930' }])

    for (const [amount, lines] of [
      [-300, [['1930', 0, 300], ['1935', 300, 0]]],
      [200, [['1930', 200, 0], ['1935', 0, 200]]],
    ] as const) {
      const row = await bankRow(s, amount, '2026-12-08')
      const [first] = await proposalsFor(s, row)
      expect(first).toMatchObject({ source: 'counterparty', account: '1935', categorize_args: { account_override: '1935' } })
      expect(await book(s, row, first!)).toEqual(lines)
    }
  }, 120_000)
})
