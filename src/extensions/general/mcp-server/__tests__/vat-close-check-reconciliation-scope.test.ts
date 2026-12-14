/**
 * gnubok_vat_close_check: cash-account scoping for bank reconciliation.
 *
 * getReconciliationStatus only isolates same-currency bank feeds when its
 * cashAccountId is populated. These tests pin the VAT close check to the same
 * account resolution used by the standalone reconciliation tool so another
 * cash account cannot inflate 1930's bank total.
 *
 * Both call sites now resolve through lib/reconciliation/cash-account-scope.ts
 * (shared with the bokslut readiness aggregator, which is core code and cannot
 * import from @/extensions/), so the same assertions cover the tool handler too.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/reconciliation/bank-reconciliation', () => ({
  getReconciliationStatus: vi.fn(async () => ({
    is_reconciled: true,
    difference: 0,
    unmatched_transaction_count: 0,
    unmatched_gl_line_count: 0,
  })),
}))

import { getReconciliationStatus } from '@/lib/reconciliation/bank-reconciliation'
import { tools } from '../server'
import {
  BANK_ROWS_MISSING_HINT,
  IGNORED_BANK_ROWS_HINT,
  SETTLED_ELSEWHERE_HINT,
  computeVatCloseCheck,
} from '@/lib/reports/vat-close-check'
import { toToolError } from '../tool-result'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD = { period_type: 'monthly', year: 2026, period: 1 }
const getReconciliationStatusMock = vi.mocked(getReconciliationStatus)
const reconStatusTool = tools.find((t) => t.name === 'gnubok_get_reconciliation_status')!

interface CashAccountFixture {
  id: string
  currency: string
  is_primary: boolean
  ledger_account: string
}

/**
 * `cashAccounts` is a QUEUE, one entry per cash_accounts lookup: resolving the
 * settlement account can take a second query (no 1930 row -> the company's
 * primary cash account), and those two must be able to answer differently.
 */
function mockSupabase(
  cashAccounts: Array<CashAccountFixture | null>,
  cashAccountError: { message: string } | null = null,
) {
  const cashAccountFilters: Array<[string, unknown]> = []
  let lookup = 0

  const makeChain = (
    rows: unknown[],
    isCashAccounts = false,
    eqCalls?: Array<[string, unknown]>,
    maybeSingleError: { message: string } | null = null,
  ): Record<string, unknown> => {
    const chain: Record<string, unknown> = {}
    const settled = { data: rows, error: null, count: rows.length }
    chain.range = () => settled
    chain.single = async () => ({ data: null, error: null })
    chain.maybeSingle = async () => {
      if (!isCashAccounts) return { data: null, error: null }
      const row = cashAccounts[lookup] ?? null
      lookup += 1
      return { data: row, error: maybeSingleError }
    }
    chain.then = (resolve: (value: unknown) => void) => resolve(settled)
    for (const method of [
      'order', 'lte', 'gte', 'neq', 'in', 'is', 'select',
      'limit', 'contains', 'filter', 'not', 'or',
    ]) {
      chain[method] = () => chain
    }
    chain.eq = (column: string, value: unknown) => {
      eqCalls?.push([column, value])
      return chain
    }
    return chain
  }

  const from = vi.fn((table: string) => {
    if (table === 'cash_accounts') {
      return makeChain([], true, cashAccountFilters, cashAccountError)
    }
    return makeChain([])
  })

  return {
    supabase: {
      from,
      rpc: (fn: string) =>
        fn === 'verifikat_without_documents'
          ? Promise.resolve({
              data: { ok: true, total_count: 0, verifikat: [] },
              error: null,
            })
          : makeChain([]),
    } as never,
    cashAccountFilters,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  getReconciliationStatusMock.mockResolvedValue({
    is_reconciled: true,
    difference: 0,
    unmatched_transaction_count: 0,
    unmatched_gl_line_count: 0,
  } as never)
})

describe('gnubok_vat_close_check: reconciliation scope', () => {
  it('passes the primary 1930 identity so another SEK cash account cannot leak into its total', async () => {
    const cashAccount = {
      id: '11111111-1111-4111-8111-111111111111',
      currency: 'SEK',
      is_primary: true,
      ledger_account: '1930',
    }
    const { supabase, cashAccountFilters } = mockSupabase([cashAccount])

    await computeVatCloseCheck(PERIOD, COMPANY_ID, supabase)

    expect(cashAccountFilters).toEqual([
      ['company_id', COMPANY_ID],
      ['ledger_account', '1930'],
    ])
    expect(getReconciliationStatusMock).toHaveBeenCalledWith(
      supabase,
      COMPANY_ID,
      '2026-01-01',
      '2026-01-31',
      '1930',
      'SEK',
      cashAccount.id,
      true,
    )
  })

  it('does not claim unassigned transactions when 1930 is not the primary cash account', async () => {
    const cashAccount = {
      id: '22222222-2222-4222-8222-222222222222',
      currency: 'EUR',
      is_primary: false,
      ledger_account: '1930',
    }
    const { supabase } = mockSupabase([cashAccount])

    await computeVatCloseCheck(PERIOD, COMPANY_ID, supabase)

    expect(getReconciliationStatusMock).toHaveBeenCalledWith(
      supabase,
      COMPANY_ID,
      '2026-01-01',
      '2026-01-31',
      '1930',
      'EUR',
      cashAccount.id,
      false,
    )
  })

  it('keeps the legacy 1930 fallback when the company has no cash_accounts row', async () => {
    const { supabase } = mockSupabase([null, null])

    await computeVatCloseCheck(PERIOD, COMPANY_ID, supabase)

    expect(getReconciliationStatusMock).toHaveBeenCalledWith(
      supabase,
      COMPANY_ID,
      '2026-01-01',
      '2026-01-31',
      '1930',
      'SEK',
      undefined,
      true,
    )
  })

  it('reconciles the primary cash account when the company has no 1930 row at all', async () => {
    // The worst instance of #1290: a company runs two SEK
    // cash accounts (1935+1936 or 1932+1935), has NO 1930 cash_accounts
    // row and ZERO journal_entry_lines on 1930. Scoped to '1930' they compared
    // their whole SEK bank volume (2026: 120104.43 kr and -22347.00 kr) against
    // an empty GL side, i.e. a high-severity bank_unreconciled blocker with
    // count 0 that no user action could clear.
    const primary = {
      id: '33333333-3333-4333-8333-333333333333',
      currency: 'SEK',
      is_primary: true,
      ledger_account: '1935',
    }
    const { supabase, cashAccountFilters } = mockSupabase([null, primary])

    await computeVatCloseCheck(PERIOD, COMPANY_ID, supabase)

    expect(cashAccountFilters).toEqual([
      ['company_id', COMPANY_ID],
      ['ledger_account', '1930'],
      ['company_id', COMPANY_ID],
      ['is_primary', true],
    ])
    expect(getReconciliationStatusMock).toHaveBeenCalledWith(
      supabase,
      COMPANY_ID,
      '2026-01-01',
      '2026-01-31',
      '1935',
      'SEK',
      primary.id,
      true,
    )
  })

  it('fails closed when the cash-account lookup errors instead of reconciling every SEK account', async () => {
    const { supabase } = mockSupabase([null], { message: 'connection failed' })

    await expect(computeVatCloseCheck(PERIOD, COMPANY_ID, supabase)).rejects.toThrow(
      'Kunde inte hämta kassakonto 1930',
    )
    expect(getReconciliationStatusMock).not.toHaveBeenCalled()
  })

  it('still raises the blocker when the SCOPED run finds a real difference', async () => {
    // Proves these tests isolate the SCOPING, not the blocker logic: a genuine
    // scoped difference must keep blocking, since moms is computed from the
    // huvudbok and a difference there hides errors.
    getReconciliationStatusMock.mockResolvedValue({
      is_reconciled: false,
      difference: -5599.97,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
    } as never)
    const { supabase } = mockSupabase([
      {
        id: '11111111-1111-4111-8111-111111111111',
        currency: 'SEK',
        is_primary: true,
        ledger_account: '1930',
      },
    ])

    const result = await computeVatCloseCheck(PERIOD, COMPANY_ID, supabase)

    const blocker = result.blockers.find((b) => b.kind === 'bank_unreconciled')!
    expect(blocker).toBeDefined()
    expect(blocker.severity).toBe('high')
    expect(blocker.message).toContain('-5599.97')
    expect(blocker.message).toContain('1930')
  })

  it('names the RESOLVED account in the blocker message, not a hard-coded 1930', async () => {
    getReconciliationStatusMock.mockResolvedValue({
      is_reconciled: false,
      difference: 120104.43,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
    } as never)
    const { supabase } = mockSupabase([
      null,
      {
        id: '33333333-3333-4333-8333-333333333333',
        currency: 'SEK',
        is_primary: true,
        ledger_account: '1935',
      },
    ])

    const result = await computeVatCloseCheck(PERIOD, COMPANY_ID, supabase)

    const blocker = result.blockers.find((b) => b.kind === 'bank_unreconciled')!
    // Pointing the user at 1930 here would send them to an account with no
    // lines on it whatsoever.
    expect(blocker.message).toContain('1935')
    expect(blocker.message).not.toContain('1930')
  })
})

/**
 * crm#185: an SIE import booked 1930 for January to May, the bank connection
 * only returned rows from June. Every bank row is matched and the verifikat
 * without a bank row explain the whole difference, so Stäm av let the month
 * be signed off while this gate still blocked, with a message that named no
 * way out. The gate stays; the message and hint now name the situation.
 */
describe('gnubok_vat_close_check: verifikat without bank rows', () => {
  const PRIMARY_1930 = {
    id: '11111111-1111-4111-8111-111111111111',
    currency: 'SEK',
    is_primary: true,
    ledger_account: '1930',
  }
  const GENERIC_HINT =
    'Granska via gnubok_get_reconciliation_status och matcha: moms beräknas från huvudboken så differenser döljer fel.'

  async function bankBlockerFor(status: Record<string, unknown>) {
    getReconciliationStatusMock.mockResolvedValue({ is_reconciled: false, ...status } as never)
    const { supabase } = mockSupabase([PRIMARY_1930])
    const result = await computeVatCloseCheck(PERIOD, COMPANY_ID, supabase)
    return result.blockers.find((b) => b.kind === 'bank_unreconciled')!
  }

  it('names the missing bank rows and the action that clears them, keeping the gate', async () => {
    const blocker = await bankBlockerFor({
      difference: -45210.5,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 12,
      unexplained_difference: 0,
    })

    expect(blocker).toMatchObject({
      kind: 'bank_unreconciled',
      severity: 'high',
      count: 12,
      message: '12 verifikat på 1930 saknar banktransaktion: banken har inga rader för de datumen',
      hint: BANK_ROWS_MISSING_HINT,
    })
  })

  it('does not say the bank has no rows when the period has ignored bank rows', async () => {
    // The bank rows for those dates exist but were ignored: ignored rows are
    // outside unmatched_transaction_count, so the period read as "the bank
    // has no rows" and the hint sent the agent to import the statement
    // again. The verifikat's own bank rows were among the ignored ones.
    const blocker = await bankBlockerFor({
      difference: -3150.4,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 2,
      unexplained_difference: 0,
      ignored_transaction_count: 6,
      ignored_transaction_total: -9870.25,
    })

    expect(blocker).toMatchObject({
      kind: 'bank_unreconciled',
      severity: 'high',
      count: 2,
      hint: IGNORED_BANK_ROWS_HINT,
    })
    expect(blocker.message).not.toContain('banken har inga rader')
    expect(blocker.message).toContain('2 verifikat på 1930')
    expect(blocker.message).toContain('6 ignorerade bankrader')
    expect(IGNORED_BANK_ROWS_HINT).toContain('bucket "ignored"')
    expect(IGNORED_BANK_ROWS_HINT).toContain('"before_history"')
    expect(IGNORED_BANK_ROWS_HINT).toContain('gnubok_ignore_transaction (restore: true)')
    expect(IGNORED_BANK_ROWS_HINT).toContain('gnubok_reconcile_match')
    // A feed duplicate of a linked row is not restored: linking it would hide
    // a verifikat booked twice. But a twin of the same date and amount can be
    // a second, real payment: date and amount alone never call it a duplicate.
    expect(IGNORED_BANK_ROWS_HINT).toContain('bucket "matched"')
    expect(IGNORED_BANK_ROWS_HINT).toContain('återställ den inte')
    expect(IGNORED_BANK_ROWS_HINT).toContain('kan den ignorerade raden vara en dubblett')
    expect(IGNORED_BANK_ROWS_HINT).not.toContain('är den ignorerade raden en dubblett')
    expect(IGNORED_BANK_ROWS_HINT).toContain('två olika betalningar, återställ och koppla den')
    expect(IGNORED_BANK_ROWS_HINT).toContain('fråga användaren')
  })

  it('names the ignored rows when the verifikat without a bank row predate the bank history', async () => {
    const blocker = await bankBlockerFor({
      difference: -1200,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
      unexplained_difference: 0,
      before_history_count: 3,
      before_history_total: 0,
      ignored_transaction_count: 4,
      ignored_transaction_total: -1200,
    })

    expect(blocker.hint).toBe(IGNORED_BANK_ROWS_HINT)
    expect(blocker.message).toContain('3 verifikat på 1930')
    expect(blocker.message).toContain('4 ignorerade bankrader')
  })

  it('keeps "the bank has no rows" when no bank row in the period is ignored', async () => {
    const blocker = await bankBlockerFor({
      difference: -45210.5,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 12,
      unexplained_difference: 0,
      ignored_transaction_count: 0,
      ignored_transaction_total: 0,
    })

    expect(blocker.message).toBe('12 verifikat på 1930 saknar banktransaktion: banken har inga rader för de datumen')
    expect(blocker.hint).toBe(BANK_ROWS_MISSING_HINT)
  })

  it('keeps the gate when Stäm av moved those verifikat before the bank history (crm#1221)', async () => {
    // The same period as above, after the split: Stäm av compares from the
    // bank's first row and calls it avstämt, the twelve verifikat sit in
    // before_history. The gate reads them exactly as before.
    const blocker = await bankBlockerFor({
      is_reconciled: true,
      difference: 0,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
      unexplained_difference: 0,
      before_history_count: 12,
      before_history_total: 45210.5,
    })

    expect(blocker).toMatchObject({
      kind: 'bank_unreconciled',
      severity: 'high',
      count: 12,
      message: '12 verifikat på 1930 saknar banktransaktion: banken har inga rader för de datumen',
      hint: BANK_ROWS_MISSING_HINT,
    })
  })

  it('opens the gate when nothing before the bank history is in the period and the account reconciles', async () => {
    getReconciliationStatusMock.mockResolvedValue({
      is_reconciled: true,
      difference: 0,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
      unexplained_difference: 0,
      before_history_count: 0,
      before_history_total: 0,
    } as never)
    const { supabase } = mockSupabase([PRIMARY_1930])
    const result = await computeVatCloseCheck(PERIOD, COMPANY_ID, supabase)
    expect(result.blockers.find((b) => b.kind === 'bank_unreconciled')).toBeUndefined()
  })

  it('names verifikat settled against a rättelse outside the period instead of "0 omatchade" with a difference (crm#1074)', async () => {
    // Nothing is left to match: the one verifikat without a bank row is a
    // wrong booking whose hand-made correction is dated in the next period.
    const blocker = await bankBlockerFor({
      difference: 1250,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
      settled_gl_entry_count: 1,
      settled_gl_line_total: -1250,
      unexplained_difference: 0,
    })

    // The gate and its severity rule are unchanged; only the wording is.
    expect(blocker).toMatchObject({
      kind: 'bank_unreconciled',
      severity: 'high',
      count: 1,
      message:
        '1 verifikat på 1930 är kopplade mot verifikat daterade utanför perioden: periodens differens 1250.00 kr är rättad i en annan period',
      hint: SETTLED_ELSEWHERE_HINT,
    })
  })

  it('does not use that wording while anything is still unmatched or unexplained', async () => {
    const stillOpen = await bankBlockerFor({
      difference: 1250,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 1,
      settled_gl_entry_count: 1,
      settled_gl_line_total: -1250,
      unexplained_difference: 0,
    })
    expect(stillOpen.hint).toBe(BANK_ROWS_MISSING_HINT)

    const unexplained = await bankBlockerFor({
      difference: 1260,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 0,
      settled_gl_entry_count: 1,
      settled_gl_line_total: -1250,
      unexplained_difference: 10,
    })
    expect(unexplained.hint).toBe(GENERIC_HINT)
  })

  it('keeps the severity rule: a small difference stays medium', async () => {
    const blocker = await bankBlockerFor({
      difference: 49.9,
      unmatched_transaction_count: 0,
      unmatched_gl_line_count: 1,
      unexplained_difference: 0.004,
    })

    expect(blocker.severity).toBe('medium')
    expect(blocker.hint).toBe(BANK_ROWS_MISSING_HINT)
  })

  it.each([
    [
      'a bank row is still unmatched',
      { difference: -300, unmatched_transaction_count: 1, unmatched_gl_line_count: 2, unexplained_difference: 0 },
    ],
    [
      'the residual is not explained by the unmatched verifikat',
      { difference: -300, unmatched_transaction_count: 0, unmatched_gl_line_count: 2, unexplained_difference: 0.01 },
    ],
    [
      'the residual is unknown (foreign account)',
      { difference: -300, unmatched_transaction_count: 0, unmatched_gl_line_count: 2, unexplained_difference: null },
    ],
    [
      'no verifikat lacks a bank row',
      { difference: -300, unmatched_transaction_count: 0, unmatched_gl_line_count: 0, unexplained_difference: -300 },
    ],
  ])('keeps the generic message when %s', async (_case, status) => {
    const blocker = await bankBlockerFor(status)

    expect(blocker.severity).toBe('high')
    expect(blocker.message).toBe(
      `Bankavstämning visar differens -300.00 kr i rörelsen på 1930: bankens transaktioner mot periodens verifikat (${status.unmatched_transaction_count} omatchade banktransaktioner, ${status.unmatched_gl_line_count} omatchade huvudbokslinjer på 1930)`,
    )
    expect(blocker.hint).toBe(GENERIC_HINT)
  })

  it('names the opening difference when the bank history starts in the period, beside the movement it leaves out', async () => {
    // The bank feed started inside the period at a saldo the books did not
    // hold: the movements differ by one figure, the saldo by another, and
    // Stäm av reports the opening difference apart (opening_difference). The
    // close check names both, with the reconciliation's own figures, so the
    // three read as one account.
    const blocker = await bankBlockerFor({
      difference: 167739.68,
      unmatched_transaction_count: 39,
      unmatched_gl_line_count: 2,
      unexplained_difference: 0,
      history_start: '2026-01-10',
      before_history_count: 0,
      before_history_total: 0,
      saldo_at_start: -249441.81,
      ledger_balance_before_start: 0,
      opening_difference: -249441.81,
    })

    expect(blocker.message).toBe(
      'Bankavstämning visar differens 167739.68 kr i rörelsen på 1930: bankens transaktioner från 2026-01-10, då bankens historik börjar, ' +
        'mot periodens verifikat (39 omatchade banktransaktioner, 2 omatchade huvudbokslinjer på 1930). ' +
        'Bankens saldo när historiken börjar skiljer sig dessutom från bokfört saldo med -249441.81 kr (opening_difference): ' +
        'den ingående skillnaden ingår inte i differensen ovan, som bara jämför rörelser',
    )
    // Wording only: the gate, its count and its severity are the movement's.
    expect(blocker).toMatchObject({ kind: 'bank_unreconciled', severity: 'high', count: 41, hint: GENERIC_HINT })
  })

  it('says nothing of an opening difference that is zero or unknown', async () => {
    for (const opening_difference of [0, null]) {
      const blocker = await bankBlockerFor({
        difference: -300,
        unmatched_transaction_count: 1,
        unmatched_gl_line_count: 0,
        unexplained_difference: 0,
        history_start: '2026-01-10',
        opening_difference,
      })
      expect(blocker.message).not.toContain('opening_difference')
      expect(blocker.message).toContain('bankens transaktioner mot periodens verifikat')
    }
  })

  it('hint names the bank file import, reachable tools, and what does not clear the gate', () => {
    expect(BANK_ROWS_MISSING_HINT).toContain('Importera, Bankfil')
    expect(BANK_ROWS_MISSING_HINT).toContain('Stäm av')
    expect(BANK_ROWS_MISSING_HINT).toContain('ingenting bokförs på nytt')
    expect(BANK_ROWS_MISSING_HINT).toContain('kategorisera dem inte')
    expect(BANK_ROWS_MISSING_HINT).toContain('Underlag')
    expect(BANK_ROWS_MISSING_HINT).toContain('signerad avstämning')
    const named = BANK_ROWS_MISSING_HINT.match(/gnubok_[a-z0-9_]+/g) ?? []
    expect(named).toEqual(['gnubok_create_transactions', 'gnubok_reconcile_match'])
    // Canonical ids only: the accounted_ projection rewrites exact registered
    // names, so a name that is not a tool would reach the agent as-is.
    for (const name of named) expect(tools.some((t) => t.name === name)).toBe(true)
  })
})

describe('gnubok_get_reconciliation_status: same shared resolution', () => {
  it('resolves the same scope arguments as the close check', async () => {
    const cashAccount = {
      id: '11111111-1111-4111-8111-111111111111',
      currency: 'SEK',
      is_primary: true,
      ledger_account: '1930',
    }
    const { supabase, cashAccountFilters } = mockSupabase([cashAccount])

    await reconStatusTool.execute({}, COMPANY_ID, 'user-1', supabase)

    expect(getReconciliationStatusMock).toHaveBeenCalledWith(
      supabase,
      COMPANY_ID,
      undefined,
      undefined,
      '1930',
      'SEK',
      cashAccount.id,
      true,
    )
    expect(cashAccountFilters).toEqual([
      ['company_id', COMPANY_ID],
      ['ledger_account', '1930'],
    ])
  })

  it('rejects an account_number the company has no cash account for', async () => {
    const { supabase, cashAccountFilters } = mockSupabase([null, null])

    await expect(
      reconStatusTool.execute({ account_number: '9999' }, COMPANY_ID, 'user-1', supabase),
    ).rejects.toThrow(/Okänt kassakonto 9999/)
    // Coded, never UNKNOWN_ERROR ("Försök igen"): no retry finds the account.
    const err = await reconStatusTool
      .execute({ account_number: '9999' }, COMPANY_ID, 'user-1', mockSupabase([null, null]).supabase)
      .then(() => null, (e: unknown) => e)
    const envelope = toToolError(err, { toolName: 'gnubok_get_reconciliation_status' }).error
    expect(envelope).toMatchObject({
      code: 'CASH_ACCOUNT_NOT_FOUND',
      retryable: false,
      remediation: { tool: 'gnubok_list_cash_accounts' },
    })
    expect(envelope.remediation?.description).toContain('account_key "skattekonto"')
    expect(getReconciliationStatusMock).not.toHaveBeenCalled()
    // A NAMED account must never silently resolve to the primary one: the
    // caller asked about 9999, so a status labelled 9999 carrying another
    // account's figures would be worse than the error.
    expect(cashAccountFilters).toEqual([
      ['company_id', COMPANY_ID],
      ['ledger_account', '9999'],
    ])
  })

  it('carries a foreign account currency through to the reconciliation', async () => {
    const { supabase } = mockSupabase([
      {
        id: '44444444-4444-4444-8444-444444444444',
        currency: 'EUR',
        is_primary: false,
        ledger_account: '1932',
      },
    ])

    await reconStatusTool.execute(
      { account_number: '1932', date_from: '2026-01-01', date_to: '2026-01-31' },
      COMPANY_ID,
      'user-1',
      supabase,
    )

    expect(getReconciliationStatusMock).toHaveBeenCalledWith(
      supabase,
      COMPANY_ID,
      '2026-01-01',
      '2026-01-31',
      '1932',
      'EUR',
      '44444444-4444-4444-8444-444444444444',
      false,
    )
  })

  it('returns the status object itself, not the internal scope wrapper', async () => {
    const status = {
      is_reconciled: false,
      difference: -12.5,
      unmatched_transaction_count: 1,
      unmatched_gl_line_count: 2,
    }
    getReconciliationStatusMock.mockResolvedValue(status as never)
    const { supabase } = mockSupabase([
      {
        id: '11111111-1111-4111-8111-111111111111',
        currency: 'SEK',
        is_primary: true,
        ledger_account: '1930',
      },
    ])

    const result = await reconStatusTool.execute({}, COMPANY_ID, 'user-1', supabase)

    expect(result).toEqual(status)
  })
})
