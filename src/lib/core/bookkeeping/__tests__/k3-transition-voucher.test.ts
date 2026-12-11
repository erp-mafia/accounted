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
import { k3TransitionRecordsVoucher } from '../k3-transition-voucher'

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
