/**
 * The k3-transition-recorded-voucher guard catches the K3 transition's
 * pointer read or compared by hand, and leaves the call to the home, the
 * multi-line reads of the transition itself and other tables' pointers.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/k3-transition-recorded-voucher.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('k3-transition-recorded-voucher', () => {
  it.each([
    "const { data } = await supabase.from('k3_transitions').select('id').eq('company_id', companyId).eq('journal_entry_id', entry.id).maybeSingle()",
    'const isTransition = transition?.journal_entry_id === entry.id',
    'if (entry.id === k3Transition.journal_entry_id) return null',
    'const other = state.transition?.journal_entry_id !== id',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const recorded = await k3TransitionRecordsVoucher(ctx.supabase, ctx.companyId, entry)',
    "    .from('k3_transitions')",
    "    .eq('journal_entry_id', entry.id)",
    'if (transition.journal_entry_id === null || transition.voucher_date === transition.transition_date) return null',
    'const linked = tx.journal_entry_id === entry.id',
    "      'id, fiscal_period_id, journal_entry_id, committed_at, journal_entry:journal_entries!k3_transitions_journal_entry_id_fkey(status, entry_date)',",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
