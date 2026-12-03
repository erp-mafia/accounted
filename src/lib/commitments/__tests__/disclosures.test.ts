import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { printedNoteTexts } from '../disclosures'

const COMPANY = 'company-1'
const DAY = '2026-11-30'
const registers = { securities_pledged: 'Företagsinteckningar 1 000 000 kr', contingent_liabilities: null }

function client(tables: Parameters<typeof createTableMockSupabase>[0]) {
  return createTableMockSupabase(tables).supabase as unknown as SupabaseClient
}

describe('printedNoteTexts: the notes as the årsredovisning prints them', () => {
  it('puts the text written in the årsredovisning before the register, and says so', async () => {
    const supabase = client({
      fiscal_periods: { data: [{ id: 'fp-2026' }] },
      arsredovisning_narratives: { data: { securities_pledged: 'Företagsinteckningar 2 000 000 kr enligt banken', contingent_liabilities: '  ' } },
    })
    expect(await printedNoteTexts(supabase, COMPANY, registers, DAY)).toEqual({
      securities_pledged: 'Företagsinteckningar 2 000 000 kr enligt banken',
      contingent_liabilities: null,
      source: { securities_pledged: 'manual', contingent_liabilities: null },
    })
  })

  it('prints the register when the årsredovisning has no text of its own', async () => {
    const supabase = client({ fiscal_periods: { data: [{ id: 'fp-2026' }] }, arsredovisning_narratives: { data: null } })
    expect(await printedNoteTexts(supabase, COMPANY, registers, DAY)).toEqual({
      securities_pledged: 'Företagsinteckningar 1 000 000 kr',
      contingent_liabilities: null,
      source: { securities_pledged: 'register', contingent_liabilities: null },
    })
  })

  it('falls back to the register without a fiscal year on the day or when the narrative cannot be read', async () => {
    const none = client({ fiscal_periods: { data: [] } })
    expect((await printedNoteTexts(none, COMPANY, registers, DAY)).source.securities_pledged).toBe('register')
    const broken = client({ fiscal_periods: { data: null, error: { message: 'boom' } } })
    expect((await printedNoteTexts(broken, COMPANY, registers, DAY)).securities_pledged).toBe('Företagsinteckningar 1 000 000 kr')
  })
})
