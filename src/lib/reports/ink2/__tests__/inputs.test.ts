import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  applyInk2InputsPatch,
  applyShareSalesPatch,
  auditedAnswer,
  Ink2InputsBodySchema,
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
  it('reads the saved values, with the basis of a confirmed one, and drops codes that are not inputs', async () => {
    const supabase = supabaseAnswering({
      data: { field_values: { '8041': true, '7658': 45_000, '9999': 5 }, confirmed_against: { '7658': '50000/0/0' } },
      error: null,
    })
    expect(await loadInk2Inputs(supabase, 'company-1', 'period-1')).toEqual({
      fieldValues: { '8041': true, '7658': 45_000 },
      confirmedAgainst: { '7658': '50000/0/0' },
      shareSales: {},
    })
  })

  it('reads the answers per share sale and drops one this version does not know', async () => {
    const supabase = supabaseAnswering({
      data: { field_values: {}, share_sales: { 'entry-1': 'kapitalplacering', 'entry-2': 'lager' } },
      error: null,
    })
    expect(await loadInk2Inputs(supabase, 'company-1', 'period-1')).toEqual({
      fieldValues: {},
      confirmedAgainst: {},
      shareSales: { 'entry-1': 'kapitalplacering' },
    })
  })

  it('still reads the older columns before a newer one is migrated (42703)', async () => {
    /** The inputs a database gives that holds only `columns`. */
    async function readWith(columns: string[]) {
      const row = { field_values: { '8041': true }, share_sales: { 'entry-1': 'annat' }, confirmed_against: { '7658': '1/0/0' } }
      let asked: string[] = []
      const chain = {
        select: vi.fn((list: string) => {
          asked = list.split(', ')
          return chain
        }),
        eq: vi.fn(() => chain),
        maybeSingle: vi.fn(async () =>
          asked.every((column) => columns.includes(column))
            ? { data: Object.fromEntries(Object.entries(row).filter(([column]) => asked.includes(column))), error: null }
            : { data: null, error: { code: '42703', message: 'column does not exist' } },
        ),
      }
      return loadInk2Inputs({ from: vi.fn(() => chain) } as unknown as SupabaseClient, 'company-1', 'period-1')
    }
    const fieldValues = { '8041': true }
    const shareSales = { 'entry-1': 'annat' }
    expect(await readWith(['field_values', 'share_sales', 'confirmed_against'])).toEqual({ fieldValues, confirmedAgainst: { '7658': '1/0/0' }, shareSales })
    expect(await readWith(['field_values', 'share_sales'])).toEqual({ fieldValues, confirmedAgainst: {}, shareSales })
    expect(await readWith(['field_values'])).toEqual({ fieldValues, confirmedAgainst: {}, shareSales: {} })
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

describe('share sale answers (INK2S 4.7)', () => {
  const ENTRY = '6F1C2A5E-8B1D-4C3E-9F20-0A1B2C3D4E5F'

  it('sets an answer under the lower-case id and clears one with null, keeping the rest', () => {
    expect(
      applyShareSalesPatch(
        { 'aa000000-0000-4000-8000-000000000001': 'naringsbetingad', 'bb000000-0000-4000-8000-000000000002': 'annat' },
        { [ENTRY]: 'kapitalplacering', 'bb000000-0000-4000-8000-000000000002': null },
      ),
    ).toEqual({
      'aa000000-0000-4000-8000-000000000001': 'naringsbetingad',
      [ENTRY.toLowerCase()]: 'kapitalplacering',
    })
  })

  it('takes answers by verifikat id in the body, alone or with field codes', () => {
    expect(Ink2InputsBodySchema.safeParse({ share_sales: { [ENTRY]: 'naringsbetingad_inom_ett_ar' } }).success).toBe(true)
    expect(Ink2InputsBodySchema.safeParse({ field_values: { '7658': 1 }, share_sales: { [ENTRY]: null } }).success).toBe(true)
  })

  it('takes the basis of an amount as a text, and never alone', () => {
    expect(Ink2InputsBodySchema.safeParse({ field_values: { '7658': 1 }, confirmed_against: { '7658': '1/0/0' } }).success).toBe(true)
    expect(Ink2InputsBodySchema.safeParse({ field_values: { '7658': 1 }, confirmed_against: { '7658': 1 } }).success).toBe(false)
    expect(Ink2InputsBodySchema.safeParse({ confirmed_against: { '7658': '1/0/0' } }).success).toBe(false)
  })

  it.each([
    ['nothing to save', {}],
    ['an answer that is not one of the five', { share_sales: { [ENTRY]: 'lager' } }],
    ['a sale that is not a verifikat id', { share_sales: { A12: 'kapitalplacering' } }],
    ['an unknown key', { share_sales: {}, answers: {} }],
  ])('refuses a body with %s', (_label, body) => {
    expect(Ink2InputsBodySchema.safeParse(body).success).toBe(false)
  })

  it('takes 4.7 e and f as whole kronor that are not negative (Numeriskt_B)', () => {
    expect(validateInk2Inputs({ '7658': 30_000, '7757': 0 })).toEqual([])
    expect(validateInk2Inputs({ '7757': -1 })).toEqual([
      { code: '7757', message: 'Fältkod 7757 tar ett belopp i hela kronor som inte är negativt.' },
    ])
  })
})
