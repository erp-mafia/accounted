import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  detectDuplicatePaymentVoucher,
  detectExplainingVoucherSet,
  detectExplainingVoucherSetForTransaction,
} from '../duplicate-payment-detection'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

describe('detectDuplicatePaymentVoucher', () => {
  beforeEach(() => {
    reset()
  })

  function makeLineRow(opts: {
    je_id: string
    account: string
    debit: number
    credit?: number
    date: string
    voucher_label?: string
    source_type?: string | null
    description?: string | null
  }) {
    const [series, ...numParts] = (opts.voucher_label ?? 'A1').split('')
    const num = parseInt(numParts.join(''), 10) || 1
    return {
      account_number: opts.account,
      debit_amount: opts.debit,
      credit_amount: opts.credit ?? 0,
      journal_entry: {
        id: opts.je_id,
        entry_date: opts.date,
        description: opts.description ?? `Voucher ${opts.je_id}`,
        voucher_series: series,
        voucher_number: num,
        status: 'posted',
        source_type: opts.source_type ?? 'manual',
        company_id: 'company-1',
      },
    }
  }

  /**
   * Enqueue the two pages the two-step entry-lines fetch reads
   * (lib/bookkeeping/entry-lines.ts): the parent entries first, then the bare
   * lines keyed by journal_entry_id. Fixtures stay embed-shaped; the helper
   * reattaches the parent under `journal_entry`, which is exactly what the
   * old aliased `journal_entry:journal_entries!inner(...)` embed produced.
   */
  function enqueueLines(rows: ReturnType<typeof makeLineRow>[]) {
    const entries = [
      ...new Map(rows.map((r) => [r.journal_entry.id, r.journal_entry])).values(),
    ]
    enqueue({ data: entries, error: null })
    // No entries means the helper never queries the lines at all.
    if (entries.length === 0) return
    enqueue({
      data: rows.map((r, i) => ({
        id: `line-${String(i).padStart(4, '0')}`,
        journal_entry_id: r.journal_entry.id,
        account_number: r.account_number,
        debit_amount: r.debit_amount,
        credit_amount: r.credit_amount,
      })),
      error: null,
    })
  }

  it('returns null when transaction amount is 0', async () => {
    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 0,
      transactionCurrency: 'SEK',
    })
    expect(result).toBeNull()
  })

  it('returns null when transaction date is invalid', async () => {
    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: 'not-a-date',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })
    expect(result).toBeNull()
  })

  it('returns null when no lines are found', async () => {
    enqueue({ data: [], error: null })
    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })
    expect(result).toBeNull()
  })

  it('returns the candidate when an unlinked manual JE matches exactly on the same date', async () => {
    enqueueLines([
      makeLineRow({
        je_id: 'je-1',
        account: '1930',
        debit: 1000,
        date: '2026-05-15',
        voucher_label: 'A12',
      }),
    ])
    // invoice_payments link check (no links)
    enqueue({ data: [], error: null })
    // transactions link check (no links)
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })

    expect(result).not.toBeNull()
    expect(result!.journal_entry_id).toBe('je-1')
    expect(result!.bank_account_number).toBe('1930')
    expect(result!.reason).toBe('exact_amount_same_date')
    expect(result!.amount).toBe(1000)
  })

  it('drives the scan from journal_entries and reattaches the parent under journal_entry', async () => {
    // Shape guard for the entry-lines conversion: no query starts on
    // journal_entry_lines with the tenant scope buried in an embed, and the
    // candidate is still built from the parent fields (voucher label, date,
    // description) plus the line fields (account, debit).
    // The mock client is module-level, so only this test's calls are read.
    const callsBefore = supabase.from.mock.calls.length
    enqueueLines([
      makeLineRow({
        je_id: 'je-shape',
        account: '1930',
        debit: 1000,
        date: '2026-05-15',
        voucher_label: 'A12',
        description: 'Manuell inbetalning',
      }),
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })

    const tables = supabase.from.mock.calls.slice(callsBefore).map((c) => c[0])
    expect(tables[0]).toBe('journal_entries')
    expect(tables[1]).toBe('journal_entry_lines')
    expect(result).toEqual({
      journal_entry_id: 'je-shape',
      voucher_label: 'A12',
      entry_date: '2026-05-15',
      description: 'Manuell inbetalning',
      amount: 1000,
      bank_account_number: '1930',
      reason: 'exact_amount_same_date',
      amount_verified: true,
      unverified_reason: null,
    })
  })

  it('returns within_window reason when JE date is close but not equal', async () => {
    enqueueLines([
      makeLineRow({
        je_id: 'je-2',
        account: '1930',
        debit: 500,
        date: '2026-05-12',
        voucher_label: 'A5',
      }),
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 500,
      transactionCurrency: 'SEK',
    })

    expect(result).not.toBeNull()
    expect(result!.reason).toBe('exact_amount_within_window')
  })

  it('excludes JEs that are already linked via invoice_payments', async () => {
    enqueueLines([
      makeLineRow({
        je_id: 'je-3',
        account: '1930',
        debit: 1000,
        date: '2026-05-15',
      }),
    ])
    // invoice_payments has a row linking this JE to a bank transaction
    enqueue({ data: [{ journal_entry_id: 'je-3', transaction_id: 'tx-bank' }], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })

    expect(result).toBeNull()
  })

  // #2019: "Markera som betald" and Stripe now write a payment row WITHOUT a
  // bank transaction. That row means "paid by hand", not "reconciled to a
  // bank line", so the voucher must still surface when the real bank line
  // arrives; otherwise a second payment voucher posts silently.
  it('still flags a voucher whose payment row carries no bank transaction (manual settlement)', async () => {
    enqueueLines([
      makeLineRow({
        je_id: 'je-manual',
        account: '1930',
        debit: 1000,
        date: '2026-05-15',
      }),
    ])
    // The link lookups, transactions first (the ledger detector's order).
    enqueue({ data: [], error: null })
    enqueue({ data: [{ journal_entry_id: 'je-manual', transaction_id: null }], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })

    expect(result?.journal_entry_id).toBe('je-manual')
  })

  it('excludes JEs already linked from another transaction', async () => {
    enqueueLines([
      makeLineRow({
        je_id: 'je-4',
        account: '1930',
        debit: 1000,
        date: '2026-05-15',
      }),
    ])
    // another transaction already links this JE (the transactions lookup runs first)
    enqueue({ data: [{ id: 'tx-other', journal_entry_id: 'je-4', date: '2026-05-01', amount: 999, currency: 'SEK' }], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })

    expect(result).toBeNull()
  })

  it('flags a voucher linked to this row\'s twin (a duplicate import whose copy is already booked)', async () => {
    // The old invoice-side detector excluded every voucher another row links,
    // so the duplicate import of a booked payment matched the invoice a second
    // time. The ledger rule keeps a voucher whose linking row is this row's
    // twin: same öre, same currency, date in the window.
    enqueueLines([makeLineRow({ je_id: 'je-twin', account: '1930', debit: 1000, date: '2026-05-14' })])
    enqueue({
      data: [{ id: 'tx-twin', journal_entry_id: 'je-twin', date: '2026-05-14', amount: 1000, currency: 'SEK', cash_account_id: null }],
      error: null,
    })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })

    expect(result).toMatchObject({ journal_entry_id: 'je-twin', reason: 'exact_amount_within_window' })
  })

  describe('the supplier match reading (skipClaimed, accounted#58)', () => {
    // Two supplier invoices of 1500 kr paid from two bank rows five days
    // apart, no provider ids on either row: E8 pays the first invoice from
    // its own row. The content-only twin rule names E8 for the second row;
    // the supplier reading must not, or the second invoice cannot be paid.
    const outflow = {
      companyId: 'company-1',
      transactionId: 'tx-second',
      transactionDate: '2026-04-21',
      transactionAmount: -1500,
      transactionCurrency: 'SEK',
      bankAccountNumber: '1930',
    }
    const paymentOfFirst = makeLineRow({
      je_id: 'je-e8', account: '1930', debit: 0, credit: 1500, date: '2026-04-16', voucher_label: 'E8', source_type: 'supplier_invoice_paid',
    })
    const firstRow = { id: 'tx-first', journal_entry_id: 'je-e8', date: '2026-04-16', amount: -1500, currency: 'SEK', cash_account_id: null }

    it('the customer reading keeps the twin rule: the first payment is named', async () => {
      enqueueLines([paymentOfFirst])
      enqueue({ data: [firstRow], error: null }) // transactions linking it
      enqueue({ data: [], error: null }) // invoice_payments

      const result = await detectDuplicatePaymentVoucher(supabase as never, outflow)

      expect(result?.journal_entry_id).toBe('je-e8')
    })

    it('skips the payment of another invoice linked to its own row, and books the second invoice', async () => {
      enqueueLines([paymentOfFirst])
      enqueue({ data: [firstRow], error: null }) // transactions linking it: the twin rule keeps it
      enqueue({ data: [], error: null }) // invoice_payments
      enqueue({ data: [], error: null }) // transaction_voucher_links

      const result = await detectDuplicatePaymentVoucher(supabase as never, outflow, { skipClaimed: true })

      expect(result).toBeNull()
      // E8 was skipped by its bank-row link alone: no claim reads were needed.
      expect(findCalls('supplier_invoice_payments', 'select')).toEqual([])
    })

    it('skips a mark-paid payment of another invoice (no bank row behind it)', async () => {
      enqueueLines([paymentOfFirst])
      enqueue({ data: [], error: null }) // transactions
      enqueue({ data: [], error: null }) // invoice_payments
      enqueue({ data: [], error: null }) // transaction_voucher_links
      // Claim reads: supplier_invoice_payments names it.
      enqueue({ data: [{ entry_id: 'je-e8' }], error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: [], error: null })

      const result = await detectDuplicatePaymentVoucher(supabase as never, outflow, { skipClaimed: true })

      expect(result).toBeNull()
      expect(findCalls('supplier_invoice_payments', 'select')).toHaveLength(1)
      // One scan, however many vouchers are claimed.
      expect(findCalls('journal_entries', 'select')).toHaveLength(1)
    })

    /**
     * The books by table, each query's own id filter applied, so every scan of
     * them answers the same. `failAfter`: claim reads that answer before the rest fail.
     */
    function books(claimed: string[], hand: string, failAfter = Infinity) {
      const entries = [
        ...claimed.map((id) => ({ id, entry_date: '2026-04-21', voucher_number: 1 })),
        { id: hand, entry_date: hand === 'je-hand-same-day' ? '2026-04-21' : '2026-04-19', voucher_number: 31 },
      ].map((entry) => ({ ...entry, description: null, voucher_series: 'A', status: 'posted', source_type: 'manual', source_id: null }))
      const tables: Record<string, Array<Record<string, unknown>>> = {
        journal_entries: entries,
        journal_entry_lines: entries.map((entry) => ({ id: `line-${entry.id}`, journal_entry_id: entry.id, account_number: '1930', debit_amount: 0, credit_amount: 1500 })),
        supplier_invoice_payments: claimed.map((id) => ({ id: `sip-${id}`, journal_entry_id: id, entry_id: id })),
      }
      let claimReads = 0
      return {
        from: (table: string) => {
          let rows = tables[table] ?? []
          const failed = table === 'supplier_invoice_payments' && ++claimReads > failAfter
          const only = (column: string, values: unknown[]) => {
            if (column === 'journal_entry_id') rows = rows.filter((row) => values.includes(row[column]))
          }
          const query: Record<string, unknown> = {}
          for (const method of ['select', 'gt', 'gte', 'lte', 'order', 'neq', 'is', 'not']) query[method] = () => query
          query.eq = (column: string, value: unknown) => (only(column, [value]), query)
          query.in = (column: string, values: unknown[]) => (only(column, values), query)
          query.limit = (count: number) => ((rows = rows.slice(0, count)), query)
          query.range = (from: number, to: number) => ((rows = rows.slice(from, to + 1)), query)
          query.then = (resolve: (answer: unknown) => unknown) =>
            Promise.resolve(failed ? { data: null, error: { message: 'boom' } } : { data: rows, error: null }).then(resolve)
          return query
        },
      } as never
    }
    const claimedVouchers = (count: number) => Array.from({ length: count }, (_, i) => `je-claimed-${String(i).padStart(4, '0')}`)

    it.each([3, 12, 130])('finds the hand booking behind %i equal payments that other invoices claim', async (count) => {
      const result = await detectDuplicatePaymentVoucher(books(claimedVouchers(count), 'je-hand'), outflow, { skipClaimed: true })
      expect(result).toMatchObject({ journal_entry_id: 'je-hand', voucher_label: 'A31', amount: 1500 })
    })

    it('names a candidate it has found although the claims of later ones cannot be read', async () => {
      const claimed = [...claimedVouchers(99), ...Array.from({ length: 30 }, (_, i) => `je-x-${String(i).padStart(3, '0')}`)]
      const result = await detectDuplicatePaymentVoucher(books(claimed, 'je-hand-same-day', 1), outflow, { skipClaimed: true })
      expect(result?.journal_entry_id).toBe('je-hand-same-day')
    })

    it('says the check could not be made, never none, past the vouchers one check reads', async () => {
      await expect(
        detectDuplicatePaymentVoucher(books(claimedVouchers(1100), 'je-hand'), outflow, { skipClaimed: true }),
      ).rejects.toThrow('more claimed vouchers of one amount than one check reads')
    })

    it('never answers none when the claims of the rest cannot be read', async () => {
      await expect(
        detectDuplicatePaymentVoucher(books(claimedVouchers(130), 'je-hand', 1), outflow, { skipClaimed: true }),
      ).rejects.toThrow('boom')
    })

    it('still names a hand booking that no invoice and no bank row claims, the case it exists for', async () => {
      enqueueLines([
        makeLineRow({ je_id: 'je-hand', account: '1930', debit: 0, credit: 1500, date: '2026-04-20', voucher_label: 'A31' }),
      ])
      enqueue({ data: [], error: null }) // transactions
      enqueue({ data: [], error: null }) // invoice_payments
      enqueue({ data: [], error: null }) // transaction_voucher_links
      for (let i = 0; i < 4; i++) enqueue({ data: [], error: null }) // claim reads: none

      const result = await detectDuplicatePaymentVoucher(supabase as never, outflow, { skipClaimed: true })

      expect(result).toMatchObject({ journal_entry_id: 'je-hand', voucher_label: 'A31', amount: 1500 })
    })

    it('throws when a claim read fails, so the door runs its detection-failure path', async () => {
      enqueueLines([
        makeLineRow({ je_id: 'je-hand', account: '1930', debit: 0, credit: 1500, date: '2026-04-20' }),
      ])
      enqueue({ data: [], error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: null, error: { message: 'boom' } })
      for (let i = 0; i < 3; i++) enqueue({ data: [], error: null })

      await expect(detectDuplicatePaymentVoucher(supabase as never, outflow, { skipClaimed: true })).rejects.toThrow('boom')
    })
  })

  it('excludes storno entries', async () => {
    enqueueLines([
      makeLineRow({
        je_id: 'je-storno',
        account: '1930',
        debit: 1000,
        date: '2026-05-15',
        source_type: 'storno',
      }),
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })

    expect(result).toBeNull()
  })

  it('excludes correction entries', async () => {
    enqueueLines([
      makeLineRow({
        je_id: 'je-corr',
        account: '1930',
        debit: 1000,
        date: '2026-05-15',
        source_type: 'correction',
      }),
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })

    expect(result).toBeNull()
  })

  it('picks the same-date candidate over a within-window candidate', async () => {
    enqueueLines([
      makeLineRow({
        je_id: 'je-far',
        account: '1930',
        debit: 1000,
        date: '2026-05-12',
        voucher_label: 'A1',
      }),
      makeLineRow({
        je_id: 'je-same',
        account: '1930',
        debit: 1000,
        date: '2026-05-15',
        voucher_label: 'A2',
      }),
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })

    expect(result).not.toBeNull()
    expect(result!.journal_entry_id).toBe('je-same')
    expect(result!.reason).toBe('exact_amount_same_date')
  })

  it('matches an outflow against a CREDIT on the bank account, never against a debit', async () => {
    // The old invoice-side detector compared every row with bank DEBITS, so a
    // 250 kr payment out matched a 250 kr receipt voucher. The ledger rule is
    // direction-aware: money out is a credit on the bank account.
    enqueueLines([
      makeLineRow({ je_id: 'je-out', account: '1930', debit: 0, credit: 250, date: '2026-05-15' }),
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: -250,
      transactionCurrency: 'SEK',
    })

    expect(result).not.toBeNull()
    expect(result!.journal_entry_id).toBe('je-out')
    expect(result!.amount).toBe(250)
  })

  it('does not take a receipt voucher (bank debit) for an outflow of the same amount', async () => {
    // The scan asks for credit legs only, so the debit-only voucher's line
    // never comes back from the database.
    const receipt = makeLineRow({ je_id: 'je-in', account: '1930', debit: 250, date: '2026-05-15' })
    enqueue({ data: [receipt.journal_entry], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: -250,
      transactionCurrency: 'SEK',
    })

    expect(result).toBeNull()
    expect(findCalls('journal_entry_lines', 'gt')).toEqual([['credit_amount', 0]])
  })

  it('skips lines whose amount differs by more than 0.01', async () => {
    enqueueLines([
      makeLineRow({
        je_id: 'je-off',
        account: '1930',
        debit: 1001,
        date: '2026-05-15',
      }),
    ])

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })

    expect(result).toBeNull()
  })

  it('ignores the caller transaction even if it carries a journal_entry_id link', async () => {
    enqueueLines([
      makeLineRow({
        je_id: 'je-caller',
        account: '1930',
        debit: 1000,
        date: '2026-05-15',
      }),
    ])
    enqueue({ data: [], error: null })
    // The caller transaction itself links the JE (defensive: shouldn't happen
    // in normal flow because we call this before the link, but a retry could).
    enqueue({ data: [{ id: 'tx-caller', journal_entry_id: 'je-caller' }], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-caller',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'SEK',
    })

    expect(result).not.toBeNull()
    expect(result!.journal_entry_id).toBe('je-caller')
  })

  // ── FX: the bank line may be foreign, the 19xx debit is always SEK ─────────
  //
  // journal_entry_lines.debit_amount is written in SEK even when the line
  // carries currency='EUR' + amount_in_currency as document metadata, so the
  // bank line has to be converted before the two can be compared at all.

  it('flags a foreign receipt against the SEK voucher its own booking produced', async () => {
    // 100 EUR at 11.50 was booked as a 1150 SEK debit.
    enqueueLines([
      makeLineRow({ je_id: 'je-fx', account: '1930', debit: 1150, date: '2026-05-15', voucher_label: 'A9' }),
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 100,
      transactionCurrency: 'EUR',
      transactionAmountSek: 1150,
      transactionExchangeRate: 11.5,
    })

    expect(result).not.toBeNull()
    expect(result!.journal_entry_id).toBe('je-fx')
    expect(result!.amount).toBe(1150)
    expect(result!.amount_verified).toBe(true)
    expect(result!.unverified_reason).toBeNull()
  })

  it('converts via exchange_rate when amount_sek was never stored', async () => {
    enqueueLines([
      makeLineRow({ je_id: 'je-rate', account: '1930', debit: 1150, date: '2026-05-15' }),
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 100,
      transactionCurrency: 'EUR',
      transactionAmountSek: null,
      transactionExchangeRate: 11.5,
    })

    expect(result!.journal_entry_id).toBe('je-rate')
    expect(result!.amount_verified).toBe(true)
  })

  it('does NOT flag a EUR line against an unrelated same-magnitude SEK voucher', async () => {
    // 1000 EUR is ~11 500 SEK, nothing to do with a 1000 SEK voucher. The old
    // comparison put the raw 1000 against the leg and matched.
    enqueueLines([
      makeLineRow({ je_id: 'je-coincidence', account: '1930', debit: 1000, date: '2026-05-15' }),
    ])

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: 'EUR',
      transactionAmountSek: 11500,
      transactionExchangeRate: 11.5,
    })

    expect(result).toBeNull()
  })

  it('WARNS rather than passing when a foreign line carries no rate', async () => {
    // Nothing can be compared. A null return would read as "no duplicate" and
    // let the matcher post a second payment voucher for one affärshändelse.
    enqueueLines([
      makeLineRow({ je_id: 'je-unverifiable', account: '1930', debit: 1150, date: '2026-05-15' }),
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 100,
      transactionCurrency: 'EUR',
      transactionAmountSek: null,
      transactionExchangeRate: null,
    })

    expect(result).not.toBeNull()
    expect(result!.journal_entry_id).toBe('je-unverifiable')
    expect(result!.amount_verified).toBe(false)
    expect(result!.unverified_reason).toBe('transaction_missing_sek_value')
    // The amount test never ran, so the reason must not claim an amount match:
    // 'exact_amount_*' here made the dialog render "på samma belopp" for a
    // candidate whose amounts were never compared.
    expect(result!.reason).toBe('date_window_only')
    // The leg's SEK figure, never the bank line's foreign 100.
    expect(result!.amount).toBe(1150)
  })

  it('returns null (a verified pass) for a rateless foreign line with no 19xx debit in the window', async () => {
    enqueueLines([])

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 100,
      transactionCurrency: 'EUR',
      transactionAmountSek: null,
      transactionExchangeRate: null,
    })

    expect(result).toBeNull()
  })

  it('still excludes storno when the amount cannot be verified', async () => {
    enqueueLines([
      makeLineRow({ je_id: 'je-s', account: '1930', debit: 1150, date: '2026-05-15', source_type: 'storno' }),
    ])

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 100,
      transactionCurrency: 'EUR',
      transactionAmountSek: null,
      transactionExchangeRate: null,
    })

    expect(result).toBeNull()
  })

  it('leaves a SEK company on exactly the old path (null currency = SEK default)', async () => {
    enqueueLines([
      makeLineRow({ je_id: 'je-sek', account: '1930', debit: 1000, date: '2026-05-15' }),
    ])
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })

    const result = await detectDuplicatePaymentVoucher(supabase as never, {
      companyId: 'company-1',
      transactionId: 'tx-1',
      transactionDate: '2026-05-15',
      transactionAmount: 1000,
      transactionCurrency: null,
    })

    expect(result!.journal_entry_id).toBe('je-sek')
    expect(result!.amount_verified).toBe(true)
  })
})

describe('detectExplainingVoucherSet', () => {
  beforeEach(() => {
    reset()
  })

  type SetLine = {
    account_number: string
    debit_amount: number
    credit_amount: number
    journal_entry: {
      id: string
      entry_date: string
      description: string | null
      voucher_series: string
      voucher_number: number
      status: string
      source_type: string | null
      company_id: string
    }
  }

  function leg(opts: {
    je_id: string
    date: string
    debit?: number
    credit?: number
    account?: string
    label?: string
    source_type?: string | null
    description?: string
  }): SetLine {
    const label = opts.label ?? 'A1'
    return {
      account_number: opts.account ?? '1930',
      debit_amount: opts.debit ?? 0,
      credit_amount: opts.credit ?? 0,
      journal_entry: {
        id: opts.je_id,
        entry_date: opts.date,
        description: opts.description ?? `Voucher ${opts.je_id}`,
        voucher_series: label[0],
        voucher_number: parseInt(label.slice(1), 10) || 1,
        status: 'posted',
        source_type: opts.source_type === undefined ? 'invoice_paid' : opts.source_type,
        company_id: 'company-1',
      },
    }
  }

  /** entries page, lines page, then the four link lookups (all empty unless given). */
  function enqueueScan(
    rows: SetLine[],
    links: {
      invoicePayments?: unknown[]
      supplierPayments?: unknown[]
      transactions?: unknown[]
      junction?: unknown[]
    } = {},
  ) {
    const entries = [...new Map(rows.map((r) => [r.journal_entry.id, r.journal_entry])).values()]
    enqueue({ data: entries, error: null })
    if (entries.length === 0) return
    enqueue({
      data: rows.map((r, i) => ({
        id: `line-${i}`,
        journal_entry_id: r.journal_entry.id,
        account_number: r.account_number,
        debit_amount: r.debit_amount,
        credit_amount: r.credit_amount,
      })),
      error: null,
    })
    enqueue({ data: links.invoicePayments ?? [], error: null })
    enqueue({ data: links.supplierPayments ?? [], error: null })
    enqueue({ data: links.transactions ?? [], error: null })
    enqueue({ data: links.junction ?? [], error: null })
  }

  const baseArgs = {
    companyId: 'company-1',
    transactionId: 'tx-bg',
    transactionDate: '2026-07-31',
    transactionCurrency: 'SEK',
  }

  it('explains a Bankgirot aggregate with the two mark-paid vouchers that sum to it', async () => {
    // The reported case: 063 and 064 marked paid by hand (A57 + A58), then one
    // 88 250 "BGGIRERING" row. Their payment rows carry no bank transaction.
    enqueueScan(
      [
        leg({ je_id: 'A57', date: '2026-07-31', debit: 62500, label: 'A57', description: 'Inbetalning kundfaktura 063' }),
        leg({ je_id: 'A58', date: '2026-07-31', debit: 25750, label: 'A58', description: 'Inbetalning kundfaktura 064' }),
        leg({ je_id: 'A56', date: '2026-07-20', debit: 150, label: 'A56', source_type: 'bank_transaction' }),
      ],
      {
        invoicePayments: [
          { journal_entry_id: 'A57', transaction_id: null },
          { journal_entry_id: 'A58', transaction_id: null },
        ],
      },
    )

    const set = await detectExplainingVoucherSet(supabase as never, {
      ...baseArgs,
      transactionAmount: 88250,
      bankAccountNumber: '1930',
    })

    expect(set).not.toBeNull()
    expect(set!.vouchers.map((v) => v.journal_entry_id).sort()).toEqual(['A57', 'A58'])
    expect(set!.total).toBe(88250)
    expect(set!.bank_account_number).toBe('1930')
    expect(set!.same_date).toBe(true)
    expect(set!.vouchers[0].voucher_label).toBe('A57')
  })

  it('scopes the scan to the row settlement account and the row direction', async () => {
    const callsBefore = supabase.from.mock.calls.length
    enqueueScan([leg({ je_id: 'je-1', date: '2026-07-31', credit: 1185 })])

    const set = await detectExplainingVoucherSet(supabase as never, {
      ...baseArgs,
      transactionAmount: -1185,
      bankAccountNumber: '1930',
    })

    const tables = supabase.from.mock.calls.slice(callsBefore).map((c) => c[0])
    expect(tables.slice(0, 2)).toEqual(['journal_entries', 'journal_entry_lines'])
    // Money out: the credit leg is the voucher's bank line.
    expect(set?.vouchers.map((v) => v.amount)).toEqual([1185])
  })

  it('returns null when no set of at most four vouchers sums exactly to the row', async () => {
    enqueueScan([
      leg({ je_id: 'a', date: '2026-07-31', debit: 62500 }),
      leg({ je_id: 'b', date: '2026-07-31', debit: 25000 }),
    ])
    const set = await detectExplainingVoucherSet(supabase as never, {
      ...baseArgs,
      transactionAmount: 88250,
    })
    expect(set).toBeNull()
  })

  it('drops vouchers a bank transaction already explains through any anchor', async () => {
    enqueueScan(
      [
        leg({ je_id: 'via-tx', date: '2026-07-31', debit: 100 }),
        leg({ je_id: 'via-payment', date: '2026-07-31', debit: 100 }),
        leg({ je_id: 'via-supplier-payment', date: '2026-07-31', debit: 100 }),
        leg({ je_id: 'via-junction', date: '2026-07-31', debit: 100 }),
        leg({ je_id: 'free', date: '2026-07-31', debit: 100 }),
      ],
      {
        invoicePayments: [{ journal_entry_id: 'via-payment', transaction_id: 'tx-other' }],
        supplierPayments: [{ journal_entry_id: 'via-supplier-payment', transaction_id: 'tx-other' }],
        transactions: [{ id: 'tx-other', journal_entry_id: 'via-tx' }],
        junction: [{ journal_entry_id: 'via-junction' }],
      },
    )
    const set = await detectExplainingVoucherSet(supabase as never, {
      ...baseArgs,
      transactionAmount: 100,
    })
    expect(set?.vouchers.map((v) => v.journal_entry_id)).toEqual(['free'])
  })

  it('never sums storno, correction or opening-balance entries', async () => {
    enqueueScan([
      leg({ je_id: 'storno', date: '2026-07-31', debit: 500, source_type: 'storno' }),
      leg({ je_id: 'corr', date: '2026-07-31', debit: 300, source_type: 'correction' }),
      leg({ je_id: 'ib', date: '2026-07-31', debit: 200, source_type: 'opening_balance' }),
    ])
    const set = await detectExplainingVoucherSet(supabase as never, {
      ...baseArgs,
      transactionAmount: 1000,
    })
    expect(set).toBeNull()
  })

  it('returns null without scanning when the row cannot be stated in SEK', async () => {
    const callsBefore = supabase.from.mock.calls.length
    const set = await detectExplainingVoucherSet(supabase as never, {
      ...baseArgs,
      transactionAmount: 1000,
      transactionCurrency: 'EUR',
      transactionAmountSek: null,
      transactionExchangeRate: null,
    })
    expect(set).toBeNull()
    expect(supabase.from.mock.calls.length).toBe(callsBefore)
  })

  it('states a foreign row in SEK before summing', async () => {
    enqueueScan([leg({ je_id: 'je-eur', date: '2026-07-31', debit: 11500 })])
    const set = await detectExplainingVoucherSet(supabase as never, {
      ...baseArgs,
      transactionAmount: 1000,
      transactionCurrency: 'EUR',
      transactionAmountSek: 11500,
    })
    expect(set?.vouchers.map((v) => v.journal_entry_id)).toEqual(['je-eur'])
    expect(set?.total).toBe(11500)
  })

  it('throws when a link lookup resolves with an error', async () => {
    const entries = [leg({ je_id: 'je-1', date: '2026-07-31', debit: 1000 })]
    enqueue({ data: entries.map((r) => r.journal_entry), error: null })
    enqueue({
      data: entries.map((r, i) => ({ id: `line-${i}`, journal_entry_id: r.journal_entry.id, account_number: '1930', debit_amount: 1000, credit_amount: 0 })),
      error: null,
    })
    enqueue({ data: [], error: null })
    enqueue({ data: [], error: null })
    // transactions lookup fails: PostgREST resolves, it does not throw.
    enqueue({ data: null, error: { message: 'permission denied' } })
    enqueue({ data: [], error: null })
    await expect(detectExplainingVoucherSet(supabase as never, { ...baseArgs, transactionAmount: 1000 })).rejects.toThrow('permission denied')
  })

  it('throws when the ledger scan fails', async () => {
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(detectExplainingVoucherSet(supabase as never, { ...baseArgs, transactionAmount: 1000 })).rejects.toThrow('boom')
  })
})

describe('detectExplainingVoucherSetForTransaction', () => {
  beforeEach(() => {
    reset()
  })

  it('returns null for a row that already carries a pointer, without scanning', async () => {
    enqueue({ data: { id: 'tx-1', date: '2026-07-31', amount: 100, currency: 'SEK', journal_entry_id: 'je-live' }, error: null })
    const callsBefore = supabase.from.mock.calls.length
    const set = await detectExplainingVoucherSetForTransaction(supabase as never, 'company-1', 'tx-1')
    expect(set).toBeNull()
    expect(supabase.from.mock.calls.length - callsBefore).toBe(1)
  })

  it('throws when the cash-account lookup errors, instead of widening the scan or answering "no set"', async () => {
    // The caller's detection-failure path runs (guardAlreadyExplained:
    // onDetectError, and a force it cannot re-verify is refused).
    const callsBefore = supabase.from.mock.calls.length
    enqueue({ data: { id: 'tx-1', date: '2026-07-31', amount: 100, currency: 'SEK', cash_account_id: 'ca-1', journal_entry_id: null }, error: null })
    enqueue({ data: null, error: { message: 'boom' } })
    await expect(detectExplainingVoucherSetForTransaction(supabase as never, 'company-1', 'tx-1')).rejects.toThrow(
      'cash account lookup failed',
    )
    expect(supabase.from.mock.calls.length - callsBefore).toBe(2)
  })

  it('resolves the settlement account from the cash account before scanning', async () => {
    const callsBefore = supabase.from.mock.calls.length
    enqueue({ data: { id: 'tx-1', date: '2026-07-31', amount: 100, currency: 'SEK', cash_account_id: 'ca-1', journal_entry_id: null }, error: null })
    enqueue({ data: { ledger_account: '1940' }, error: null })
    // entries page: nothing on the account, scan ends.
    enqueue({ data: [], error: null })
    const set = await detectExplainingVoucherSetForTransaction(supabase as never, 'company-1', 'tx-1')
    expect(set).toBeNull()
    const tables = supabase.from.mock.calls.slice(callsBefore).map((c) => c[0])
    expect(tables).toEqual(['transactions', 'cash_accounts', 'journal_entries'])
  })
})

/**
 * The 1:1 detector compares the bank row only with vouchers on the account
 * the money landed on (agent feedback seq 965009): a Stripe charge on 1686
 * was refused as a duplicate of a 1930 voucher with another date, customer
 * and invoice, because every 1910-1949 debit of the same amount counted.
 *
 * A small filtering stand-in, so the account filter is exercised against
 * rows rather than asserted as a query shape.
 */
describe('detectDuplicatePaymentVoucher: scoped to the row\'s settlement account', () => {
  type Row = Record<string, unknown>

  function db(tables: Record<string, Row[]>, failing: string[] = []) {
    const from = vi.fn((table: string) => {
      const preds: ((r: Row) => boolean)[] = []
      let range: [number, number] | null = null
      let single = false
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (c: string, v: unknown) => (preds.push((r) => r[c] === v), chain),
        gte: (c: string, v: unknown) => (preds.push((r) => String(r[c]) >= String(v)), chain),
        lte: (c: string, v: unknown) => (preds.push((r) => String(r[c]) <= String(v)), chain),
        gt: (c: string, v: unknown) => (preds.push((r) => Number(r[c]) > Number(v)), chain),
        in: (c: string, vs: unknown[]) => (preds.push((r) => vs.includes(r[c])), chain),
        order: () => chain,
        range: (a: number, b: number) => ((range = [a, b]), chain),
        maybeSingle: () => ((single = true), chain),
        then: (resolve: (v: unknown) => void) => {
          if (failing.includes(table)) return resolve({ data: null, error: { message: 'boom' } })
          let rows = (tables[table] ?? []).filter((r) => preds.every((p) => p(r)))
          if (range) rows = rows.slice(range[0], range[1] + 1)
          resolve({ data: single ? (rows[0] ?? null) : rows, error: null })
        },
      }
      return chain
    })
    return { from }
  }

  function entry(id: string, date: string) {
    return {
      id, company_id: 'company-1', status: 'posted', entry_date: date, description: `Voucher ${id}`,
      voucher_series: 'A', voucher_number: 1, source_type: 'manual',
    }
  }

  const tables = (lines: Row[], entries: Row[]) => ({
    journal_entries: entries,
    journal_entry_lines: lines,
    cash_accounts: [
      { id: 'ca-stripe', company_id: 'company-1', ledger_account: '1686' },
      { id: 'ca-bank', company_id: 'company-1', ledger_account: '1930' },
    ],
    invoice_payments: [],
    transactions: [],
  })

  const args = {
    companyId: 'company-1',
    transactionId: 'tx-1',
    transactionDate: '2026-10-03',
    transactionAmount: 1250,
    transactionCurrency: 'SEK',
  }

  it('a 1686 row is not a duplicate of a 1930 debit of the same amount', async () => {
    const supabase = db(tables(
      [{ id: 'l-1', journal_entry_id: 'je-bank', account_number: '1930', debit_amount: 1250 }],
      [entry('je-bank', '2026-09-30')],
    ))
    const result = await detectDuplicatePaymentVoucher(supabase as never, { ...args, cashAccountId: 'ca-stripe' })
    expect(result).toBeNull()
  })

  it('a 1686 debit of the same amount is a candidate for the 1686 row', async () => {
    const supabase = db(tables(
      [
        { id: 'l-1', journal_entry_id: 'je-bank', account_number: '1930', debit_amount: 1250 },
        { id: 'l-2', journal_entry_id: 'je-psp', account_number: '1686', debit_amount: 1250 },
      ],
      [entry('je-bank', '2026-09-30'), entry('je-psp', '2026-10-03')],
    ))
    const result = await detectDuplicatePaymentVoucher(supabase as never, { ...args, cashAccountId: 'ca-stripe' })
    expect(result).toMatchObject({ journal_entry_id: 'je-psp', bank_account_number: '1686', reason: 'exact_amount_same_date' })
  })

  it('an explicit bankAccountNumber scopes the scan without a lookup', async () => {
    const supabase = db(tables(
      [{ id: 'l-1', journal_entry_id: 'je-bank', account_number: '1930', debit_amount: 1250 }],
      [entry('je-bank', '2026-09-30')],
    ))
    expect(await detectDuplicatePaymentVoucher(supabase as never, { ...args, bankAccountNumber: '1686' })).toBeNull()
    expect(supabase.from.mock.calls.map((c) => c[0])).not.toContain('cash_accounts')
  })

  it('a row without a cash account keeps the whole 19xx range', async () => {
    const supabase = db(tables(
      [
        { id: 'l-1', journal_entry_id: 'je-bank', account_number: '1930', debit_amount: 1250 },
        // A clearing account is outside the legacy range.
        { id: 'l-2', journal_entry_id: 'je-psp', account_number: '1686', debit_amount: 1250 },
      ],
      [entry('je-bank', '2026-09-30'), entry('je-psp', '2026-10-03')],
    ))
    const result = await detectDuplicatePaymentVoucher(supabase as never, { ...args, cashAccountId: null })
    expect(result).toMatchObject({ journal_entry_id: 'je-bank', bank_account_number: '1930' })
    expect(supabase.from.mock.calls.map((c) => c[0])).not.toContain('cash_accounts')
  })

  it('throws when the cash-account lookup fails, instead of widening the scan or answering "no duplicate"', async () => {
    const supabase = db(
      tables(
        [{ id: 'l-1', journal_entry_id: 'je-bank', account_number: '1930', debit_amount: 1250 }],
        [entry('je-bank', '2026-10-03')],
      ),
      ['cash_accounts'],
    )
    await expect(detectDuplicatePaymentVoucher(supabase as never, { ...args, cashAccountId: 'ca-stripe' })).rejects.toThrow(
      'cash account lookup failed',
    )
    expect(supabase.from.mock.calls.map((c) => c[0])).not.toContain('journal_entries')
  })
})
