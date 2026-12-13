/**
 * Whether a verifikat is the one a booked transition to K3 was posted with:
 * the pointer k3_transitions.journal_entry_id, the one the database's
 * refusals read (correct_entry_lines_inline, correct_entry_metadata,
 * delete_last_voucher), asked of the transition's own company and only for
 * the type commit_k3_transition books.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { k3TransitionRecordsVoucher, k3TransitionVoucherAmong } from '../k3-transition-voucher'

const { supabase, enqueue, reset, findCalls, calls } = createQueuedMockSupabase()
const client = supabase as unknown as SupabaseClient

describe('k3TransitionRecordsVoucher', () => {
  beforeEach(() => reset())

  it('answers true for the verifikat the transition names, read by company and verifikat', async () => {
    enqueue({ data: { id: 'k3t-1' } })

    await expect(k3TransitionRecordsVoucher(client, 'company-1', { id: 'je-1', source_type: 'system' })).resolves.toBe(true)
    expect(findCalls('k3_transitions', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['journal_entry_id', 'je-1'],
    ])
  })

  it('answers false for a system verifikat no transition names', async () => {
    enqueue({ data: null })

    await expect(k3TransitionRecordsVoucher(client, 'company-1', { id: 'je-2', source_type: 'system' })).resolves.toBe(false)
  })

  it('answers false for every other type without reading anything', async () => {
    for (const source_type of ['manual', 'correction', 'storno', 'opening_balance', 'year_end', null]) {
      await expect(k3TransitionRecordsVoucher(client, 'company-1', { id: 'je-3', source_type })).resolves.toBe(false)
    }
    expect(calls).toHaveLength(0)
  })

  it('throws when the transition cannot be read, so each door chooses how it fails', async () => {
    enqueue({ error: { code: '08006', message: 'connection reset' } })

    await expect(k3TransitionRecordsVoucher(client, 'company-1', { id: 'je-1', source_type: 'system' })).rejects.toThrow(
      'connection reset',
    )
  })
})

// The same pointer for a page of verifikat (the verifikat list): one read of
// the company's transition, which a company makes once.
describe('k3TransitionVoucherAmong', () => {
  beforeEach(() => reset())

  const page = [
    { id: 'je-1', source_type: 'manual' },
    { id: 'je-k3', source_type: 'system' },
    { id: 'je-2', source_type: 'system' },
  ]

  it('answers the verifikat on the page the transition names, read by company', async () => {
    enqueue({ data: { journal_entry_id: 'je-k3' } })

    await expect(k3TransitionVoucherAmong(client, 'company-1', page)).resolves.toBe('je-k3')
    expect(findCalls('k3_transitions', 'eq')).toEqual([['company_id', 'company-1']])
  })

  it('answers null when the transition names no verifikat on the page, none at all, or there is no transition', async () => {
    for (const data of [{ journal_entry_id: 'je-elsewhere' }, { journal_entry_id: null }, null]) {
      enqueue({ data })
      await expect(k3TransitionVoucherAmong(client, 'company-1', page)).resolves.toBeNull()
    }
  })

  it('answers null without reading anything for a page with no system verifikat', async () => {
    await expect(
      k3TransitionVoucherAmong(client, 'company-1', [{ id: 'je-k3', source_type: 'manual' }, { id: 'je-3', source_type: null }]),
    ).resolves.toBeNull()
    await expect(k3TransitionVoucherAmong(client, 'company-1', [])).resolves.toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('never answers a verifikat of another type, even one the transition names', async () => {
    enqueue({ data: { journal_entry_id: 'je-1' } })

    await expect(k3TransitionVoucherAmong(client, 'company-1', page)).resolves.toBeNull()
  })

  it('throws when the transition cannot be read', async () => {
    enqueue({ error: { code: '08006', message: 'connection reset' } })

    await expect(k3TransitionVoucherAmong(client, 'company-1', page)).rejects.toThrow('connection reset')
  })
})
