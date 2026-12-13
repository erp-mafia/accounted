/**
 * The storno track's rättelse of the verifikat a booked transition to K3 was
 * posted with, over a real PostgREST and Postgres (correctEntry and
 * recordateEntry, lib/core/bookkeeping/storno-service.ts; the rule in
 * lib/core/bookkeeping/own-correction-flow.ts).
 *
 * commit_k3_transition books the transition (BFNAR 2012:1 kap. 35) on one
 * verifikat dated the transition date, and k3_transitions.journal_entry_id
 * names it; the transition reads as booked while that verifikat is posted
 * (k3_transition_is_committed). Rätta rader and Rätta datum are a storno and
 * an ordinary corrected or redated verifikat: the storno marks the verifikat
 * reversed, which opens the transition again, and booking it again under
 * Bokslut would post its adjustment a second time beside the corrected one.
 * This proves:
 *
 *   1. in the transition's open year both are refused with
 *      K3_TRANSITION_CORRECTION_OWN_FLOW, and nothing is written: no
 *      verifikat, no draft, no voucher number, the transition still booked
 *      on its verifikat;
 *   2. Återför (reverseEntry) still reverses it and opens the transition
 *      again, the way to change it;
 *   3. past the company lock date Rätta rader is moved to the first open
 *      period and goes through, as for any verifikat: nothing is written to
 *      the verifikat, so the transition stays booked on it and is never
 *      booked twice.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { K3TransitionCorrectionOwnFlowError } from '@/lib/bookkeeping/errors'
import { correctEntry, recordateEntry } from '@/lib/core/bookkeeping/storno-service'
import { whenInitialized } from '@/lib/initialized'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

type Seeded = Awaited<ReturnType<typeof seedCompany>>

beforeAll(async () => {
  // The engine announces every commit: load the handlers once, up front, so
  // the first posting is not timed with the module load.
  await whenInitialized()
}, 180_000)

const TRANSITION_TEXT = 'Övergång till K3 (BFNAR 2012:1 kap. 35)'

/** 2025 under K2 and 2026 the first K3 year, its transition started, the accounts it books in the chart. */
async function k3Company(): Promise<Seeded> {
  const seed = await seedCompany()
  const pool = getPool()
  await insertFiscalPeriod({
    userId: seed.userId,
    companyId: seed.companyId,
    name: '2025',
    periodStart: '2025-01-01',
    periodEnd: '2025-12-31',
  })
  await pool.query(`UPDATE public.companies SET accounting_framework = 'k3' WHERE id = $1`, [seed.companyId])
  await pool.query(`UPDATE public.fiscal_period_frameworks SET framework = 'k3' WHERE fiscal_period_id = $1`, [
    seed.fiscalPeriodId,
  ])
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, accounting_method)
     VALUES ($1, $2, 'Övergång AB', 'accrual')`,
    [seed.userId, seed.companyId],
  )
  await pool.query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     VALUES ($1, $2, '2091', 'Balanserad vinst eller förlust', 2, 'equity', 'credit'),
            ($1, $2, '2240', 'Avsättningar för uppskjutna skatter', 2, 'liability', 'credit')
     ON CONFLICT DO NOTHING`,
    [seed.userId, seed.companyId],
  )
  await pool.query(`INSERT INTO public.k3_transitions (company_id, fiscal_period_id) VALUES ($1, $2)`, [
    seed.companyId,
    seed.fiscalPeriodId,
  ])
  return seed
}

/** Books the transition through commit_k3_transition: 20 600 kr opening deferred tax against 2091, on 2026-01-01. */
async function bookTransition(seed: Seeded): Promise<string> {
  const pool = getPool()
  const entryId = randomUUID()
  await pool.query(
    `INSERT INTO public.journal_entries (
       id, user_id, company_id, fiscal_period_id, voucher_number,
       voucher_series, entry_date, description, source_type, status
     ) VALUES ($1, $2, $3, $4, 0, 'A', '2026-01-01', $5, 'system', 'draft')`,
    [entryId, seed.userId, seed.companyId, seed.fiscalPeriodId, TRANSITION_TEXT],
  )
  for (const [account, debit, credit] of [
    ['2091', 20_600, 0],
    ['2240', 0, 20_600],
  ] as const) {
    await pool.query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
       VALUES ($1, $2, $3, $4)`,
      [entryId, account, debit, credit],
    )
  }
  const item = {
    kind: 'building',
    label: 'Kontorshus',
    carrying_amount: 880_000,
    tax_value: 780_000,
    temporary_difference: 100_000,
    tax_rate: 0.206,
    deferred_tax: 20_600,
  }
  await pool.query(
    `SELECT * FROM public.commit_k3_transition($1::uuid, $2::uuid, '2091', $3::numeric, $3::numeric, $4::jsonb)`,
    [seed.companyId, entryId, 20_600, JSON.stringify([item])],
  )
  return entryId
}

/** The opening deferred tax booked again at 20 000 kr: a rättelse of the transition's amounts. */
const CORRECTED = [
  { account_number: '2091', debit_amount: 20_000, credit_amount: 0 },
  { account_number: '2240', debit_amount: 0, credit_amount: 20_000 },
]

interface EntryRow {
  id: string
  entry_date: string
  status: string
  source_type: string
  reverses_id: string | null
  correction_of_id: string | null
  voucher_number: number
}

/** Every verifikat of the company with the given statuses, in voucher order. */
async function ledger(companyId: string, statuses: string[] = ['posted', 'reversed']): Promise<EntryRow[]> {
  const { rows } = await getPool().query<EntryRow>(
    `SELECT id, entry_date::text AS entry_date, status, source_type, reverses_id, correction_of_id, voucher_number
       FROM public.journal_entries
      WHERE company_id = $1 AND status = ANY($2)
      ORDER BY voucher_series, voucher_number`,
    [companyId, statuses],
  )
  return rows
}

/** The voucher numbers drawn in series A of 2026: a refusal draws none. */
async function lastVoucherNumber(seed: Seeded): Promise<number> {
  const { rows } = await getPool().query<{ last_number: number }>(
    `SELECT last_number FROM public.voucher_sequences
      WHERE company_id = $1 AND fiscal_period_id = $2 AND voucher_series = 'A'`,
    [seed.companyId, seed.fiscalPeriodId],
  )
  return rows[0]?.last_number ?? 0
}

/** The transition: the verifikat it names and whether it reads as booked. */
async function transitionOf(companyId: string) {
  const { rows } = await getPool().query<{ journal_entry_id: string | null; committed: boolean }>(
    `SELECT t.journal_entry_id, public.k3_transition_is_committed(t.journal_entry_id, t.committed_at) AS committed
       FROM public.k3_transitions t WHERE t.company_id = $1`,
    [companyId],
  )
  return rows[0] ?? null
}

describe("the storno track's rättelse of the K3 transition's verifikat, over a real PostgREST", () => {
  it('refuses Rätta rader and Rätta datum in its open year and writes nothing; Återför still opens the transition', async () => {
    const seed = await k3Company()
    const entryId = await bookTransition(seed)
    const client = createToolPgClient()
    expect(await transitionOf(seed.companyId)).toEqual({ journal_entry_id: entryId, committed: true })
    const before = await ledger(seed.companyId)
    const numbers = await lastVoucherNumber(seed)

    // Rätta rader, as the app, v1 and MCP doors call it and as a system step would.
    for (const options of [{ inFirstOpenPeriodWhenLocked: true }, undefined]) {
      const refusal = await correctEntry(client, seed.companyId, seed.userId, entryId, CORRECTED, options).catch((e: unknown) => e)
      expect(refusal).toBeInstanceOf(K3TransitionCorrectionOwnFlowError)
      expect(refusal).toMatchObject({ code: 'K3_TRANSITION_CORRECTION_OWN_FLOW', journalEntryId: entryId })
    }
    // Rätta datum: the same lines on another day of the year.
    const redate = await recordateEntry(client, seed.companyId, seed.userId, entryId, '2026-06-30').catch((e: unknown) => e)
    expect(redate).toBeInstanceOf(K3TransitionCorrectionOwnFlowError)

    // Nothing written: no verifikat, no draft, no number drawn, the
    // transition still booked on its verifikat.
    expect(await ledger(seed.companyId)).toEqual(before)
    expect(await ledger(seed.companyId, ['draft', 'cancelled'])).toEqual([])
    expect(await lastVoucherNumber(seed)).toBe(numbers)
    expect(await transitionOf(seed.companyId)).toEqual({ journal_entry_id: entryId, committed: true })

    // Återför: the storno on its own date reverses it and opens the
    // transition again, to be changed and booked again under Bokslut.
    const storno = await reverseEntry(client, seed.companyId, seed.userId, entryId)
    expect(storno).toMatchObject({ reverses_id: entryId, entry_date: '2026-01-01', status: 'posted' })
    const [original] = (await ledger(seed.companyId)).filter((e) => e.id === entryId)
    expect(original.status).toBe('reversed')
    expect(await transitionOf(seed.companyId)).toEqual({ journal_entry_id: entryId, committed: false })
  })

  it('moved past the company lock date, Rätta rader goes through and the transition stays booked on its verifikat', async () => {
    const seed = await k3Company()
    const entryId = await bookTransition(seed)
    const client = createToolPgClient()
    // The books locked through January: the transition date takes no write.
    await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2026-01-31' WHERE company_id = $1`, [
      seed.companyId,
    ])

    const { reversal, corrected } = await correctEntry(client, seed.companyId, seed.userId, entryId, CORRECTED, {
      inFirstOpenPeriodWhenLocked: true,
    })

    // The storno and the corrected verifikat in the first open period, after the lock.
    expect(reversal).toMatchObject({ reverses_id: entryId, source_type: 'storno', status: 'posted' })
    expect(corrected).toMatchObject({ correction_of_id: entryId, source_type: 'correction', status: 'posted' })
    for (const moved of [reversal, corrected]) {
      expect(moved.entry_date > '2026-01-31').toBe(true)
      expect(moved.entry_date <= '2026-12-31').toBe(true)
    }
    // Nothing written to the verifikat: it stays posted, and the transition
    // stays booked on it, so it is never booked a second time.
    const [original] = (await ledger(seed.companyId)).filter((e) => e.id === entryId)
    expect(original.status).toBe('posted')
    expect(await transitionOf(seed.companyId)).toEqual({ journal_entry_id: entryId, committed: true })
  })
})
