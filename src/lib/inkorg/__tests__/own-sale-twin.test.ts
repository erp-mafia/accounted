import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { ownInvoiceTwinWarnings } from '../own-sale-twin'
import { reading } from './fixtures'

type Result = { data: Array<{ id: string }> | null; error: { message: string } | null }

/** A client whose invoices lookup answers per column: invoice_number or external_invoice_number. */
function client(byColumn: Partial<Record<'invoice_number' | 'external_invoice_number', Result>>) {
  const calls: Array<Record<string, unknown>> = []
  const from = vi.fn((table: string) => {
    const call: Record<string, unknown> = { table }
    calls.push(call)
    let column: 'invoice_number' | 'external_invoice_number' | null = null
    const chain = {
      select: () => chain,
      eq: (key: string, value: unknown) => {
        call[key] = value
        if (key === 'invoice_number' || key === 'external_invoice_number') column = key
        return chain
      },
      not: (key: string, op: string, value: unknown) => {
        call.not = [key, op, value]
        return chain
      },
      limit: () => Promise.resolve((column && byColumn[column]) ?? { data: [], error: null }),
    }
    return chain
  })
  return { supabase: { from } as unknown as SupabaseClient, calls }
}

const log = { warn: vi.fn() }
const own = (invoiceNumber: string | null = '553') => ({
  ...reading({ documentKind: 'other', invoice: { invoiceNumber }, totals: { total: 1250 } }),
  sellerIsOwnCompany: true,
})

describe('ownInvoiceTwinWarnings', () => {
  it('warns when the number is an invoice already in Försäljning, issued here', async () => {
    const { supabase, calls } = client({ invoice_number: { data: [{ id: 'inv-1' }], error: null } })
    const warnings = await ownInvoiceTwinWarnings(supabase, 'co-1', own(), log)
    expect(warnings).toHaveLength(1)
    expect(warnings[0].code).toBe('POSSIBLE_DUPLICATE_VOUCHER')
    expect(warnings[0].message_sv).toContain('Faktura 553 finns redan under Försäljning')
    expect(warnings[0].details).toEqual({ invoice_id: 'inv-1', invoice_number: '553' })
    expect(calls.every((call) => call.table === 'invoices' && call.company_id === 'co-1')).toBe(true)
    expect(calls[0].not).toEqual(['status', 'in', '(draft,cancelled)'])
  })

  it('warns when the number was registered as a självfaktura', async () => {
    const { supabase } = client({ external_invoice_number: { data: [{ id: 'inv-2' }], error: null } })
    const warnings = await ownInvoiceTwinWarnings(supabase, 'co-1', own(), log)
    expect(warnings.map((w) => w.details.invoice_id)).toEqual(['inv-2'])
  })

  it('says nothing when no invoice has the number', async () => {
    const { supabase } = client({})
    expect(await ownInvoiceTwinWarnings(supabase, 'co-1', own(), log)).toEqual([])
  })

  it('asks nothing for a document that is no own invoice, or has no number', async () => {
    const { supabase, calls } = client({})
    expect(await ownInvoiceTwinWarnings(supabase, 'co-1', reading({ invoice: { invoiceNumber: '553' } }), log)).toEqual([])
    expect(await ownInvoiceTwinWarnings(supabase, 'co-1', own(null), log)).toEqual([])
    expect(await ownInvoiceTwinWarnings(supabase, 'co-1', null, log)).toEqual([])
    expect(calls).toEqual([])
  })

  it('never stops a booking when the invoices cannot be read', async () => {
    const { supabase } = client({ invoice_number: { data: null, error: { message: 'boom' } } })
    expect(await ownInvoiceTwinWarnings(supabase, 'co-1', own(), log)).toEqual([])
    expect(log.warn).toHaveBeenCalled()
  })
})
