import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { invoiceCreditedInFull } from '../active-credit-note'

const INVOICE = { id: 'inv-1', total: 1250 }

describe('invoiceCreditedInFull', () => {
  it('asks for the credit notes of this invoice in this company', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [{ status: 'cancelled', creation_complete: true, total: -1250 }, { status: 'draft', creation_complete: true, total: -1250 }] })

    expect(await invoiceCreditedInFull(supabase as unknown as SupabaseClient, 'company-1', INVOICE)).toBe(true)
    expect(findCalls('invoices', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['credited_invoice_id', 'inv-1'],
    ])
  })

  it('counts a draft, and neither a cancelled one nor one that was never finished', async () => {
    const answer = async (rows: Array<{ status: string; creation_complete?: boolean; total?: number }>) => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: rows })
      return invoiceCreditedInFull(supabase as unknown as SupabaseClient, 'company-1', INVOICE)
    }
    expect(await answer([{ status: 'draft', creation_complete: true, total: -1250 }])).toBe(true)
    expect(await answer([{ status: 'cancelled', creation_complete: true, total: -1250 }])).toBe(false)
    expect(await answer([{ status: 'draft', creation_complete: false, total: -1250 }])).toBe(false)
  })

  it('answers false for a partial credit, and true once a second one covers the rest', async () => {
    const answer = async (rows: Array<{ status: string; creation_complete?: boolean; total?: number }>) => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: rows })
      return invoiceCreditedInFull(supabase as unknown as SupabaseClient, 'company-1', INVOICE)
    }
    expect(await answer([{ status: 'sent', creation_complete: true, total: -500 }])).toBe(false)
    expect(await answer([
      { status: 'sent', creation_complete: true, total: -500 },
      { status: 'sent', creation_complete: true, total: -750 },
    ])).toBe(true)
  })

  it('answers false without one', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    expect(await invoiceCreditedInFull(supabase as unknown as SupabaseClient, 'company-1', INVOICE)).toBe(false)
  })

  it('throws on a failed read: an unread credit note is not an absent one', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'statement timeout', code: '57014' } })
    await expect(invoiceCreditedInFull(supabase as unknown as SupabaseClient, 'company-1', INVOICE)).rejects.toMatchObject({ code: '57014' })
  })
})
