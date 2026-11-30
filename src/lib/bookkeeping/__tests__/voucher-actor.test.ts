import { describe, it, expect } from 'vitest'
import {
  applyBookedWithoutPersonFilter,
  applyVoucherWhoFilter,
  bookedWithoutPerson,
  committedActorKind,
  isImportedVoucher,
  matchesVoucherWhoFilter,
  voucherActorKind,
  VoucherWhoFilterSchema,
  type VoucherActorColumns,
} from '../voucher-actor'

const entry = (patch: Partial<VoucherActorColumns> = {}): VoucherActorColumns => ({
  status: 'posted',
  source_type: 'manual',
  commit_method: null,
  committed_actor_type: null,
  ...patch,
})

/** Records the filter calls a builder receives, in order. */
function recorder() {
  const calls: Array<[string, ...unknown[]]> = []
  const q = {
    neq: (...args: unknown[]) => (calls.push(['neq', ...args]), q),
    in: (...args: unknown[]) => (calls.push(['in', ...args]), q),
    or: (...args: unknown[]) => (calls.push(['or', ...args]), q),
  }
  return { q, calls }
}

describe('committedActorKind', () => {
  it('reads each committed_actor_type', () => {
    expect(committedActorKind('user')).toBe('person')
    expect(committedActorKind('api_key')).toBe('agent')
    expect(committedActorKind('mcp_oauth')).toBe('agent')
    expect(committedActorKind('service_account')).toBe('agent')
    expect(committedActorKind('agent_chat')).toBe('agent')
    expect(committedActorKind('cron')).toBe('rule')
    expect(committedActorKind('system')).toBe('system')
  })

  it('reads an entry committed before the actor columns as behandlingshistoriken does', () => {
    expect(committedActorKind(null, 'api_key')).toBe('agent')
    expect(committedActorKind(null, 'user_accept')).toBe('person')
    expect(committedActorKind(null, null)).toBe('person')
    expect(committedActorKind(undefined)).toBe('person')
  })

  it('lets the recorded actor win over the commit method', () => {
    expect(committedActorKind('user', 'api_key')).toBe('person')
    expect(committedActorKind('cron', 'user_accept')).toBe('rule')
  })
})

describe('voucherActorKind', () => {
  it('names an import whoever submitted it', () => {
    expect(voucherActorKind(entry({ source_type: 'import', committed_actor_type: 'user' }))).toBe('import')
    expect(voucherActorKind(entry({ commit_method: 'migration', committed_actor_type: 'system' }))).toBe('import')
    expect(isImportedVoucher({ source_type: 'bank_transaction', commit_method: null })).toBe(false)
  })

  it('reads a booked verifikat, reversed ones included, and nothing for a draft', () => {
    expect(voucherActorKind(entry({ committed_actor_type: 'cron' }))).toBe('rule')
    expect(voucherActorKind(entry({ status: 'reversed', committed_actor_type: 'user' }))).toBe('person')
    expect(voucherActorKind(entry({ status: 'draft' }))).toBeNull()
    expect(voucherActorKind(entry({ status: 'cancelled' }))).toBeNull()
  })

  it('counts rules, the system and agents as booked without a person, never an import', () => {
    expect(bookedWithoutPerson('rule')).toBe(true)
    expect(bookedWithoutPerson('system')).toBe(true)
    expect(bookedWithoutPerson('agent')).toBe(true)
    expect(bookedWithoutPerson('person')).toBe(false)
    expect(bookedWithoutPerson('import')).toBe(false)
    expect(bookedWithoutPerson(null)).toBe(false)
  })
})

describe('the who filter', () => {
  const rows: VoucherActorColumns[] = [
    entry({ committed_actor_type: 'user' }),
    entry({ committed_actor_type: null, commit_method: 'user_accept' }),
    entry({ committed_actor_type: null, commit_method: 'api_key' }),
    entry({ committed_actor_type: 'cron' }),
    entry({ committed_actor_type: 'system' }),
    entry({ committed_actor_type: 'agent_chat' }),
    entry({ source_type: 'import', committed_actor_type: 'user' }),
    entry({ commit_method: 'migration', committed_actor_type: 'user' }),
    entry({ source_type: 'storno', committed_actor_type: 'user' }),
  ]

  it('splits every verifikat between Personer and Regler och system', () => {
    for (const row of rows) {
      expect(matchesVoucherWhoFilter(row, 'person')).toBe(!matchesVoucherWhoFilter(row, 'automatic'))
    }
    expect(rows.filter((r) => matchesVoucherWhoFilter(r, 'person'))).toHaveLength(3)
  })

  it('reads Rättelser as the verifikat that correct or reverse another', () => {
    expect(matchesVoucherWhoFilter(entry({ source_type: 'storno' }), 'corrections')).toBe(true)
    expect(matchesVoucherWhoFilter(entry({ source_type: 'correction' }), 'corrections')).toBe(true)
    expect(matchesVoucherWhoFilter(entry({ status: 'reversed' }), 'corrections')).toBe(false)
  })

  it('accepts the three filters as the query parameter and nothing else', () => {
    expect(VoucherWhoFilterSchema.safeParse('person').success).toBe(true)
    expect(VoucherWhoFilterSchema.safeParse('automatic').success).toBe(true)
    expect(VoucherWhoFilterSchema.safeParse('corrections').success).toBe(true)
    expect(VoucherWhoFilterSchema.safeParse('all').success).toBe(false)
    expect(VoucherWhoFilterSchema.safeParse('person,automatic').success).toBe(false)
  })

  it('narrows the list query to a person, as column filters', () => {
    const { q, calls } = recorder()
    expect(applyVoucherWhoFilter(q, 'person')).toBe(q)
    expect(calls).toEqual([
      ['neq', 'source_type', 'import'],
      ['or', 'commit_method.is.null,commit_method.neq.migration'],
      ['or', 'committed_actor_type.eq.user,and(committed_actor_type.is.null,or(commit_method.is.null,commit_method.neq.api_key))'],
    ])
  })

  it('narrows to everything a person did not book in one or-filter', () => {
    const { q, calls } = recorder()
    applyVoucherWhoFilter(q, 'automatic')
    expect(calls).toEqual([
      [
        'or',
        'source_type.eq.import,commit_method.eq.migration,' +
          'committed_actor_type.in.(api_key,mcp_oauth,service_account,agent_chat,cron,system),' +
          'and(committed_actor_type.is.null,commit_method.eq.api_key)',
      ],
    ])
  })

  it('narrows Rättelser to stornos and rättelser', () => {
    const { q, calls } = recorder()
    applyVoucherWhoFilter(q, 'corrections')
    expect(calls).toEqual([['in', 'source_type', ['storno', 'correction']]])
  })

  it('counts booked without a person as not imported and committed by anything but a person', () => {
    const { q, calls } = recorder()
    applyBookedWithoutPersonFilter(q)
    expect(calls).toEqual([
      ['neq', 'source_type', 'import'],
      ['or', 'commit_method.is.null,commit_method.neq.migration'],
      [
        'or',
        'committed_actor_type.in.(api_key,mcp_oauth,service_account,agent_chat,cron,system),' +
          'and(committed_actor_type.is.null,commit_method.eq.api_key)',
      ],
    ])
  })
})
