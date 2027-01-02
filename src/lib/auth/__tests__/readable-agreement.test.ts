import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import { agreementsOnRecord, formerEmploymentAgreements, readsAgreement, readsArchivedAgreement, withheldInArchive } from '../readable-agreement'
import { AGREEMENT_KINDS } from '@/lib/commitments/types'

const KEY = ['companies:read', 'companies:write', 'documents:read', 'payroll:write']
const PAYROLL = [...KEY, 'payroll:read']

describe('who reads an employment agreement', () => {
  it('a key with payroll:read, or a person in the app', () => {
    for (const reader of [PAYROLL, null, undefined]) expect(readsAgreement(reader, 'employment')).toBe(true)
    for (const reader of [KEY, []]) expect(readsAgreement(reader, 'employment')).toBe(false)
  })

  it('every other agreement takes the scope of the door alone', () => {
    for (const kind of AGREEMENT_KINDS.filter((kind) => kind !== 'employment')) expect(readsAgreement([], kind), kind).toBe(true)
  })

  it('in the archive, one that a document says is read with the document, and one registered by hand is not', () => {
    const byHand = { kind: 'employment', source_document_id: null }
    expect(readsArchivedAgreement(KEY, byHand)).toBe(false)
    expect(readsArchivedAgreement(KEY, { ...byHand, source_document_id: 'doc-1' })).toBe(true)
    expect(readsArchivedAgreement(KEY, { ...byHand, kind: 'rental' })).toBe(true)
    for (const reader of [PAYROLL, null, undefined]) expect(readsArchivedAgreement(reader, byHand)).toBe(true)
  })
})

describe('what is recorded about an agreement', () => {
  const agreement = (id: string, kind: string, source_document_id: string | null = null, company_id = 'co-1') => ({ id, company_id, kind, source_document_id })
  const changed = (record_id: string, kind: string, company_id = 'co-1', table_name = 'agreements') => ({
    id: `log-${record_id}-${kind}-${company_id}-${table_name}`, company_id, table_name, record_id, 'old_state->>kind': kind, created_at: '2027-01-02T09:00:00Z',
  })
  const { supabase } = createRowsMockSupabase({
    agreements: [agreement('employed', 'employment'), agreement('read', 'employment', 'doc-1'), agreement('was', 'other'), agreement('rent', 'rental')],
    audit_log: [changed('was', 'employment'), changed('removed', 'employment'), changed('rent', 'rental'), changed('rent', 'employment', 'co-2'), changed('rent', 'employment', 'co-1', 'parties')],
  })
  const ALL = ['employed', 'read', 'was', 'removed', 'rent', 'unknown']

  it('while it was an employment agreement is about pay after its kind was changed, and after it was removed', async () => {
    expect(await withheldInArchive(supabase as never, 'co-1', KEY, ALL)).toEqual(new Set(['employed', 'was', 'removed']))
    for (const reader of [PAYROLL, null, undefined]) expect(await withheldInArchive(supabase as never, 'co-1', reader, ALL)).toEqual(new Set())
    expect(Object.fromEntries([...(await agreementsOnRecord(supabase as never, 'co-1', ALL))].map(([id, { kind }]) => [id, kind]))).toEqual({
      employed: 'employment', read: 'employment', was: 'employment', removed: 'employment', rent: 'rental', unknown: null,
    })
  })

  it('is looked up in the log of that company’s agreements, among those asked about', async () => {
    expect(await formerEmploymentAgreements(supabase as never, 'co-1')).toEqual(new Set(['was', 'removed']))
    expect(await formerEmploymentAgreements(supabase as never, 'co-1', ['was', 'rent'])).toEqual(new Set(['was']))
  })
})
