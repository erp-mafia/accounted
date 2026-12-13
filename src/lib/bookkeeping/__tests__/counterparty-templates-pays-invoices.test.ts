/**
 * paysLearnedInvoices: a bank booking on 2440 or 1510 of a counterpart learned
 * from its invoices' own verifikat teaches nothing. Learned, D 2440 / K 1930
 * replaced D 5410 / K 2440, which is where the Inkorg reads the cost account.
 */
import { describe, expect, it } from 'vitest'
import { paysLearnedInvoices } from '../counterparty-templates'
import { createQueuedMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import type { CategorizationTemplate } from '@/types'

const row = makeTransaction({ id: 'tx-1', amount: -1250, description: 'Zqxw Vrpt', original_description: 'Zqxw Vrpt', merchant_name: 'Zqxw Vrpt' })

async function pays(account: string, template: Partial<CategorizationTemplate> | null): Promise<boolean> {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({
    data: template ? [makeCategorizationTemplate({ counterparty_name: 'zqxw vrpt', counterparty_aliases: [], ...template })] : [],
    error: null,
  })
  return paysLearnedInvoices(supabase as never, 'company-1', row, account)
}

describe('paysLearnedInvoices', () => {
  it('is true on the ledger the counterpart\'s invoices are booked on', async () => {
    expect(await pays('2440', { debit_account: '5410', credit_account: '2440' })).toBe(true)
    expect(await pays('1510', { debit_account: '1510', credit_account: '3001' })).toBe(true)
  })

  it('is false for another ledger, a counterpart learned from its payments, and one never seen', async () => {
    expect(await pays('1510', { debit_account: '5410', credit_account: '2440' })).toBe(false)
    expect(await pays('2440', { debit_account: '2440', credit_account: '1930' })).toBe(false)
    expect(await pays('2440', { debit_account: '5410', credit_account: '1930' })).toBe(false)
    expect(await pays('2440', null)).toBe(false)
  })

  it('a failed read teaches nothing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'read failed' } })
    expect(await paysLearnedInvoices(supabase as never, 'company-1', row, '2440')).toBe(true)
  })
})
