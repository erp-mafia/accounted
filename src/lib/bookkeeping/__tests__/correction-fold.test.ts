import { describe, expect, it } from 'vitest'
import { CORRECTION_FOLD_JOINS, applyCorrectionFold } from '../correction-fold'

/** A query builder that notes the filters put on it. */
interface Recorder {
  eq(...args: unknown[]): Recorder
  is(...args: unknown[]): Recorder
  or(...args: unknown[]): Recorder
}
function recorder(): { query: Recorder; calls: unknown[][] } {
  const calls: unknown[][] = []
  const note = (method: string) => (...args: unknown[]): Recorder => {
    calls.push([method, ...args])
    return query
  }
  const query: Recorder = { eq: note('eq'), is: note('is'), or: note('or') }
  return { query, calls }
}

describe('applyCorrectionFold', () => {
  it('counts a correction only when it is posted, in the company, on both halves of a pair', () => {
    const { query, calls } = recorder()
    applyCorrectionFold(query, 'company-1')
    for (const join of ['corrected_by', 'reversed_original.replaced_by']) {
      expect(calls, join).toContainEqual(['eq', `${join}.company_id`, 'company-1'])
      expect(calls, join).toContainEqual(['eq', `${join}.source_type`, 'correction'])
      expect(calls, join).toContainEqual(['eq', `${join}.status`, 'posted'])
    }
  })

  it('leaves out a corrected verifikat, and a storno only when what it reverses was corrected', () => {
    const { query, calls } = recorder()
    applyCorrectionFold(query, 'company-1')
    expect(calls.filter(([method]) => method !== 'eq')).toEqual([
      ['is', 'corrected_by', null],
      // A storno that names no original, or one that nothing corrected, stays (#3149).
      ['or', 'source_type.neq.storno,reverses_id.is.null,reversed_original.is.null'],
    ])
  })

  it('filters on no join the select does not carry: PostgREST refuses such a request', () => {
    const { query, calls } = recorder()
    applyCorrectionFold(query, 'company-1')
    const joined = [...CORRECTION_FOLD_JOINS.matchAll(/([a-z_]+):/g)].map((m) => m[1])
    expect(joined).toEqual(['corrected_by', 'reversed_original', 'replaced_by'])
    const named = calls.flatMap(([method, first]) =>
      method === 'eq' ? String(first).split('.').slice(0, -1) : (String(first).match(/corrected_by|reversed_original/g) ?? []),
    )
    expect([...new Set(named)].sort()).toEqual([...joined].sort())
  })

  it('selects no column of what it joins, so the rows carry nothing more', () => {
    expect(CORRECTION_FOLD_JOINS.match(/\([^()]*\)/g)).toEqual(['()', '()'])
  })
})
