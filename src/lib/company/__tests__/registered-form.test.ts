import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EntityType } from '@/types'
import { readRegisteredFormNotice, registeredFormNotice } from '@/lib/company/registered-form'
import type { SupabaseClient } from '@supabase/supabase-js'

const ORG = '556677-8899'
// Skatteverket's test personnummer (tests/fixtures TEST_IDENTITIES).
const PERSONNUMMER = '19900101-2385'
// The register writes an enskild firma's number as its 16-digit registration.
const FIRM_REGISTRATION = `${PERSONNUMMER.replace('-', '')}0001`
const at = (legalEntityType: string, snapshotOrgNumber: string | null = '5566778899') => ({ legalEntityType, snapshotOrgNumber })

const SUPPORT = ' Kontakta supporten om företagsformen behöver ändras.'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('registeredFormNotice: stops the return where both forms settle it', () => {
  it.each<[string, EntityType, string]>([
    // An ideell förening files INK3, an aktiebolag or an ekonomisk förening INK2.
    ['Ideell förening', 'aktiebolag', 'ideell förening'],
    ['Ideell förening', 'ekonomisk_forening', 'ideell förening'],
    ['Aktiebolag', 'ideell_forening', 'aktiebolag'],
    ['Ekonomisk förening', 'ideell_forening', 'ekonomisk förening'],
    // An aktiebolag files INK2, an ideell förening INK3: neither an NE.
    ['Aktiebolag', 'enskild_firma', 'aktiebolag'],
    ['Ideell förening', 'enskild_firma', 'ideell förening'],
  ])('stops when the register names %s for a company set up as %s', (registered, entityType, named) => {
    const notice = registeredFormNotice(at(registered), ORG, entityType)
    expect(notice?.stops).toBe(true)
    expect(notice?.text).toContain(`Registret anger företagsformen ${named} för organisationsnumret`)
    expect(notice?.text).not.toContain('stöder inte')
    expect(notice?.text.endsWith(SUPPORT)).toBe(true)
  })

  it('stops an INK2 for a registered enskild firma, whose number the register writes as its 16-digit registration', () => {
    const notice = registeredFormNotice(at('Enskild näringsidkare', FIRM_REGISTRATION), PERSONNUMMER, 'aktiebolag')
    expect(notice?.stops).toBe(true)
    expect(notice?.text).toContain('företagsformen enskild firma')
  })

  it('names the file and the send for an INK2, the send for an INK3 and the file for an NE', () => {
    expect(registeredFormNotice(at('Ideell förening'), ORG, 'aktiebolag')).toEqual({
      stops: true,
      text:
        'Registret anger företagsformen ideell förening för organisationsnumret, men företaget är upplagt som aktiebolag i Accounted. ' +
        'Deklarationen här följer reglerna för aktiebolag, inte för ideell förening, ' +
        'så SRU-filen skapas inte och deklarationen kan inte skickas till Skatteverket. ' +
        'Kontakta supporten om företagsformen behöver ändras.',
    })
    expect(registeredFormNotice(at('Aktiebolag'), ORG, 'ideell_forening')).toEqual({
      stops: true,
      text:
        'Registret anger företagsformen aktiebolag för organisationsnumret, men företaget är upplagt som ideell förening i Accounted. ' +
        'Deklarationen här följer reglerna för ideell förening, inte för aktiebolag, så deklarationen kan inte skickas till Skatteverket. ' +
        'Kontakta supporten om företagsformen behöver ändras.',
    })
    expect(registeredFormNotice(at('Aktiebolag'), ORG, 'enskild_firma')).toEqual({
      stops: true,
      text:
        'Registret anger företagsformen aktiebolag för organisationsnumret, men företaget är upplagt som enskild firma i Accounted. ' +
        'NE-bilagan här följer reglerna för enskild firma, inte för aktiebolag, så SRU-filen kan inte laddas ner. ' +
        'Kontakta supporten om företagsformen behöver ändras.',
    })
  })

  it("says the same whatever a deployment's creation flags say: support can set a form with a profile", () => {
    const on = registeredFormNotice(at('Ideell förening'), ORG, 'aktiebolag')
    const brfOn = registeredFormNotice(at('Bostadsrättsförening'), ORG, 'ekonomisk_forening')
    vi.stubEnv('NEXT_PUBLIC_IDEELL_FORENING_ENABLED', '')
    vi.stubEnv('NEXT_PUBLIC_EKONOMISK_FORENING_ENABLED', '')
    vi.stubEnv('NEXT_PUBLIC_BOSTADSRATTSFORENING_ENABLED', '')
    expect(registeredFormNotice(at('Ideell förening'), ORG, 'aktiebolag')).toEqual(on)
    expect(registeredFormNotice(at('Bostadsrättsförening'), ORG, 'ekonomisk_forening')).toEqual(brfOn)
    vi.stubEnv('NEXT_PUBLIC_IDEELL_FORENING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_BOSTADSRATTSFORENING_ENABLED', 'true')
    expect(registeredFormNotice(at('Ideell förening'), ORG, 'aktiebolag')).toEqual(on)
    expect(registeredFormNotice(at('Bostadsrättsförening'), ORG, 'ekonomisk_forening')).toEqual(brfOn)
  })
})

describe('registeredFormNotice: only leads the warnings where the return is not read here', () => {
  it.each<[string, EntityType, string]>([
    ['Handelsbolag', 'aktiebolag', 'handelsbolag'],
    ['Kommanditbolag', 'aktiebolag', 'kommanditbolag'],
    ['Annan stiftelse', 'aktiebolag', 'stiftelse'],
    ['Samfällighet', 'ideell_forening', 'samfällighetsförening'],
    ['Handelsbolag', 'enskild_firma', 'handelsbolag'],
  ])('warns without a stop when the register names %s, a form Accounted does not book for yet', (registered, entityType, named) => {
    const notice = registeredFormNotice(at(registered), ORG, entityType)
    expect(notice?.stops).toBe(false)
    expect(notice?.text).toContain(`Accounted stöder inte ${named} ännu.`)
    // Support cannot set a form Accounted does not book for.
    expect(notice?.text).not.toContain('Kontakta supporten')
    expect(notice?.text).not.toContain('SRU-filen')
  })

  it('says the return follows the form it is set up as, as the journey told a handelsbolag going on as an aktiebolag', () => {
    expect(registeredFormNotice(at('Handelsbolag'), ORG, 'aktiebolag')).toEqual({
      stops: false,
      text:
        'Registret anger företagsformen handelsbolag för organisationsnumret, men företaget är upplagt som aktiebolag i Accounted. ' +
        'Accounted stöder inte handelsbolag ännu. Deklarationen här följer reglerna för aktiebolag, inte för handelsbolag.',
    })
    expect(registeredFormNotice(at('Handelsbolag'), ORG, 'enskild_firma')?.text).toBe(
      'Registret anger företagsformen handelsbolag för organisationsnumret, men företaget är upplagt som enskild firma i Accounted. ' +
        'Accounted stöder inte handelsbolag ännu. NE-bilagan här följer reglerna för enskild firma, inte för handelsbolag.',
    )
  })

  it('warns without a stop for a bostadsrättsförening, whose return is not built here', () => {
    expect(registeredFormNotice(at('Bostadsrättsförening'), ORG, 'ekonomisk_forening')).toEqual({
      stops: false,
      text:
        'Registret anger företagsformen bostadsrättsförening för organisationsnumret, men företaget är upplagt som ekonomisk förening i Accounted. ' +
        'Deklarationen här följer reglerna för ekonomisk förening, inte för bostadsrättsförening. ' +
        'Kontakta supporten om företagsformen behöver ändras.',
    })
    expect(registeredFormNotice(at('Bostadsrättsförening'), ORG, 'aktiebolag')?.stops).toBe(false)
  })
})

describe('registeredFormNotice: names nothing', () => {
  it.each<[string, EntityType]>([
    ['Aktiebolag', 'aktiebolag'],
    ['Publikt aktiebolag', 'aktiebolag'],
    // Both file INK2.
    ['Ekonomisk förening', 'aktiebolag'],
    ['Aktiebolag', 'ekonomisk_forening'],
    ['Ideell förening', 'ideell_forening'],
    // A form the mapping does not know names nothing.
    ['Filial', 'aktiebolag'],
    ['Bankaktiebolag', 'aktiebolag'],
  ])('when the register names %s for a company set up as %s', (registered, entityType) => {
    expect(registeredFormNotice(at(registered), ORG, entityType)).toBeNull()
  })

  it('for an enskild firma the register names as one', () => {
    expect(registeredFormNotice(at('Enskild näringsidkare', FIRM_REGISTRATION), PERSONNUMMER, 'enskild_firma')).toBeNull()
    expect(registeredFormNotice(at('Enskild firma', PERSONNUMMER), PERSONNUMMER, 'enskild_firma')).toBeNull()
  })

  it("when the register's form does not fit the number: an enskild firma's is a personnummer, every other form's an organisationsnummer", () => {
    // A number-less lookup on an organisationsnummer naming an enskild firma is not the company's entry.
    expect(registeredFormNotice(at('Enskild näringsidkare', null), ORG, 'aktiebolag')).toBeNull()
    // A legal person's form on a personnummer is not the firm's entry either.
    expect(registeredFormNotice(at('Aktiebolag', PERSONNUMMER), PERSONNUMMER, 'enskild_firma')).toBeNull()
    expect(registeredFormNotice(at('Handelsbolag', PERSONNUMMER), PERSONNUMMER, 'enskild_firma')).toBeNull()
    // A number that is neither fits no form.
    expect(registeredFormNotice(at('Ideell förening', '0012345678'), '0012345678', 'aktiebolag')).toBeNull()
  })

  it('for a snapshot that names another number: older ones came from a fuzzy search', () => {
    expect(registeredFormNotice(at('Ideell förening', '9696000000'), ORG, 'aktiebolag')).toBeNull()
    expect(registeredFormNotice(at('Ideell förening'), null, 'aktiebolag')).toBeNull()
    expect(registeredFormNotice(null, ORG, 'aktiebolag')).toBeNull()
    expect(registeredFormNotice({ legalEntityType: null, snapshotOrgNumber: '5566778899' }, ORG, 'aktiebolag')).toBeNull()
    // The same number written with a hyphen or a 16 in front is the company's.
    expect(registeredFormNotice(at('Ideell förening', '165566778899'), ORG, 'aktiebolag')?.stops).toBe(true)
    // An empty number is a number, and no company's: only a snapshot without one is the onboarding lookup.
    expect(registeredFormNotice(at('Ideell förening', ''), ORG, 'aktiebolag')).toBeNull()
  })

  it('for a snapshot without a number on a personnummer, read only on an organisationsnummer', () => {
    // The onboarding journey's lookup is stored without the number (create-company.ts).
    expect(registeredFormNotice(at('Ideell förening', null), ORG, 'aktiebolag')?.stops).toBe(true)
    expect(registeredFormNotice(at('Handelsbolag', null), ORG, 'aktiebolag')?.stops).toBe(false)
    // A personnummer's ten digits matched other entities before (tic-refresh.ts): the snapshot may not be the firm's.
    expect(registeredFormNotice(at('Enskild näringsidkare', null), PERSONNUMMER, 'aktiebolag')).toBeNull()
    expect(registeredFormNotice(at('Ideell förening', null), null, 'aktiebolag')).toBeNull()
  })
})

describe('readRegisteredFormNotice', () => {
  const stub = (data: unknown, error: unknown = null) => {
    const selects: string[] = []
    const supabase = {
      from: (table: string) => ({
        select: (columns: string) => {
          selects.push(`${table}: ${columns}`)
          return { eq: () => ({ maybeSingle: async () => ({ data, error }) }) }
        },
      }),
    } as unknown as SupabaseClient
    return { supabase, selects }
  }

  it("reads the form and the snapshot's number, and falls back on the company row's number", async () => {
    const { supabase, selects } = stub({ org_number: ORG, legal_entity_type: 'Ideell förening', snapshot_org_number: '5566778899' })
    expect((await readRegisteredFormNotice(supabase, 'company-1', null, 'aktiebolag'))?.stops).toBe(true)
    expect(selects).toEqual([
      'companies: org_number, legal_entity_type:tic_snapshot->>legalEntityType, snapshot_org_number:tic_snapshot->>orgNumber',
    ])
  })

  it('names nothing for a company without a row or a snapshot', async () => {
    expect(await readRegisteredFormNotice(stub(null).supabase, 'company-1', ORG, 'aktiebolag')).toBeNull()
    expect(
      await readRegisteredFormNotice(stub({ org_number: ORG, legal_entity_type: null, snapshot_org_number: null }).supabase, 'company-1', ORG, 'aktiebolag'),
    ).toBeNull()
  })

  it("reads the onboarding's snapshot, which has no number, against the company's organisationsnummer", async () => {
    const { supabase } = stub({ org_number: ORG, legal_entity_type: 'Kommanditbolag', snapshot_org_number: null })
    const notice = await readRegisteredFormNotice(supabase, 'company-1', null, 'aktiebolag')
    expect(notice?.stops).toBe(false)
    expect(notice?.text).toContain('kommanditbolag')
  })

  it('throws on a failed read: not knowing is not "the register agrees"', async () => {
    await expect(readRegisteredFormNotice(stub(null, { message: 'boom' }).supabase, 'company-1', ORG, 'aktiebolag')).rejects.toThrow(
      'companies read failed: boom',
    )
  })
})
