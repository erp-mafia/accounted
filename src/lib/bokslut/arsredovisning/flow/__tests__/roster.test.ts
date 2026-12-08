import { describe, expect, it } from 'vitest'
import type { SignatureRequest } from '../../signature-service'
import { carryAssignments, rosterToLock } from '../roster'

function slot(overrides: Partial<SignatureRequest> & Pick<SignatureRequest, 'id'>): SignatureRequest {
  return {
    user_id: 'user-1',
    company_id: 'company-1',
    fiscal_period_id: 'period-1',
    role: 'Styrelseledamot',
    signer_name: 'Anna Andersson',
    status: 'pending',
    signed_at: null,
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    annual_report_version_id: null,
    signing_method: null,
    evidence_reference: null,
    evidence_recorded_at: null,
    ...overrides,
  }
}

describe('rosterToLock', () => {
  it('is the unbound pending slots when there are any', () => {
    const unbound = slot({ id: 'a' })
    const signedUnbound = slot({ id: 'b', status: 'signed' })
    expect(rosterToLock([unbound, signedUnbound])).toEqual([unbound])
  })

  it('is the slots of the version locked last when nothing is unbound (a year reopened after a lock)', () => {
    // GET answers with the latest locked version's slots, signed or not: a lock copies them.
    const anna = slot({ id: 'a', annual_report_version_id: 'v1', status: 'signed' })
    const bo = slot({ id: 'b', annual_report_version_id: 'v1', role: 'VD', signer_name: 'Bo Berg', created_at: '2026-12-01T10:01:00.000Z' })
    expect(rosterToLock([anna, bo])).toEqual([anna, bo])
  })

  it('shows each person once, as the lock copies them', () => {
    const older = slot({ id: 'a', annual_report_version_id: 'v1' })
    const newer = slot({ id: 'b', annual_report_version_id: 'v1', signer_name: ' anna andersson ', created_at: '2026-12-01T10:05:00.000Z' })
    const bo = slot({ id: 'c', annual_report_version_id: 'v1', role: 'VD', signer_name: 'Bo Berg', created_at: '2026-12-01T10:01:00.000Z' })
    expect(rosterToLock([older, bo, newer]).map((s) => s.id)).toEqual(['c', 'b'])
  })

  it('keeps the order the GET answers with when a copied roster shares one created_at', () => {
    // A lock that copies the roster inserts every slot in one statement.
    const copied = ['Styrelseordförande', 'Styrelseledamot', 'VD'].map((role, i) =>
      slot({ id: `s${i}`, role, signer_name: `Person ${i}`, annual_report_version_id: 'v2', created_at: '2026-12-02T09:00:00.000Z' }),
    )
    expect(rosterToLock(copied).map((s) => s.id)).toEqual(['s0', 's1', 's2'])
  })

  it('is empty when nobody was ever added, or only an unbound slot that is no longer pending is left', () => {
    expect(rosterToLock([])).toEqual([])
    expect(rosterToLock([slot({ id: 'a', status: 'declined' })])).toEqual([])
  })
})

describe('carryAssignments', () => {
  const choice = { userId: 'user-2', email: '' }

  it('gives a slot the lock copied the choice made for the same person', () => {
    const shown = [slot({ id: 'old-a', annual_report_version_id: 'v1' })]
    const locked = [slot({ id: 'new-a', annual_report_version_id: 'v2', role: ' styrelseledamot', signer_name: 'ANNA ANDERSSON' })]
    expect(carryAssignments(shown, locked, { 'old-a': choice })).toEqual({ 'old-a': choice, 'new-a': choice })
  })

  it('leaves a slot that kept its id, and another person, as they are', () => {
    const anna = slot({ id: 'a' })
    const bo = slot({ id: 'b', role: 'VD', signer_name: 'Bo Berg' })
    const own = { userId: null, email: 'bo@example.com' }
    expect(carryAssignments([anna], [anna, bo], { a: choice, b: own })).toEqual({ a: choice, b: own })
    expect(carryAssignments([anna], [slot({ id: 'c', signer_name: 'Cecilia Ek' })], { a: choice })).toEqual({ a: choice })
  })
})
