import { describe, it, expect } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { bankIdNameMatchesSlot, laterLockedAnnualReportVersion, subjectForSigning, subjectStatement } from '../subjects'
import { COMPANY, VERSION, requestRow } from './fixtures'

describe('bankIdNameMatchesSlot', () => {
  it('matches the slot first name among the given names and the last word among the surnames', () => {
    expect(bankIdNameMatchesSlot('Anna Svensson', 'Anna Maria', 'Svensson')).toBe(true)
    expect(bankIdNameMatchesSlot('Maria Svensson', 'Anna Maria', 'Svensson')).toBe(true)
    expect(bankIdNameMatchesSlot('Anna Berg', 'Anna', 'Svensson Berg')).toBe(true)
    expect(bankIdNameMatchesSlot('anna-karin ÖSTLUND', 'Anna-Karin', 'Östlund')).toBe(true)
  })

  it('refuses another first name, another surname, or a single word', () => {
    expect(bankIdNameMatchesSlot('Kalle Svensson', 'Karl Gustav', 'Svensson')).toBe(false)
    expect(bankIdNameMatchesSlot('Anna Svensson', 'Anna', 'Berg')).toBe(false)
    expect(bankIdNameMatchesSlot('Svensson', 'Anna', 'Svensson')).toBe(false)
  })

  it('reads a slot in the company register order, surname and a comma first', () => {
    expect(bankIdNameMatchesSlot('Svensson, Anna Maria', 'Anna Maria', 'Svensson')).toBe(true)
    expect(bankIdNameMatchesSlot('Berg Holm, Nils Olof', 'Nils Olof', 'Berg Holm')).toBe(true)
    expect(bankIdNameMatchesSlot('Svensson, Anna', 'Karin', 'Svensson')).toBe(false)
    // The comma gives the whole surname, so half of it is somebody else.
    expect(bankIdNameMatchesSlot('Berg Holm, Nils Olof', 'Nils', 'Holm')).toBe(false)
  })
})

describe('subjectStatement', () => {
  it('says what a board member signs, with the fiscal year and the role', () => {
    expect(subjectStatement({ contentHash: 'a'.repeat(64), periodStart: '2026-01-01', periodEnd: '2026-12-31' }, { role_label: 'Styrelseledamot' }, 'Solkatt AB'))
      .toBe('Jag skriver under årsredovisningen för Solkatt AB för räkenskapsåret 2026-01-01 till 2026-12-31 som styrelseledamot.')
  })

  it('leaves a plain request to the default statement', () => {
    expect(subjectStatement({}, { role_label: 'Hyresgäst' }, 'Solkatt AB')).toBeUndefined()
  })
})

describe('laterLockedAnnualReportVersion', () => {
  const locked = { id: VERSION, company_id: COMPANY, fiscal_period_id: 'period-1', finalized_at: '2027-03-01T08:00:00.000Z' }

  it('reads nothing for a version that was never locked', async () => {
    const { supabase } = createQueuedMockSupabase()
    expect(await laterLockedAnnualReportVersion(supabase as never, { ...locked, finalized_at: null })).toBeNull()
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('answers the version of the same period locked after it, out for signature, signed, filed or registered', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: [{ id: 'version-3', version_number: 3 }] })
    expect(await laterLockedAnnualReportVersion(supabase as never, locked)).toEqual({ id: 'version-3', version_number: 3 })
    expect(findCall('annual_report_versions', 'neq')).toEqual(['id', VERSION])
    expect(findCall('annual_report_versions', 'in')).toEqual(['status', ['ready_for_signature', 'signed', 'filed', 'registered']])
    expect(findCall('annual_report_versions', 'gt')).toEqual(['finalized_at', locked.finalized_at])
  })

  it('answers null when no later lock replaced it', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })
    expect(await laterLockedAnnualReportVersion(supabase as never, locked)).toBeNull()
  })
})

describe('subjectForSigning', () => {
  const request = requestRow({ annual_report_version_id: VERSION })
  const ready = { status: 'ready_for_signature', content_hash: 'c'.repeat(64), fiscal_period_id: 'period-1', finalized_at: '2027-03-01T08:00:00.000Z' }

  it('binds the content hash and the fiscal year of a version still waiting for signatures', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: ready }, { data: [] }, { data: { period_start: '2026-01-01', period_end: '2026-12-31' } }])
    expect(await subjectForSigning(supabase as never, request)).toEqual({
      ok: true,
      subject: { contentHash: 'c'.repeat(64), periodStart: '2026-01-01', periodEnd: '2026-12-31' },
    })
  })

  it('refuses a version a later lock replaced, also when its request was never cancelled', async () => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany([{ data: ready }, { data: [{ id: 'version-3', version_number: 3 }] }])
    expect(await subjectForSigning(supabase as never, request)).toEqual({ ok: false, code: 'SIGNING_SUBJECT_CHANGED' })
  })

  it('refuses a version that no longer waits for signatures', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { ...ready, status: 'superseded' } })
    expect(await subjectForSigning(supabase as never, request)).toEqual({ ok: false, code: 'SIGNING_SUBJECT_CHANGED' })
  })
})
