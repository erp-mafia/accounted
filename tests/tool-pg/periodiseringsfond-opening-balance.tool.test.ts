/**
 * The periodiseringsfonder the bokslut reads, on a real database, against the
 * declaration that reads the same ledger.
 *
 * A year's ingående balans can be a posted IB verifikat on its first day that
 * the fiscal year does not link (opening_balance_entry_id empty): an IB booked
 * before that door linked it, or a link that failed after posting. The trial
 * balance reads it as the year's IB (findUnlinkedOpeningBalance), so INK2S
 * 4.6a takes the schablonintäkt on the fonder in it (IL 30 kap. 6 a §: the
 * fonder at beskattningsårets ingång) and INK2R 2.29 files each fond once. The
 * bokslut summed the fond accounts' lines itself and split them at the year's
 * first day: the verifikat counted as a movement of the year, so a fond in it
 * opened at 0 and the bolagsskatt left the schablonintäkt out, and on an
 * account with earlier history the fond counted twice. The same sum counted a
 * fond once more for every earlier year's IB verifikat that restated it, where
 * the trial balance counts it once.
 *
 * Judge: INK2 on the same ledger, which reads the trial balance.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { buildDispositionsProposal } from '@/lib/bokslut/dispositions-proposal-builder'
import { generateINK2Declaration } from '@/lib/reports/ink2/ink2-engine'
import { generateInk3Underlag } from '@/lib/reports/ink3/ink3-engine'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

type Seed = Awaited<ReturnType<typeof seedCompany>>
type Line = [account: string, debit: number, credit: number]

let client: ReturnType<typeof createToolPgClient>
let voucherNumber = 0

/**
 * A verifikat as it stands in the ledger, written directly as the other
 * tool-pg ledger tests do: the states under test (an IB verifikat the year
 * does not link) are ones the engine's doors no longer write.
 */
async function book(
  seed: Seed,
  lines: Line[],
  options: {
    sourceType: string
    entryDate: string
    fiscalPeriodId?: string
    status?: 'posted' | 'reversed'
    reversesId?: string
  },
): Promise<string> {
  const id = randomUUID()
  const connection = await getPool().connect()
  try {
    await connection.query('BEGIN')
    await connection.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date,
          description, source_type, status, reverses_id)
       VALUES ($1, $2, $3, $4, $5, 'A', $6, 'Periodiseringsfond IB test', $7, $8, $9)`,
      [
        id,
        seed.userId,
        seed.companyId,
        options.fiscalPeriodId ?? seed.fiscalPeriodId,
        (voucherNumber += 1),
        options.entryDate,
        options.sourceType,
        options.status ?? 'posted',
        options.reversesId ?? null,
      ],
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

/** An aktiebolag with a 2026 of 100 000 kr result: sales 300 000, rent 200 000. */
async function aktiebolag(): Promise<Seed> {
  const seed = await seedCompany()
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type)
     VALUES ($1, $2, 'Bolaget AB', 'aktiebolag')
     ON CONFLICT (company_id) DO UPDATE SET company_name = EXCLUDED.company_name`,
    [seed.userId, seed.companyId],
  )
  await book(seed, [['1930', 300_000, 0], ['3001', 0, 300_000]], { sourceType: 'manual', entryDate: '2026-06-01' })
  await book(seed, [['5010', 200_000, 0], ['1930', 0, 200_000]], { sourceType: 'manual', entryDate: '2026-06-02' })
  return seed
}

async function readBoth(seed: Seed) {
  const [proposal, declaration] = await Promise.all([
    buildDispositionsProposal(client, seed.companyId, seed.fiscalPeriodId),
    generateINK2Declaration(client, seed.companyId, seed.fiscalPeriodId),
  ])
  return { proposal, declaration }
}

beforeAll(() => {
  client = createToolPgClient()
})

describe('the periodiseringsfonder at the start of the year, as the trial balance opens them', () => {
  it('reads a year opened by its linked IB, a storno pair on the fond cancelling out', async () => {
    const seed = await aktiebolag()
    const opening = await book(seed, [['1930', 100_000, 0], ['2124', 0, 100_000]], {
      sourceType: 'opening_balance',
      entryDate: '2026-01-01',
    })
    await getPool().query('UPDATE public.fiscal_periods SET opening_balance_entry_id = $1 WHERE id = $2', [
      opening,
      seed.fiscalPeriodId,
    ])
    // An återföring booked in the year and cancelled by its storno.
    const returned = await book(seed, [['2124', 40_000, 0], ['8819', 0, 40_000]], {
      sourceType: 'manual',
      entryDate: '2026-03-31',
      status: 'reversed',
    })
    await book(seed, [['8819', 40_000, 0], ['2124', 0, 40_000]], {
      sourceType: 'storno',
      entryDate: '2026-03-31',
      reversesId: returned,
    })

    const { proposal, declaration } = await readBoth(seed)

    expect(declaration.ink2r['7321']).toBe(100_000)
    expect(declaration.ink2s['7654']).toBe(2_550)
    expect(declaration.ink2s['7673']).toBe(0)
    const tax = proposal.proposals.find((item) => item.kind === 'bolagsskatt')
    expect(tax?.computation?.schablonintaktPeriodiseringsfond).toBe(declaration.ink2s['7654'])
    expect(tax?.computation?.uppraekningPeriodiseringsfond).toBe(declaration.ink2s['7673'])
  })

  it('puts the fond in the schablonintäkt base, as INK2S 4.6a does', async () => {
    const seed = await aktiebolag()
    await book(seed, [['1930', 100_000, 0], ['2124', 0, 100_000]], {
      sourceType: 'opening_balance',
      entryDate: '2026-01-01',
    })

    const { proposal, declaration } = await readBoth(seed)

    // 100 000 kr at 2,55 % (statslåneräntan 2025-11-30) for a twelve-month 2026.
    expect(declaration.ink2s['7654']).toBe(2_550)
    const tax = proposal.proposals.find((item) => item.kind === 'bolagsskatt')
    expect(tax?.computation?.schablonintaktPeriodiseringsfond).toBe(declaration.ink2s['7654'])
  })

  it('counts a fond the verifikat restates once, as INK2R 2.29 does', async () => {
    const seed = await aktiebolag()
    // 2025 opened on a linked IB holding a fond set aside for 2020; 2026 opens
    // on an IB verifikat that restates it and is not linked.
    const year2025 = await insertFiscalPeriod({
      userId: seed.userId,
      companyId: seed.companyId,
      name: '2025',
      periodStart: '2025-01-01',
      periodEnd: '2025-12-31',
    })
    const opening2025 = await book(seed, [['1930', 60_000, 0], ['2120', 0, 60_000]], {
      sourceType: 'opening_balance',
      entryDate: '2025-01-01',
      fiscalPeriodId: year2025,
    })
    await getPool().query('UPDATE public.fiscal_periods SET opening_balance_entry_id = $1 WHERE id = $2', [
      opening2025,
      year2025,
    ])
    await book(seed, [['1930', 60_000, 0], ['2120', 0, 60_000]], {
      sourceType: 'opening_balance',
      entryDate: '2026-01-01',
    })

    const { proposal, declaration } = await readBoth(seed)

    expect(declaration.ink2r['7321']).toBe(60_000)
    // The fond set aside for 2020 reaches its sixth year in 2026 (IL 30 kap.
    // 7 §): returned in full, which is what stands on the account.
    const ateforing = proposal.proposals.filter((item) => item.kind === 'periodiseringsfond_ateforing')
    expect(ateforing.map((item) => item.amount)).toEqual([declaration.ink2r['7321']])
  })

  it('counts a fond once when earlier years each opened on an IB of their own', async () => {
    const seed = await aktiebolag()
    // 2024 and 2025 each opened on a linked IB holding the same fond; 2026
    // has no IB verifikat and carries the balances forward.
    for (const year of ['2024', '2025']) {
      const yearId = await insertFiscalPeriod({
        userId: seed.userId,
        companyId: seed.companyId,
        name: year,
        periodStart: `${year}-01-01`,
        periodEnd: `${year}-12-31`,
      })
      const opening = await book(seed, [['1930', 60_000, 0], ['2120', 0, 60_000]], {
        sourceType: 'opening_balance',
        entryDate: `${year}-01-01`,
        fiscalPeriodId: yearId,
      })
      await getPool().query('UPDATE public.fiscal_periods SET opening_balance_entry_id = $1 WHERE id = $2', [
        opening,
        yearId,
      ])
    }

    const { proposal, declaration } = await readBoth(seed)

    expect(declaration.ink2r['7321']).toBe(60_000)
    expect(declaration.ink2s['7654']).toBe(1_530)
    const tax = proposal.proposals.find((item) => item.kind === 'bolagsskatt')
    expect(tax?.computation?.schablonintaktPeriodiseringsfond).toBe(declaration.ink2s['7654'])
    const ateforing = proposal.proposals.filter((item) => item.kind === 'periodiseringsfond_ateforing')
    expect(ateforing.map((item) => item.amount)).toEqual([declaration.ink2r['7321']])
  })

  it('puts the fond in the base of INK3S 7.5a as well', async () => {
    const seed = await seedCompany()
    await getPool().query(`UPDATE public.companies SET entity_type = 'ideell_forening' WHERE id = $1`, [seed.companyId])
    await getPool().query(
      `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type)
       VALUES ($1, $2, 'Föreningen', 'ideell_forening')
       ON CONFLICT (company_id) DO UPDATE SET entity_type = EXCLUDED.entity_type`,
      [seed.userId, seed.companyId],
    )
    await book(seed, [['1930', 100_000, 0], ['2124', 0, 100_000]], {
      sourceType: 'opening_balance',
      entryDate: '2026-01-01',
    })

    const underlag = await generateInk3Underlag(client, seed.companyId, seed.fiscalPeriodId)

    // The same 100 000 kr at 2,55 % as INK2S 4.6a takes for an aktiebolag.
    expect(underlag.filing['8688']).toBe(2_550)
  })
})
