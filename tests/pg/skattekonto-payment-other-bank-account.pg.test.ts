import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { findDirectLedgerHolders } from '@/extensions/general/skatteverket/lib/skattekonto-direct'
import { detectSkattekontoPaymentDouble } from '@/lib/transactions/skattekonto-payment-double'
import { insertCashAccount, insertPostedJournalEntry, insertTransaction, seedCompany } from './fixtures'
import { createPgRest } from './postgrest-over-pg'

/**
 * A payment to Skatteverket booked twice, on two of the company's bank
 * accounts: once from the skattekonto (on the primary account) and once from
 * the bank row or an import (on the account the money left). Both guards read
 * the ledger through PostgREST filters a mock cannot judge (an `or` over an
 * account list and a range), so both run here against real rows, in both
 * orders.
 */

type Owner = Awaited<ReturnType<typeof seedCompany>>

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

function serviceClient(): { supabase: SupabaseClient; unsupported: string[] } {
  const rest = createPgRest({ role: 'service_role' })
  const supabase = createClient('http://pg-real.invalid', 'pg-real-service', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: rest.fetch },
    realtime: { transport: UnusedRealtimeTransport as never },
  })
  return { supabase, unsupported: rest.unsupported }
}

/** Debit one account and credit another, both by the amount. */
const book = (owner: Owner, voucherNumber: number, entryDate: string, debit: string, credit: string, amount: number) =>
  insertPostedJournalEntry({
    ...owner,
    voucherNumber,
    entryDate,
    lines: [
      { accountNumber: debit, debitAmount: amount, creditAmount: 0 },
      { accountNumber: credit, debitAmount: 0, creditAmount: amount },
    ],
  })

describe('a payment to Skatteverket on another of the company\'s bank accounts', () => {
  it('booked from the skattekonto second: the payment already in the books is found on any bank account', async () => {
    const owner = await seedCompany()
    const imported = await book(owner, 1, '2026-03-12', '2012', '1933', 1587)
    await book(owner, 2, '2026-03-12', '5010', '1933', 1587) // rent of the same amount
    await book(owner, 3, '2026-03-10', '1933', '1940', 1587) // a transfer
    const other = await book(owner, 4, '2026-03-20', '2510', '1940', 920)
    const { supabase, unsupported } = serviceClient()

    const holders = await findDirectLedgerHolders(
      supabase,
      owner.companyId,
      [
        { id: 'in', transaktionsdatum: '2026-03-13', counter: { account: '1930', net: -1587 } },
        { id: 'in-2', transaktionsdatum: '2026-03-21', counter: { account: '1930', net: -920 } },
        { id: 'none', transaktionsdatum: '2026-03-13', counter: { account: '1930', net: -1588 } },
        { id: 'next-month', transaktionsdatum: '2026-04-13', counter: { account: '1930', net: -1587 } },
      ],
      '1630',
    )

    expect(unsupported).toEqual([])
    expect(holders.get('in')?.map((h) => h.journal_entry_id)).toEqual([imported])
    expect(holders.get('in-2')?.map((h) => h.journal_entry_id)).toEqual([other])
    expect(holders.get('none')).toEqual([])
    expect(holders.get('next-month')).toEqual([])
  })

  it('booked from the bank row second: warned until the first verifikat has a bank row of its own', async () => {
    const owner = await seedCompany()
    const fromSkattekonto = await book(owner, 1, '2026-06-12', '1630', '1935', 3043)
    await book(owner, 2, '2026-06-12', '2440', '1935', 3043) // a supplier paid the same amount
    const account = await insertCashAccount({ companyId: owner.companyId, ledgerAccount: '1935' })
    const { supabase, unsupported } = serviceClient()
    const target = {
      id: '00000000-0000-4000-8000-000000000001',
      date: '2026-06-11',
      amount: -3043,
      currency: 'SEK',
      cash_account_id: null,
      counter_lines: [
        { account_number: '1630', net: 3043 },
        { account_number: '1930', net: -3043 },
      ],
    } as never
    const found = () => detectSkattekontoPaymentDouble(supabase, owner.companyId, target)

    expect(await found()).toMatchObject({ journal_entry_id: fromSkattekonto, amount: 3043, skattekonto: { paid_from: '1935' } })

    await insertTransaction({
      companyId: owner.companyId,
      userId: owner.userId,
      amount: -3043,
      date: '2026-06-11',
      cashAccountId: account,
      journalEntryId: fromSkattekonto,
    })
    expect(await found()).toBeNull()
    expect(unsupported).toEqual([])
  })
})
