/**
 * The trial balance after a verifikat in a locked year is corrected in the
 * first open year (correctEntry with inFirstOpenPeriodWhenLocked, the
 * correction door of the app, v1 and the MCP), on a real PostgREST. The
 * original stays posted in its locked year and the storno is dated in the
 * open one. The year after the storno's year has no linked IB verifikat, so
 * its ingående balans is derived from the earlier years' verifikat
 * (compute_prior_opening_balances).
 *
 * Judge: the year before it. A year opens with what the year before it closed
 * with, the result carried on 2099.
 */
import { describe, expect, it } from 'vitest'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { roundOre } from '@/lib/money'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { insertFiscalPeriod, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from '@/tests/tool-pg/client'

type Nets = Record<string, number>

function rounded(nets: Nets): Nets {
  const out: Nets = {}
  for (const [account, net] of Object.entries(nets)) {
    const value = roundOre(net)
    if (value !== 0) out[account] = value
  }
  return out
}

describe('trial balance after a correction moved out of a locked year', () => {
  it('opens the year after the storno with what that year closed with', async () => {
    const { userId, companyId, fiscalPeriodId: fp2026 } = await seedCompany()
    const fp2024 = await insertFiscalPeriod({
      userId, companyId, name: '2024', periodStart: '2024-01-01', periodEnd: '2024-12-31',
    })
    const fp2025 = await insertFiscalPeriod({
      userId, companyId, name: '2025', periodStart: '2025-01-01', periodEnd: '2025-12-31',
    })
    await insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId: fp2024, entryDate: '2024-03-01', voucherNumber: 1, description: 'Försäljning',
      lines: [
        { accountNumber: '1930', debitAmount: 5000, creditAmount: 0 },
        { accountNumber: '3001', debitAmount: 0, creditAmount: 5000 },
      ],
    })
    const originalId = await insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId: fp2024, entryDate: '2024-11-15', voucherNumber: 2, description: 'Kontorsmaterial',
      lines: [
        { accountNumber: '6110', debitAmount: 1250, creditAmount: 0 },
        { accountNumber: '1930', debitAmount: 0, creditAmount: 1250 },
      ],
    })
    await getPool().query('UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1', [fp2024])

    const client = createToolPgClient()
    const { reversal, corrected } = await correctEntry(
      client,
      companyId,
      userId,
      originalId,
      [
        { account_number: '5460', debit_amount: 1250, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 1250 },
      ],
      { inFirstOpenPeriodWhenLocked: true },
    )
    expect(reversal).toMatchObject({ source_type: 'storno', reverses_id: originalId, fiscal_period_id: fp2025 })
    expect(corrected).toMatchObject({ source_type: 'correction', fiscal_period_id: fp2025 })

    const year2025 = await generateTrialBalance(client, companyId, fp2025, { closingEntry: 'include' })
    const year2026 = await generateTrialBalance(client, companyId, fp2026, { closingEntry: 'include' })

    const carried: Nets = {}
    let result = 0
    for (const row of year2025.rows) {
      const net = row.closing_debit - row.closing_credit
      if (row.account_class <= 2) carried[row.account_number] = (carried[row.account_number] ?? 0) + net
      else result += net
    }
    carried['2099'] = (carried['2099'] ?? 0) + result

    const opening: Nets = {}
    for (const row of year2026.rows) {
      opening[row.account_number] = (opening[row.account_number] ?? 0) + row.opening_debit - row.opening_credit
    }

    // 2025 opened with the original and closed with its storno and the
    // corrected verifikat: 5 000 in, 1 250 out on 1930.
    expect(rounded(carried)).toEqual({ '1930': 3750, '2099': -3750 })
    expect(rounded(opening)).toEqual(rounded(carried))
  })
})
