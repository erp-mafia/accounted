import { describe, expect, it } from 'vitest'
import type { AttestMailCompany } from '../attest-mail-plan'
import type { AttestationRecord, AttestPolicy } from '../attest-policy'
import {
  attestFirstName,
  attestWaitCount,
  listAttestLine,
  listAttestOf,
  listAttestPeople,
  listTabCarriesAttestMark,
  nameListAttest,
  type ListAttestRow,
} from '../list-attest'

/**
 * Kim and Robin attest invoices from 1 000 kr; Alex registers them and may
 * not attest his own.
 */
const POLICY: AttestPolicy = {
  enabled: true,
  threshold_amount: 1000,
  mode: 'any',
  attesters: ['kim', 'robin'],
  preparer_may_attest: false,
  two_step_from_sek: null,
  updated_by: null,
  updated_at: null,
}

function company(overrides: Partial<AttestMailCompany> = {}): AttestMailCompany {
  return {
    policy: POLICY,
    accountingMethod: 'accrual',
    attesters: new Set(['alex', 'kim', 'robin']),
    limits: new Map(),
    attestations: new Map(),
    optedOut: new Set(),
    ...overrides,
  }
}

const row = (overrides: Partial<ListAttestRow> = {}): ListAttestRow => ({
  id: 'si-1',
  user_id: 'alex',
  status: 'registered',
  approved_at: null,
  approved_by: null,
  is_credit_note: false,
  currency: 'SEK',
  total: 12000,
  total_sek: null,
  exchange_rate: null,
  due_date: '2026-12-15',
  supplier_id: 'sup-1',
  ...overrides,
})

const decision = (overrides: Partial<AttestationRecord>): AttestationRecord => ({
  user_id: 'kim',
  decision: 'approved',
  decided_at: '2026-11-03T09:00:00Z',
  ...overrides,
})

describe('listAttestOf', () => {
  it('names who attested and when', () => {
    expect(
      listAttestOf(company(), row({ status: 'approved', approved_at: '2026-11-03T09:00:00Z', approved_by: 'kim' })),
    ).toEqual({ kind: 'attested', by: 'kim', at: '2026-11-03T09:00:00Z' })
  })

  it('keeps an attest given before who gave it was recorded, without a name', () => {
    expect(listAttestOf(company(), row({ status: 'approved', approved_at: '2026-09-01T09:00:00Z' }))).toEqual({
      kind: 'attested',
      by: null,
      at: '2026-09-01T09:00:00Z',
    })
  })

  it('says whom it waits for: the attesters the mail asks, the registrant left out', () => {
    expect(listAttestOf(company(), row())).toEqual({ kind: 'waiting', on: ['kim', 'robin'] })
  })

  it('waits on an overdue invoice too: its attest can still be given', () => {
    expect(listAttestOf(company(), row({ status: 'overdue' }))).toEqual({ kind: 'waiting', on: ['kim', 'robin'] })
  })

  it('says an invoice below the threshold needs no attest', () => {
    expect(listAttestOf(company(), row({ total: 999 }))).toEqual({ kind: 'below_threshold' })
  })

  it('says the policy asks no attest for a supplier set to never, not that it is below the threshold', () => {
    const policy: AttestPolicy = { ...POLICY, supplier_rules: { 'sup-1': 'never' } }
    expect(listAttestOf(company({ policy }), row({ total: 90000 }))).toEqual({ kind: 'supplier_never' })
    expect(listAttestOf(company({ policy }), row({ total: 999 }))).toEqual({ kind: 'supplier_never' })
    expect(listAttestLine({ kind: 'supplier_never' }, 'registered')?.waits).toBe(false)
  })

  it('waits on a supplier set to always, below the threshold too', () => {
    const policy: AttestPolicy = { ...POLICY, supplier_rules: { 'sup-1': 'always' } }
    expect(listAttestOf(company({ policy }), row({ total: 100 }))).toEqual({ kind: 'waiting', on: ['kim', 'robin'] })
  })

  it('says who rejected it while the rejection is the latest decision', () => {
    const attestations = new Map([['si-1', [decision({ user_id: 'robin', decision: 'rejected' })]]])
    expect(listAttestOf(company({ attestations }), row())).toEqual({ kind: 'rejected', by: 'robin' })
  })

  it('says nobody can attest it when the rules leave no one', () => {
    expect(listAttestOf(company({ attesters: new Set(['alex']) }), row())).toEqual({ kind: 'blocked' })
  })

  it('says nothing about a settled invoice or a credit note', () => {
    expect(listAttestOf(company(), row({ status: 'paid', approved_at: '2026-11-03T09:00:00Z', approved_by: 'kim' }))).toBeNull()
    expect(listAttestOf(company(), row({ status: 'credited' }))).toBeNull()
    expect(listAttestOf(company(), row({ is_credit_note: true, total: -12000 }))).toBeNull()
  })

  it('says nothing where the company has no attest step: no policy, or kontantmetoden', () => {
    expect(listAttestOf(company({ policy: { ...POLICY, enabled: false } }), row())).toBeNull()
    expect(listAttestOf(company({ accountingMethod: 'cash' }), row())).toBeNull()
  })
})

describe('listAttestPeople', () => {
  it('lists the people a row names', () => {
    expect(listAttestPeople({ kind: 'waiting', on: ['kim', 'robin'] })).toEqual(['kim', 'robin'])
    expect(listAttestPeople({ kind: 'attested', by: 'kim', at: '2026-11-03T09:00:00Z' })).toEqual(['kim'])
    expect(listAttestPeople({ kind: 'rejected', by: null })).toEqual([])
    expect(listAttestPeople({ kind: 'below_threshold' })).toEqual([])
    expect(listAttestPeople(null)).toEqual([])
  })
})

describe('attestFirstName and nameListAttest', () => {
  it('takes the first word of a name', () => {
    expect(attestFirstName('  Kim Lindqvist ')).toBe('Kim')
    expect(attestFirstName('')).toBeNull()
    expect(attestFirstName(null)).toBeNull()
  })

  it('names the people, leaving out whoever has no name', () => {
    const names = new Map([['kim', 'Kim'], ['robin', null]])
    const firstNameOf = (id: string) => names.get(id) ?? null
    expect(nameListAttest({ kind: 'waiting', on: ['kim', 'robin'] }, firstNameOf)).toEqual({ kind: 'waiting', on: ['Kim'] })
    expect(nameListAttest({ kind: 'attested', by: 'kim', at: 'x' }, firstNameOf)).toEqual({ kind: 'attested', by: 'Kim', at: 'x' })
    expect(nameListAttest({ kind: 'rejected', by: 'robin' }, firstNameOf)).toEqual({ kind: 'rejected', by: null })
    expect(nameListAttest({ kind: 'blocked' }, firstNameOf)).toEqual({ kind: 'blocked' })
  })
})

describe('listAttestLine', () => {
  it('marks the rows that wait on their attest', () => {
    expect(listAttestLine({ kind: 'waiting', on: ['Kim'] }, 'registered')?.waits).toBe(true)
    expect(listAttestLine({ kind: 'rejected', by: 'Robin' }, 'overdue')?.waits).toBe(true)
    expect(listAttestLine({ kind: 'blocked' }, 'registered')?.waits).toBe(true)
    expect(listAttestLine({ kind: 'below_threshold' }, 'registered')?.waits).toBe(false)
  })

  it('says who attested only beside the Attesterad label it qualifies', () => {
    const attested = { kind: 'attested', by: 'Kim', at: '2026-11-03T09:00:00Z' } as const
    expect(listAttestLine(attested, 'approved')).toEqual({ attest: attested, waits: false })
    expect(listAttestLine(attested, 'overdue')).toBeNull()
    expect(listAttestLine(attested, 'partially_paid')).toBeNull()
  })

  it('shows nothing for a row without an attest', () => {
    expect(listAttestLine(null, 'registered')).toBeNull()
    expect(listAttestLine(undefined, 'registered')).toBeNull()
  })
})

describe('attestWaitCount and listTabCarriesAttestMark', () => {
  it('counts the rows that wait on their attest', () => {
    expect(
      attestWaitCount([
        { status: 'registered', attest: { kind: 'waiting', on: ['Kim'] } },
        { status: 'overdue', attest: { kind: 'rejected', by: null } },
        { status: 'registered', attest: { kind: 'below_threshold' } },
        { status: 'approved', attest: { kind: 'attested', by: 'Kim', at: '2026-11-03T09:00:00Z' } },
        { status: 'registered' },
      ]),
    ).toBe(2)
  })

  it('marks Registrerade, for a company that attests, while an invoice in it waits on its attest', () => {
    expect(listTabCarriesAttestMark('registered', true, 3)).toBe(true)
    expect(listTabCarriesAttestMark('registered', true, 0)).toBe(false)
    expect(listTabCarriesAttestMark('registered', false, 3)).toBe(false)
    expect(listTabCarriesAttestMark('to_pay', true, 3)).toBe(false)
  })
})
