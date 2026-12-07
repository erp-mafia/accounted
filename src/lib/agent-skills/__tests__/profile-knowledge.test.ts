import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ShareClass, ShareEvent } from '@/lib/bolaget/types'
import { createTableMockSupabase } from '@/tests/helpers'
import { FAMANS_KNOWLEDGE, loadProfileKnowledge } from '../profile-knowledge'

type Result = { data: unknown; error?: { message: string } | null }

/** A client that answers each table with one result, whatever the filters; a table not named has no rows. */
function client(tables: Record<string, Result>): SupabaseClient {
  const mock = createTableMockSupabase(tables)
  return mock.supabase as unknown as SupabaseClient
}

const shareClass: ShareClass = {
  id: 'class-a', code: 'A', name: null, votes_per_share: 1,
  forbehall_samtycke: false, forbehall_forkop: false, forbehall_hembud: false, forbehall_omvandling: false, forbehall_inlosen: false,
  forbehall_text: null, bolagsordning_reference: null,
}

let n = 0
function ev(partial: Partial<ShareEvent> & Pick<ShareEvent, 'kind'>): ShareEvent {
  n += 1
  return {
    id: `e${n}`, event_number: n, event_date: '2025-01-10',
    share_class_id: shareClass.id, to_share_class_id: null, from_party_id: null, to_party_id: null,
    range_start: null, range_end: null, transfer_reason: null, price_total: null, ratio: null,
    aktiebrev_number: null, aktiebrev_action: null, counterparty_party_id: null, note_status: null,
    corrects_event_id: null, registered_on: null, decision_id: null, document_id: null, journal_entry_id: null,
    note: null, created_at: '2025-01-10T00:00:00Z',
    ...partial,
  }
}

/** The company founded with `owners` holders of `each` shares apiece. */
function founded(owners: number, each: number): ShareEvent[] {
  return Array.from({ length: owners }, (_, i) =>
    ev({ kind: 'bildande', to_party_id: `owner-${i + 1}`, range_start: i * each + 1, range_end: (i + 1) * each }))
}

function books(events: ShareEvent[], profile: Partial<Record<'horizontal_atoms' | 'vertical_atoms' | 'modifier_atoms', string[] | null>> | null = null): SupabaseClient {
  return client({
    agent_profiles: { data: profile, error: null },
    share_classes: { data: [shareClass], error: null },
    share_register_events: { data: events, error: null },
  })
}

describe('loadProfileKnowledge', () => {
  it('turns Fåmansbolag on for two owners with half the votes each, though the profile names no form item', async () => {
    const knowledge = await loadProfileKnowledge(books(founded(2, 500)), 'company-1')
    expect(knowledge.modifier_atoms).toEqual([FAMANS_KNOWLEDGE])
  })

  it('keeps what the profile names and never names Fåmansbolag twice', async () => {
    const profile = { horizontal_atoms: ['horizontal/swedish-vat'], vertical_atoms: ['vertical/konsult-it'], modifier_atoms: ['modifier/holding-ab', FAMANS_KNOWLEDGE] }
    expect(await loadProfileKnowledge(books(founded(1, 1000), profile), 'company-1')).toEqual(profile)
  })

  it('leaves it off when the four largest of ten equal owners hold 40 % of the votes', async () => {
    const knowledge = await loadProfileKnowledge(books(founded(10, 100), { modifier_atoms: ['modifier/holding-ab'] }), 'company-1')
    expect(knowledge.modifier_atoms).toEqual(['modifier/holding-ab'])
  })

  it('reads the aktiebok as it stands: owners who sold all their shares no longer count', async () => {
    const events = [
      ...founded(10, 100),
      ...Array.from({ length: 9 }, (_, i) => ev({ kind: 'overlatelse', event_date: '2025-06-01', from_party_id: `owner-${i + 2}`, to_party_id: 'owner-1', range_start: (i + 1) * 100 + 1, range_end: (i + 2) * 100, transfer_reason: 'kop' })),
    ]
    expect((await loadProfileKnowledge(books(events), 'company-1')).modifier_atoms).toEqual([FAMANS_KNOWLEDGE])
  })

  it('changes nothing for a company with no aktiebok, and without a profile row gives empty lists', async () => {
    expect(await loadProfileKnowledge(books([]), 'company-1')).toEqual({ horizontal_atoms: [], vertical_atoms: [], modifier_atoms: [] })
  })

  it('suggests nothing from an aktiebok whose entries do not replay', async () => {
    const events = [...founded(2, 500), ev({ kind: 'overlatelse', from_party_id: 'owner-1', to_party_id: 'owner-3', range_start: 400, range_end: 600, transfer_reason: 'kop' })]
    expect((await loadProfileKnowledge(books(events), 'company-1')).modifier_atoms).toEqual([])
  })

  it('throws when the profile cannot be read: what the agent gets is then not known', async () => {
    const down = { data: null, error: { message: 'pg-down' } }
    await expect(loadProfileKnowledge(client({ agent_profiles: down }), 'company-1')).rejects.toThrow(/Failed to load agent profile: pg-down/)
  })

  it('keeps the profile when the aktiebok cannot be read, and leaves Fåmansbolag to the profile', async () => {
    const down = { data: null, error: { message: 'pg-down' } }
    const profile = { horizontal_atoms: [], vertical_atoms: ['vertical/konsult-it'], modifier_atoms: ['modifier/holding-ab'] }
    for (const table of ['share_classes', 'share_register_events'] as const) {
      const knowledge = await loadProfileKnowledge(client({
        agent_profiles: { data: profile, error: null },
        share_classes: { data: [shareClass], error: null },
        share_register_events: { data: founded(2, 500), error: null },
        [table]: down,
      }), 'company-1')
      expect(knowledge).toEqual(profile)
    }
  })
})
