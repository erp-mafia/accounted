/**
 * commitEntry and the unattended ceiling read only the company's own
 * verifikat. journal_entry_lines has no company_id, so a read keyed on an
 * entry id alone reaches any company's lines, and the ceiling's refusal
 * states the sum it read. An id the company does not hold is refused as not
 * found before anything else is read for it, and the ceiling looks the
 * entry up in the company before it reads a line.
 *
 * The books answer every read by its filters (createRowsMockSupabase), so a
 * read without the company filter finds the other company's rows, as the
 * database would for a service-role client.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/events', () => ({
  eventBus: { emit: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('@/lib/bookkeeping/dimension-rules', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/dimension-rules')>()),
  fetchActiveDimensionRules: vi.fn().mockResolvedValue([]),
}))

import { createRowsMockSupabase } from '@/tests/helpers'
import type { CommitActor } from '../actor-context'
import { runWithActor } from '../actor-context-node'
import { commitEntry, commitStornoOrCorrectionDraft } from '../engine'
import { JournalEntryNotFoundError } from '../errors'
import { entryDebitTotal, entryUnattendedCeilingRefusal } from '../unattended-ceiling'

const OWN_COMPANY = 'company-own'
const OTHER_COMPANY = 'company-other'
const OWN_DRAFT = 'entry-own'
const OTHER_DRAFT = 'entry-other'
const OTHER_AMOUNT = 98765.43

/** A key with an unattended ceiling of 10 000 kr: the actor whose commits read the lines. */
const KEY: CommitActor = { type: 'api_key', label: 'Bokföringsrobot', unattendedCommitLimit: 10000 }

/** Two companies' drafts, ours of `ownAmount` kr and the other company's of 98 765,43 kr. */
function books(ownAmount = 4000) {
  const draft = (id: string, company_id: string) => ({
    id,
    company_id,
    status: 'draft',
    source_type: 'manual',
    entry_date: '2026-12-01',
    voucher_series: 'A',
  })
  const pair = (prefix: string, journal_entry_id: string, amount: number) => [
    { id: `${prefix}-1`, journal_entry_id, account_number: '5410', debit_amount: amount, credit_amount: 0 },
    { id: `${prefix}-2`, journal_entry_id, account_number: '1930', debit_amount: 0, credit_amount: amount },
  ]
  const entries = [draft(OWN_DRAFT, OWN_COMPANY), draft(OTHER_DRAFT, OTHER_COMPANY)]
  const mock = createRowsMockSupabase({
    journal_entries: entries,
    journal_entry_lines: [...pair('own', OWN_DRAFT, ownAmount), ...pair('other', OTHER_DRAFT, OTHER_AMOUNT)],
  })
  // commit_journal_entry as the database answers: only a draft of the
  // company it is asked in (its own SELECT ... AND company_id).
  mock.setTable('rpc:commit_journal_entry', (calls) => {
    const { p_company_id, p_entry_id } = calls[0]!.args[0] as { p_company_id: string; p_entry_id: string }
    const held = entries.some((e) => e.id === p_entry_id && e.company_id === p_company_id && e.status === 'draft')
    return held
      ? { data: [{ voucher_number: 1 }], error: null }
      : { data: null, error: { message: `Draft journal entry not found: ${p_entry_id}`, code: 'P0001' } }
  })
  return mock
}

/** The entry ids the journal_entry_lines reads asked for. */
function lineReadEntryIds(findCalls: (table: string, method: string) => unknown[][]): unknown[] {
  return findCalls('journal_entry_lines', 'eq')
    .filter(([column]) => column === 'journal_entry_id')
    .map(([, id]) => id)
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('commitEntry with an id the company does not hold', () => {
  it('refuses it as not found before the ceiling reads a line or the commit RPC is called', async () => {
    const { supabase, tables, findCalls } = books()

    const refused = runWithActor(KEY, () => commitEntry(supabase as never, OWN_COMPANY, 'user-1', OTHER_DRAFT))

    await expect(refused).rejects.toBeInstanceOf(JournalEntryNotFoundError)
    await expect(refused).rejects.toMatchObject({ code: 'JOURNAL_ENTRY_NOT_FOUND' })
    // One read, scoped to the company; the other company's lines are never read.
    expect(tables()).toEqual(['journal_entries'])
    expect(findCalls('journal_entries', 'eq')).toContainEqual(['company_id', OWN_COMPANY])
    expect(lineReadEntryIds(findCalls)).toEqual([])
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('refuses it the same way for a person, whose commit reads no lines for a ceiling', async () => {
    const { supabase, tables } = books()

    const refused = runWithActor({ type: 'user', userId: 'user-1' }, () =>
      commitEntry(supabase as never, OWN_COMPANY, 'user-1', OTHER_DRAFT),
    )

    await expect(refused).rejects.toBeInstanceOf(JournalEntryNotFoundError)
    expect(tables()).toEqual(['journal_entries'])
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})

describe("commitEntry with the company's own draft", () => {
  it('commits it as before: the ceiling sums its own lines and the RPC posts it in the company', async () => {
    const { supabase, findCalls } = books(4000)

    const entry = await runWithActor(KEY, () => commitEntry(supabase as never, OWN_COMPANY, 'user-1', OWN_DRAFT))

    expect(entry).toMatchObject({ id: OWN_DRAFT })
    expect(supabase.rpc).toHaveBeenCalledTimes(1)
    expect(supabase.rpc).toHaveBeenCalledWith(
      'commit_journal_entry',
      expect.objectContaining({ p_company_id: OWN_COMPANY, p_entry_id: OWN_DRAFT, p_actor_type: 'api_key' }),
    )
    expect(lineReadEntryIds(findCalls)).toEqual([OWN_DRAFT])
  })

  it('still refuses it above the key\'s ceiling, with its own amount', async () => {
    const { supabase } = books(12000)

    const refused = runWithActor(KEY, () => commitEntry(supabase as never, OWN_COMPANY, 'user-1', OWN_DRAFT))

    await expect(refused).rejects.toMatchObject({ code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED', attempted: 12000, limit: 10000 })
    expect(supabase.rpc).not.toHaveBeenCalled()
  })
})

describe("the unattended ceiling's line read", () => {
  it("never reaches another company's lines", async () => {
    const { supabase, tables, findCalls } = books()

    expect(await entryDebitTotal(supabase as never, { companyId: OWN_COMPANY, entryId: OTHER_DRAFT })).toBe(0)
    expect(
      await entryUnattendedCeilingRefusal(supabase as never, { companyId: OWN_COMPANY, entryId: OTHER_DRAFT }, KEY),
    ).toBeNull()

    expect(tables()).not.toContain('journal_entry_lines')
    expect(lineReadEntryIds(findCalls)).toEqual([])
    expect(findCalls('journal_entries', 'eq')).toContainEqual(['company_id', OWN_COMPANY])
  })

  it('sums an entry in the company that holds it', async () => {
    const { supabase, findCalls } = books(4000)

    expect(await entryDebitTotal(supabase as never, { companyId: OWN_COMPANY, entryId: OWN_DRAFT })).toBe(4000)
    expect(await entryDebitTotal(supabase as never, { companyId: OTHER_COMPANY, entryId: OTHER_DRAFT })).toBe(OTHER_AMOUNT)
    expect(lineReadEntryIds(findCalls)).toEqual([OWN_DRAFT, OTHER_DRAFT])
  })
})

// A door other than commitEntry, with no company check of its own in front:
// the ceiling it asks reads the draft in the door's company, by the draft's id.
describe("commitStornoOrCorrectionDraft: the ceiling reads the door's own company", () => {
  it('refuses its own storno draft above the ceiling with its own amount, before the RPC', async () => {
    const { supabase, findCalls } = books(12000)

    const { error } = await runWithActor(KEY, () =>
      commitStornoOrCorrectionDraft(supabase as never, OWN_COMPANY, OWN_DRAFT),
    )

    expect(error).toMatchObject({ code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED', attempted: 12000, limit: 10000 })
    expect(findCalls('journal_entries', 'eq')).toEqual([
      ['id', OWN_DRAFT],
      ['company_id', OWN_COMPANY],
    ])
    expect(lineReadEntryIds(findCalls)).toEqual([OWN_DRAFT])
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it("reads none of another company's lines and states none of its amount", async () => {
    const { supabase, tables } = books()

    const { error } = await runWithActor(KEY, () =>
      commitStornoOrCorrectionDraft(supabase as never, OWN_COMPANY, OTHER_DRAFT),
    )

    // The ceiling finds no such draft in the company and sums nothing; the
    // RPC, asked in the company, refuses the id as not found.
    expect(error).toMatchObject({ message: `Draft journal entry not found: ${OTHER_DRAFT}` })
    expect(error).not.toMatchObject({ code: 'UNATTENDED_COMMIT_LIMIT_EXCEEDED' })
    expect(tables()).not.toContain('journal_entry_lines')
    expect(supabase.rpc).toHaveBeenCalledExactlyOnceWith(
      'commit_journal_entry',
      expect.objectContaining({ p_company_id: OWN_COMPANY, p_entry_id: OTHER_DRAFT }),
    )
  })
})
