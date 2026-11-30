/**
 * The one call every staging door stores its proposal with
 * (../staged-advisories.ts): the advisories in compliance_warning, the filed
 * periods as data beside it. The note itself is ../filed-vat-note.ts's own test.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'

const note = vi.hoisted(() => ({ stagedFiledVatNote: vi.fn() }))
vi.mock('../filed-vat-note', () => note)

import { stagedAdvisories } from '../staged-advisories'

const Q3 = { tax_period: '2026-Q3', period_start: '2026-07-01', period_end: '2026-09-30', filed_on: '2026-11-11', rutor_change: { ruta48: 100 } }
const NOTE = 'Momsdeklarationen för 2026-Q3 är redan inlämnad (2026-11-11), och bokningen ändrar underlaget för den.'
const ctx = { supabase: {} as SupabaseClient, companyId: 'c-1', userId: 'u-1', log: { warn: vi.fn() } as unknown as Logger }
const op = (preview_data: Record<string, unknown>) => ({ operation_type: 'categorize_transaction', params: { transaction_id: 't-1' }, preview_data })

beforeEach(() => {
  vi.clearAllMocks()
  note.stagedFiledVatNote.mockResolvedValue(null)
})

describe('stagedAdvisories', () => {
  it('asks the note of the staged row and puts the tool\'s advisory first, the note after it, with the periods as data', async () => {
    note.stagedFiledVatNote.mockResolvedValue({ text: NOTE, periods: [Q3] })
    const staged = op({ total: 500 })

    const folded = await stagedAdvisories(ctx, staged, 'Fakturan anger ett annat konto.')

    expect(note.stagedFiledVatNote).toHaveBeenCalledWith(ctx, staged)
    expect(folded.complianceNote).toBe(`Fakturan anger ett annat konto. ${NOTE}`)
    expect(folded.preview).toEqual({ total: 500, compliance_warning: `Fakturan anger ett annat konto. ${NOTE}`, filed_vat_periods: [Q3] })
  })

  it('stores the note alone when the tool advised nothing', async () => {
    note.stagedFiledVatNote.mockResolvedValue({ text: NOTE, periods: [Q3] })

    expect((await stagedAdvisories(ctx, op({}), undefined)).preview).toEqual({ compliance_warning: NOTE, filed_vat_periods: [Q3] })
  })

  it('leaves a preview without advisories as it was: no empty warning, no periods', async () => {
    const folded = await stagedAdvisories(ctx, op({ total: 500 }), undefined)

    expect(folded.complianceNote).toBe('')
    expect(folded.preview).toEqual({ total: 500 })
  })

  it('stores the tool\'s advisory without periods when no filed declaration is touched', async () => {
    expect((await stagedAdvisories(ctx, op({}), 'Förenklad faktura.')).preview).toEqual({ compliance_warning: 'Förenklad faktura.' })
  })
})
