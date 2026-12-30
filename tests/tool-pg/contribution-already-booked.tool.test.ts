/**
 * A villkorat aktieägartillskott that came with the books of another system,
 * over a real PostgREST and Postgres.
 *
 * The ingående balans holds the tillskott on 2093 and part of it was repaid by
 * a verifikat the register never saw. Entered as already booked, neither posts
 * anything; the next repayment is then booked from the register, and the check
 * against fritt eget kapital (ABL 17:3) counts the one made before it.
 *
 * Judge: the balance on 2093 in the ledger. What the register says is left of
 * the tillskott must be the same amount, with no more verifikat than the one
 * repayment booked here.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, expect, it, vi } from 'vitest'

// The register's parties are read with the service client, here the harness's own.
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => createToolPgClient(),
}))

import { createShareholderContribution, loadContributions, removeLedgerContribution } from '@/lib/bolaget/capital/contributions'
import { reverseCapitalEntry } from '@/lib/bolaget/capital/postings'
import { whenInitialized } from '@/lib/initialized'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { clientHeldAt, contextOf } from './lost-answer'

beforeAll(async () => {
  await whenInitialized()
}, 180_000)

it('is repaid from the register, less what was repaid before, and booked once', async () => {
  const company = await seedCompany()
  const { companyId, userId, fiscalPeriodId } = company
  const ctx = contextOf(company, createToolPgClient())
  const line = (accountNumber: string, debitAmount: number, creditAmount: number) => ({ accountNumber, debitAmount, creditAmount })
  // Fritt eget kapital in the ingående balans: 200 000 less a loss of 120 000.
  const opening = await insertPostedJournalEntry({
    userId, companyId, fiscalPeriodId, voucherSeries: 'I', voucherNumber: 1, entryDate: '2026-01-01', sourceType: 'opening_balance',
    lines: [line('1930', 130_000, 0), line('2091', 120_000, 0), line('2081', 0, 50_000), line('2093', 0, 200_000)],
  })
  await getPool().query(`UPDATE public.fiscal_periods SET opening_balance_entry_id = $2 WHERE id = $1`, [fiscalPeriodId, opening])
  await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, voucherSeries: 'I', voucherNumber: 2, entryDate: '2026-05-10', lines: [line('2093', 30_000, 0), line('1930', 0, 30_000)] })
  const anna = randomUUID()
  await getPool().query(`INSERT INTO public.parties (id, company_id, user_id, display_name, kind, origin) VALUES ($1, $2, $3, 'Anna Ek', 'person', 'bolaget')`, [anna, companyId, userId])

  const ledger = async () => {
    const { rows } = await getPool().query<{ vouchers: number; on_2093: string }>(
      `SELECT count(DISTINCT e.id)::int AS vouchers, sum(l.credit_amount - l.debit_amount) FILTER (WHERE l.account_number = '2093') AS on_2093
         FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE e.company_id = $1 AND e.status = 'posted'`,
      [companyId],
    )
    return { vouchers: rows[0]!.vouchers, on2093: Number(rows[0]!.on_2093) }
  }
  const inRegister = async () => (await loadContributions(ctx)).reduce((sum, c) => sum + (c.kind === 'repayment' ? -c.amount : c.amount), 0)
  const enter = async (input: Parameters<typeof createShareholderContribution>[1]) => {
    const outcome = await createShareholderContribution(ctx, { ...input, already_booked: true }, { dryRun: false })
    if (!outcome.ok || outcome.dryRun) throw new Error(outcome.ok ? 'dry run' : outcome.code)
    expect(outcome.data.journal_entry_id).toBeNull()
    return { id: outcome.data.shareholder_contribution_id, warnings: (outcome.warnings ?? []).map((w) => w.code) }
  }

  const tillskott = { holder: { party_id: anna }, promised_on: '2024-03-01', amount: 200_000, conditional: true }
  // The repayment is not entered yet, which the balance on 2093 shows.
  const { id: contributionId, warnings } = await enter(tillskott)
  expect(warnings).toEqual(['CONTRIBUTION_ABOVE_LEDGER'])
  expect(await createShareholderContribution(ctx, tillskott, { dryRun: false })).toMatchObject({ ok: false, code: 'CONTRIBUTION_ALREADY_BOOKED' })

  const repayment = { kind: 'repayment' as const, repays_contribution_id: contributionId, decided_by: 'arsstamma' as const }
  // Entered with a wrong amount, taken out again, and entered right.
  const wrong = await enter({ ...repayment, decided_on: '2026-05-02', promised_on: '2026-05-10', amount: 3_000 })
  expect(await removeLedgerContribution(ctx, contributionId)).toEqual({ ok: false, code: 'CONTRIBUTION_HAS_REPAYMENTS' })
  expect(await removeLedgerContribution(ctx, wrong.id)).toMatchObject({ ok: true })
  expect((await enter({ ...repayment, decided_on: '2026-05-02', promised_on: '2026-05-10', amount: 30_000 })).warnings).toEqual([])
  expect(await ledger()).toEqual({ vouchers: 2, on2093: 170_000 })
  expect(await inRegister()).toBe(170_000)

  // 80 000 fritt eget kapital, of which 30 000 is gone.
  const next = { ...repayment, decided_by: 'extra_stamma' as const, decided_on: '2026-06-15', promised_on: '2026-06-20' }
  expect(await createShareholderContribution(ctx, { ...next, amount: 50_001 }, { dryRun: true })).toMatchObject({
    ok: false, code: 'CONTRIBUTION_REPAYMENT_EXCEEDS_FREE_EQUITY', details: { available: 50_000, free_equity: 80_000, later_transfers: 30_000 },
  })
  expect(await createShareholderContribution(ctx, { ...next, amount: 50_000 }, { dryRun: false })).toMatchObject({ ok: true, data: { journal_entry_id: expect.any(String) } })
  expect(await ledger()).toEqual({ vouchers: 3, on2093: 120_000 })
  expect(await inRegister()).toBe(120_000)
})

/** A company with one owner, and a tillskott of hers to enter. */
async function withAnna() {
  const company = await seedCompany()
  const anna = randomUUID()
  await getPool().query(`INSERT INTO public.parties (id, company_id, user_id, display_name, kind, origin) VALUES ($1, $2, $3, 'Anna Ek', 'person', 'bolaget')`, [anna, company.companyId, company.userId])
  return { company, whole: contextOf(company, createToolPgClient()), tillskott: { holder: { party_id: anna }, promised_on: '2026-03-01', amount: 200_000, conditional: true } }
}
const recording = (method: string, url: string) => method === 'POST' && url.includes('/shareholder_contributions')

it('entered twice at once stands once', async () => {
  const { company, whole, tillskott } = await withAnna()
  const slow = clientHeldAt(recording, 1)
  const first = createShareholderContribution(contextOf(company, slow.client), { ...tillskott, already_booked: true }, { dryRun: false })
  await slow.reached
  expect(await createShareholderContribution(whole, { ...tillskott, already_booked: true }, { dryRun: false })).toMatchObject({ ok: true })
  slow.release()
  expect(await first).toEqual({ ok: false, code: 'CAPITAL_STEP_IN_PROGRESS' })
  expect(await loadContributions(whole)).toHaveLength(1)
})

it.each([true, false])('taken out while it is being repaid leaves no repayment behind (already_booked %s)', async (already_booked) => {
  const { company, whole, tillskott } = await withAnna()
  await insertPostedJournalEntry({
    userId: company.userId, companyId: company.companyId, fiscalPeriodId: company.fiscalPeriodId, voucherSeries: 'I', voucherNumber: 1, entryDate: '2026-01-01', sourceType: 'opening_balance',
    lines: [{ accountNumber: '1930', debitAmount: 200_000, creditAmount: 0 }, { accountNumber: '2093', debitAmount: 0, creditAmount: 200_000 }],
  }).then((id) => getPool().query(`UPDATE public.fiscal_periods SET opening_balance_entry_id = $2 WHERE id = $1`, [company.fiscalPeriodId, id]))
  const entered = await createShareholderContribution(whole, { ...tillskott, already_booked: true }, { dryRun: false })
  if (!entered.ok || entered.dryRun) throw new Error('not entered')
  const id = entered.data.shareholder_contribution_id
  const slow = clientHeldAt(recording, 1)
  const repaying = createShareholderContribution(
    contextOf(company, slow.client),
    { kind: 'repayment', repays_contribution_id: id, decided_by: 'arsstamma', decided_on: '2026-05-02', promised_on: '2026-05-10', amount: 1_000, already_booked },
    { dryRun: false },
  )
  await slow.reached
  expect(await removeLedgerContribution(whole, id)).toMatchObject({ ok: true })
  slow.release()
  expect(await repaying).toEqual({ ok: false, code: 'CONTRIBUTION_NOT_FOUND' })
  expect(await loadContributions(whole)).toEqual([])
  const { rows } = await getPool().query(`SELECT 1 FROM public.journal_entries WHERE company_id = $1 AND voucher_series <> 'I'`, [company.companyId])
  expect(rows).toEqual([])
})

it('booked on top of the one in the ledger and then reversed is in the register, and is not entered beside itself', async () => {
  const { company, whole, tillskott } = await withAnna()
  const booked = await createShareholderContribution(whole, tillskott, { dryRun: false })
  if (!booked.ok || booked.dryRun) throw new Error('not booked')
  await reverseCapitalEntry({ supabase: whole.supabase, companyId: company.companyId, userId: company.userId, entryId: booked.data.journal_entry_id! })
  expect(await createShareholderContribution(whole, { ...tillskott, already_booked: true }, { dryRun: false })).toMatchObject({ ok: false, code: 'CONTRIBUTION_ALREADY_BOOKED' })
  expect(await loadContributions(whole)).toHaveLength(1)
})
