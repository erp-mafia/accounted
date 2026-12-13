import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  applyInk2InputsPatch,
  auditedAnswer,
  EMPTY_INK2_INPUTS,
  loadInk2Inputs,
  preparedWithUppdragstagare,
  validateInk2Inputs,
  validateInk2InputsPatch,
} from '../inputs'
import { revisionSuggestion } from '../arsredovisning-upplysningar'

/**
 * What a company states for its INK2 that the books cannot show. The first
 * input is SFL 31 kap. 9 § 1: the årsbokslut or årsredovisning was prepared
 * with an uppdragstagare, INK2S 8040 (ja) or 8041 (nej), "Får ej förekomma
 * om 8041 finns med" (INK2S field table).
 */

function supabaseAnswering(result: { data: unknown; error: { code?: string; message: string } | null }) {
  const chain = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    maybeSingle: vi.fn(async () => result),
  }
  return { from: vi.fn(() => chain) } as unknown as SupabaseClient
}

describe('validateInk2Inputs', () => {
  it('takes one ticked box of the uppdragstagare pair', () => {
    expect(validateInk2Inputs({ '8040': true })).toEqual([])
    expect(validateInk2Inputs({ '8041': true })).toEqual([])
    expect(validateInk2Inputs({})).toEqual([])
  })

  it('takes the revision pair too, and refuses both of its boxes', () => {
    expect(validateInk2Inputs({ '8041': true, '8044': true })).toEqual([])
    expect(validateInk2Inputs({ '8044': true, '8045': true })).toEqual([
      { code: '8045', message: 'Fältkod 8044 och 8045 kan inte båda vara ikryssade.' },
    ])
  })

  it('takes 4.20 (8026) as whole kronor that are not negative (Numeriskt_B)', () => {
    expect(validateInk2Inputs({ '8026': 150_000 })).toEqual([])
    expect(validateInk2Inputs({ '8026': -1 })).toEqual([
      { code: '8026', message: 'Fältkod 8026 tar ett belopp i hela kronor som inte är negativt.' },
    ])
  })

  it('takes 4.21 (8022) as whole kronor of any sign, and refuses a box or öre there', () => {
    expect(validateInk2Inputs({ '8022': 12_000 })).toEqual([])
    expect(validateInk2Inputs({ '8022': -500 })).toEqual([])
    expect(validateInk2Inputs({ '8022': true })).toEqual([{ code: '8022', message: 'Fältkod 8022 tar ett belopp i hela kronor.' }])
    expect(validateInk2Inputs({ '8022': 10.5 })).toEqual([{ code: '8022', message: 'Fältkod 8022 tar ett belopp i hela kronor.' }])
  })

  it('refuses both boxes of the pair, once', () => {
    expect(validateInk2Inputs({ '8040': true, '8041': true })).toEqual([
      { code: '8041', message: 'Fältkod 8040 och 8041 kan inte båda vara ikryssade.' },
    ])
  })

  it('refuses an amount in a box and a code that is not entered here', () => {
    expect(validateInk2Inputs({ '8040': 1 })).toEqual([{ code: '8040', message: 'Fältkod 8040 är en kryssruta.' }])
    expect(validateInk2Inputs({ '7650': true })).toEqual([{ code: '7650', message: 'Fältkod 7650 fylls inte i här.' }])
  })
})

describe('applyInk2InputsPatch and validateInk2InputsPatch', () => {
  it('sets the given codes, clears a null one and keeps the rest', () => {
    expect(applyInk2InputsPatch({ '8041': true, '8045': true }, { '8040': true, '8041': null })).toEqual({ '8045': true, '8040': true })
  })

  it('checks each entry on its own: a known code, a ticked or cleared box', () => {
    expect(validateInk2InputsPatch({ '8040': true, '8041': null })).toEqual([])
    expect(validateInk2InputsPatch({ '7650': null })).toEqual([{ code: '7650', message: 'Fältkod 7650 fylls inte i här.' }])
    expect(validateInk2InputsPatch({ '8040': 1 })).toEqual([{ code: '8040', message: 'Fältkod 8040 är en kryssruta.' }])
  })
})

describe('preparedWithUppdragstagare', () => {
  it('reads ja, nej and not answered', () => {
    expect(preparedWithUppdragstagare({ fieldValues: { '8040': true } })).toBe(true)
    expect(preparedWithUppdragstagare({ fieldValues: { '8041': true } })).toBe(false)
    expect(preparedWithUppdragstagare(EMPTY_INK2_INPUTS)).toBeNull()
  })
})

describe('auditedAnswer', () => {
  it('reads ja, nej and not answered', () => {
    expect(auditedAnswer({ fieldValues: { '8044': true } })).toBe(true)
    expect(auditedAnswer({ fieldValues: { '8045': true } })).toBe(false)
    expect(auditedAnswer({ fieldValues: { '8040': true } })).toBeNull()
  })
})

describe('revisionSuggestion: the prefill from the årsredovisning data', () => {
  it.each([
    [true, true],
    [false, false],
    [null, null],
  ])('auditor_report_required %s suggests %s', async (required, suggestion) => {
    const supabase = supabaseAnswering({ data: { auditor_report_required: required }, error: null })
    expect(await revisionSuggestion(supabase, 'company-1', 'period-1')).toBe(suggestion)
  })

  it('suggests nothing without a profile, or before the table is there', async () => {
    expect(await revisionSuggestion(supabaseAnswering({ data: null, error: null }), 'company-1', 'period-1')).toBeNull()
    const missing = supabaseAnswering({ data: null, error: { code: '42P01', message: 'relation does not exist' } })
    expect(await revisionSuggestion(missing, 'company-1', 'period-1')).toBeNull()
  })
})

describe('loadInk2Inputs', () => {
  it('reads the saved values and drops codes that are not inputs', async () => {
    const supabase = supabaseAnswering({ data: { field_values: { '8041': true, '9999': 5 } }, error: null })
    expect(await loadInk2Inputs(supabase, 'company-1', 'period-1')).toEqual({ fieldValues: { '8041': true } })
  })

  it('is empty when nothing is saved', async () => {
    expect(await loadInk2Inputs(supabaseAnswering({ data: null, error: null }), 'company-1', 'period-1')).toEqual(
      EMPTY_INK2_INPUTS,
    )
  })

  it.each(['42P01', 'PGRST205'])('is empty while the table is not migrated yet (%s): the code ships first', async (code) => {
    const supabase = supabaseAnswering({ data: null, error: { code, message: 'relation does not exist' } })
    expect(await loadInk2Inputs(supabase, 'company-1', 'period-1')).toEqual(EMPTY_INK2_INPUTS)
  })

  it('throws on any other error', async () => {
    const supabase = supabaseAnswering({ data: null, error: { code: '57014', message: 'canceling statement' } })
    await expect(loadInk2Inputs(supabase, 'company-1', 'period-1')).rejects.toThrow('Failed to load INK2 inputs')
  })
})

describe('1.16 gåva (1581): whole kronor up to the 800 000 kr ceiling', () => {
  it('takes 0 to 800 000 and names the ceiling above it', async () => {
    const { validateInk2Inputs } = await import('../inputs')
    expect(validateInk2Inputs({ '1581': 0 })).toEqual([])
    expect(validateInk2Inputs({ '1581': 800_000 })).toEqual([])
    expect(validateInk2Inputs({ '1581': 800_001 })).toEqual([
      { code: '1581', message: 'Underlaget för skattereduktion för gåva får uppgå till högst 800 000 kronor för ett kalenderår.' },
    ])
    expect(validateInk2Inputs({ '1581': -1 })[0]?.message).toContain('inte är negativt')
  })
})
