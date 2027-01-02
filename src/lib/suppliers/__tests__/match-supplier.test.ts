import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase } from '@/tests/helpers'
import {
  activeSupplierWithOrgNumber,
  findSupplierByIdentity,
  matchSupplierByIdentity,
  matchSupplierId,
  supplierIdentityFrom,
  vatNumberKey,
  vatNumbersMatch,
} from '../match-supplier'

/**
 * Minimal suppliers-table stub. The matcher issues two shapes of query and
 * they are distinguishable by terminator: the name lookup ends in
 * maybeSingle(); the org_number and vat_number scans go through
 * fetchAllRows, end in range(), and are told apart by the `.not(column)`
 * filter that precedes them.
 */
function makeSupabase(rows: {
  byName?: { id: string } | null
  withOrgNumber?: { id: string; org_number: string | null }[]
  withVatNumber?: { id: string; vat_number: string | null }[]
  orgScanError?: { message: string }
  vatScanError?: { message: string }
}) {
  const calls: { column: string; value: unknown }[] = []

  const chain = (): Record<string, unknown> => {
    const self: Record<string, unknown> = {}
    let scanColumn: string | null = null
    self.select = () => self
    self.eq = (column: string, value: unknown) => {
      if (column !== 'company_id') calls.push({ column, value })
      return self
    }
    self.ilike = (column: string, value: unknown) => {
      calls.push({ column: `ilike:${column}`, value })
      return self
    }
    self.not = (column: string) => {
      scanColumn = column
      calls.push({ column: `scan:${column}`, value: null })
      return self
    }
    self.is = (column: string, value: unknown) => {
      calls.push({ column: `is:${column}`, value })
      return self
    }
    self.order = () => self
    self.limit = () => self
    self.maybeSingle = () => Promise.resolve({ data: rows.byName ?? null, error: null })
    self.range = () => {
      if (scanColumn === 'org_number') {
        return Promise.resolve(
          rows.orgScanError
            ? { data: null, error: rows.orgScanError }
            : { data: rows.withOrgNumber ?? [], error: null },
        )
      }
      return Promise.resolve(
        rows.vatScanError
          ? { data: null, error: rows.vatScanError }
          : { data: rows.withVatNumber ?? [], error: null },
      )
    }
    return self
  }

  return {
    supabase: { from: () => chain() } as unknown as SupabaseClient,
    calls,
  }
}

describe('vatNumberKey', () => {
  it('strips formatting and uppercases', () => {
    expect(vatNumberKey('se 556012-5790 01')).toBe('SE556012579001')
    expect(vatNumberKey('IE6364992H')).toBe('IE6364992H')
  })

  it('rejects values too short to identify anything', () => {
    expect(vatNumberKey('SE')).toBeNull()
    expect(vatNumberKey('-')).toBeNull()
    expect(vatNumberKey('')).toBeNull()
    expect(vatNumberKey(null)).toBeNull()
    expect(vatNumberKey(undefined)).toBeNull()
  })
})

describe('vatNumbersMatch', () => {
  it('matches across formatting variants', () => {
    expect(vatNumbersMatch('IE 6364992 H', 'ie6364992h')).toBe(true)
  })

  it('matches when only one side carries the country prefix', () => {
    expect(vatNumbersMatch('SE556012579001', '556012579001')).toBe(true)
    expect(vatNumbersMatch('556012579001', 'SE556012579001')).toBe(true)
  })

  it('keeps different countries distinct', () => {
    expect(vatNumbersMatch('IE6364992H', 'SE6364992H')).toBe(false)
  })

  it('never matches on a missing value', () => {
    expect(vatNumbersMatch(null, 'IE6364992H')).toBe(false)
    expect(vatNumbersMatch('IE6364992H', null)).toBe(false)
    expect(vatNumbersMatch(null, null)).toBe(false)
  })
})

describe('supplierIdentityFrom', () => {
  it('reads the extraction schema shape', () => {
    expect(
      supplierIdentityFrom({
        name: 'Adobe Systems Software Ireland Ltd',
        orgNumber: null,
        vatNumber: 'IE6364992H',
      }),
    ).toEqual({
      name: 'Adobe Systems Software Ireland Ltd',
      orgNumber: null,
      vatNumber: 'IE6364992H',
    })
  })

  it('accepts the legacy organizationNumber spelling', () => {
    expect(supplierIdentityFrom({ organizationNumber: '5566778899' }).orgNumber).toBe('5566778899')
  })

  it('treats blank strings and non-strings as absent', () => {
    expect(supplierIdentityFrom({ name: '  ', vatNumber: 42 })).toEqual({
      name: null,
      orgNumber: null,
      vatNumber: null,
    })
    expect(supplierIdentityFrom(null)).toEqual({ name: null, orgNumber: null, vatNumber: null })
  })
})

describe('matchSupplierByIdentity', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('prefers org_number over everything else', async () => {
    const { supabase } = makeSupabase({
      withOrgNumber: [{ id: 'by-org', org_number: '5566778899' }],
      withVatNumber: [{ id: 'by-vat', vat_number: 'SE556012579001' }],
      byName: { id: 'by-name' },
    })
    const match = await matchSupplierByIdentity(supabase, 'company-1', {
      orgNumber: '5566778899',
      vatNumber: 'SE556012579001',
      name: 'Acme AB',
    })
    expect(match).toEqual({ supplierId: 'by-org', matchedOn: 'org_number' })
  })

  // #2391: the form stores 556677-8899, the extractor emits 5566778899.
  it('matches org_number across every spelling of the same identity', async () => {
    const register = [
      { id: 'hyphen', org_number: '556677-8899' },
      { id: 'other', org_number: '5560125790' },
      { id: 'twelve', org_number: '198001011231' },
    ]
    const cases: [string, string][] = [
      ['5566778899', 'hyphen'],
      ['556677-8899', 'hyphen'],
      ['165566778899', 'hyphen'],
      ['16556677-8899', 'hyphen'],
      ['556677 8899', 'hyphen'],
      ['800101-1231', 'twelve'],
      ['8001011231', 'twelve'],
    ]
    for (const [extracted, expected] of cases) {
      const { supabase, calls } = makeSupabase({ withOrgNumber: register, byName: { id: 'by-name' } })
      const match = await matchSupplierByIdentity(supabase, 'company-1', {
        orgNumber: extracted,
        name: 'A brand name that is not the registered one',
      })
      expect(match, extracted).toEqual({ supplierId: expected, matchedOn: 'org_number' })
      expect(calls.some((c) => c.column === 'ilike:name'), extracted).toBe(false)
    }
  })

  it('scans live suppliers only', async () => {
    const { supabase, calls } = makeSupabase({
      withOrgNumber: [{ id: 'live', org_number: '5566778899' }],
    })
    await matchSupplierByIdentity(supabase, 'company-1', { orgNumber: '556677-8899' })
    expect(calls).toContainEqual({ column: 'is:archived_at', value: null })
  })

  it('does not treat a VAT number or a foreign number as a Swedish org number', async () => {
    // 556677889901 is orgnr + 01; its last 10 digits are somebody else.
    const { supabase } = makeSupabase({
      withOrgNumber: [
        { id: 'wrong', org_number: '6677889901' },
        { id: 'swedish', org_number: '0123456789' },
      ],
    })
    for (const value of ['SE556677889901', '556677889901', 'BE0123456789']) {
      const match = await matchSupplierByIdentity(supabase, 'company-1', { orgNumber: value })
      expect(match, value).toBeNull()
    }
  })

  it('never matches junk in the register against a real org number', async () => {
    const { supabase } = makeSupabase({
      withOrgNumber: [
        { id: 'junk', org_number: '12345' },
        { id: 'foreign', org_number: 'DK12345678' },
      ],
      byName: null,
    })
    const match = await matchSupplierByIdentity(supabase, 'company-1', { orgNumber: '5566778899' })
    expect(match).toBeNull()
  })

  it('compares a foreign number by its letters and digits, and keeps two countries apart', async () => {
    const { supabase } = makeSupabase({
      withOrgNumber: [
        { id: 'norwegian', org_number: 'NO12345678' },
        { id: 'danish', org_number: 'DK 12 34 56 78' },
      ],
    })
    const match = await matchSupplierByIdentity(supabase, 'company-1', { orgNumber: 'DK12345678' })
    expect(match).toEqual({ supplierId: 'danish', matchedOn: 'org_number' })
  })

  it('falls through to vat_number and name when the org_number scan fails', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { supabase } = makeSupabase({
      orgScanError: { message: 'connection reset' },
      withVatNumber: [{ id: 'by-vat', vat_number: 'SE556677889901' }],
    })
    const match = await matchSupplierByIdentity(supabase, 'company-1', {
      orgNumber: '5566778899',
      vatNumber: 'SE556677889901',
    })
    expect(match).toEqual({ supplierId: 'by-vat', matchedOn: 'vat_number' })
    consoleSpy.mockRestore()
  })

  it('falls back to vat_number when there is no org number: the Adobe case', async () => {
    const { supabase } = makeSupabase({
      withVatNumber: [
        { id: 'other', vat_number: 'DE123456789' },
        { id: 'adobe', vat_number: 'IE6364992H' },
      ],
      byName: null,
    })
    const match = await matchSupplierByIdentity(supabase, 'company-1', {
      orgNumber: null,
      vatNumber: 'IE6364992H',
      name: 'Adobe Systems Software Ireland Ltd',
    })
    expect(match).toEqual({ supplierId: 'adobe', matchedOn: 'vat_number' })
  })

  it('falls through to name when no identifier matches', async () => {
    const { supabase, calls } = makeSupabase({
      withVatNumber: [{ id: 'other', vat_number: 'DE123456789' }],
      byName: { id: 'by-name' },
    })
    const match = await matchSupplierByIdentity(supabase, 'company-1', {
      orgNumber: null,
      vatNumber: 'IE6364992H',
      name: 'Adobe Systems Software Ireland Ltd',
    })
    expect(match).toEqual({ supplierId: 'by-name', matchedOn: 'name' })
    expect(calls.some((c) => c.column === 'ilike:name')).toBe(true)
  })

  it('escapes LIKE metacharacters in the name lookup', async () => {
    const { supabase, calls } = makeSupabase({ byName: { id: 'by-name' } })
    await matchSupplierByIdentity(supabase, 'company-1', { name: '100 % Solutions_AB' })
    const nameCall = calls.find((c) => c.column === 'ilike:name')
    expect(nameCall?.value).toBe('100 \\% Solutions\\_AB')
  })

  it('returns null when nothing matches', async () => {
    const { supabase } = makeSupabase({ withVatNumber: [], byName: null })
    const match = await matchSupplierByIdentity(supabase, 'company-1', {
      orgNumber: null,
      vatNumber: 'IE6364992H',
      name: 'Unknown Ltd',
    })
    expect(match).toBeNull()
  })

  it('skips lookups entirely for an empty identity', async () => {
    const { supabase, calls } = makeSupabase({})
    const match = await matchSupplierByIdentity(supabase, 'company-1', {
      orgNumber: null,
      vatNumber: null,
      name: null,
    })
    expect(match).toBeNull()
    expect(calls).toEqual([])
  })

  it('falls through to name when the vat_number scan fails', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { supabase } = makeSupabase({
      vatScanError: { message: 'connection reset' },
      byName: { id: 'by-name' },
    })
    const match = await matchSupplierByIdentity(supabase, 'company-1', {
      vatNumber: 'IE6364992H',
      name: 'Adobe Systems Software Ireland Ltd',
    })
    expect(match).toEqual({ supplierId: 'by-name', matchedOn: 'name' })
    consoleSpy.mockRestore()
  })
})

describe('only an active card is a match', () => {
  const identity = { orgNumber: 'DK12345678', vatNumber: 'SE556677889901', name: 'Testbrand AB' }
  const card = (id: string, over: Record<string, unknown>) => ({
    id,
    company_id: 'company-1',
    name: 'Another name',
    org_number: null,
    vat_number: null,
    archived_at: null,
    ...over,
  })
  const match = (rows: Record<string, unknown>[], asked: Parameters<typeof matchSupplierByIdentity>[2]) =>
    matchSupplierByIdentity(createRowsMockSupabase({ suppliers: rows }).supabase as never, 'company-1', asked)

  it.each([
    ['org_number', { orgNumber: identity.orgNumber }, { org_number: 'DK12345678' }],
    ['vat_number', { vatNumber: identity.vatNumber }, { vat_number: 'SE556677889901' }],
    ['name', { name: identity.name }, { name: 'Testbrand AB' }],
  ] as const)('skips an archived card on %s and takes the active one beside it', async (matchedOn, asked, holds) => {
    const archived = card('a-archived', { ...holds, archived_at: '2026-12-01T10:00:00Z' })
    expect(await match([archived], asked)).toBeNull()
    expect(await match([archived, card('b-active', holds)], asked)).toEqual({ supplierId: 'b-active', matchedOn })
  })
})

describe('activeSupplierWithOrgNumber', () => {
  const rows = [
    { id: 'a', company_id: 'company-2', name: 'Another company', org_number: '5566778899', archived_at: null },
    { id: 'b', company_id: 'company-1', name: 'Archived', org_number: '5566778899', archived_at: '2026-12-01T10:00:00Z' },
    { id: 'c', company_id: 'company-1', name: 'Testbrand AB', org_number: '556677-8899', archived_at: null },
    { id: 'd', company_id: 'company-1', name: 'Testbrand AB Norr', org_number: '5566778899', archived_at: null },
  ]

  it('names the first active card of the company that holds the number, however it is written', async () => {
    for (const typed of ['5566778899', '556677-8899', '165566778899']) {
      const { supabase } = createRowsMockSupabase({ suppliers: rows })
      expect(await activeSupplierWithOrgNumber(supabase as never, 'company-1', typed), typed).toEqual({ id: 'c', name: 'Testbrand AB' })
    }
  })

  it('asks nothing for a value that is no number, and throws when the register cannot be read', async () => {
    const { supabase, tables } = createRowsMockSupabase({ suppliers: rows })
    for (const typed of [null, undefined, '', ' - ']) {
      expect(await activeSupplierWithOrgNumber(supabase as never, 'company-1', typed)).toBeNull()
    }
    expect(tables()).toEqual([])
    const { supabase: failing } = makeSupabase({ orgScanError: { message: 'connection reset' } })
    await expect(activeSupplierWithOrgNumber(failing, 'company-1', '5566778899')).rejects.toThrow('connection reset')
  })

  it('takes no placeholder for a number: two cards with "N/A" are not one supplier', async () => {
    const card = { id: 'e', company_id: 'company-1', name: 'Elnät AB', org_number: 'N/A', archived_at: null }
    for (const typed of ['N/A', 'n/a', 'na']) {
      const { supabase } = createRowsMockSupabase({ suppliers: [card] })
      expect(await activeSupplierWithOrgNumber(supabase as never, 'company-1', typed), typed).toBeNull()
      expect(findSupplierByIdentity([card], { orgNumber: typed }), typed).toBeUndefined()
    }
  })
})

describe('findSupplierByIdentity: the same order over cards already read', () => {
  const cards = [
    { id: 'd', name: 'Testbrand AB', org_number: null, vat_number: null },
    { id: 'c', name: 'Elnät AB', org_number: '556677-8899', vat_number: null },
    { id: 'b', name: 'Elnät AB', org_number: '5566778899', vat_number: null },
    { id: 'a', name: 'Adobe', org_number: null, vat_number: 'IE6364992H' },
  ]

  it('takes the org number first, then the VAT number, then the name', () => {
    const identity = { orgNumber: '5566778899', vatNumber: 'IE 6364992 H', name: 'testbrand ab ' }
    expect(findSupplierByIdentity(cards, identity)?.id).toBe('b')
    expect(findSupplierByIdentity(cards, { ...identity, orgNumber: null })?.id).toBe('a')
    expect(findSupplierByIdentity(cards, { name: identity.name })?.id).toBe('d')
    // A number no card holds does not stop the next key from answering.
    expect(findSupplierByIdentity(cards, { ...identity, orgNumber: '5560125790', vatNumber: null })?.id).toBe('d')
  })

  it('finds nothing for an empty identity, a name only part of a card has, or an empty register', () => {
    expect(findSupplierByIdentity(cards, {})).toBeUndefined()
    expect(findSupplierByIdentity(cards, { orgNumber: '', vatNumber: null, name: ' ' })).toBeUndefined()
    expect(findSupplierByIdentity(cards, { name: 'Testbrand' })).toBeUndefined()
    expect(findSupplierByIdentity([], { name: 'Testbrand AB' })).toBeUndefined()
  })

  it('names the card that the database lookup names for the same numbers, hit or miss', async () => {
    const rows = cards.map((card) => ({ ...card, company_id: 'company-1', archived_at: null }))
    for (const [identity, expected] of [
      [{ orgNumber: '556677-8899', vatNumber: 'IE6364992H' }, 'b'],
      [{ orgNumber: '5560125790', vatNumber: 'IE6364992H' }, 'a'],
      [{ orgNumber: '5560125790', vatNumber: '6364992H' }, 'a'],
      [{ orgNumber: '5560125790', vatNumber: 'DK12345678' }, null],
      [{ orgNumber: 'N/A', vatNumber: 'VAT' }, null],
      [{}, null],
    ] as const) {
      const { supabase } = createRowsMockSupabase({ suppliers: rows })
      const stored = await matchSupplierByIdentity(supabase as never, 'company-1', identity)
      expect(stored?.supplierId ?? null, JSON.stringify(identity)).toBe(expected)
      expect(findSupplierByIdentity(cards, identity)?.id ?? null, JSON.stringify(identity)).toBe(expected)
    }
  })
})

describe('matchSupplierId', () => {
  it('returns just the id', async () => {
    const { supabase } = makeSupabase({ withOrgNumber: [{ id: 'by-org', org_number: '556677-8899' }] })
    await expect(
      matchSupplierId(supabase, 'company-1', { orgNumber: '5566778899' }),
    ).resolves.toBe('by-org')
  })

  it('returns null when unmatched', async () => {
    const { supabase } = makeSupabase({ byName: null })
    await expect(matchSupplierId(supabase, 'company-1', { name: 'Nope' })).resolves.toBeNull()
  })
})
