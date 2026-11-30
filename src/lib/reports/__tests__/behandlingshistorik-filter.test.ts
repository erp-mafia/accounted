import { describe, it, expect } from 'vitest'
import {
  actorKindsPresent,
  behandlingshistorikActorKind,
  behandlingshistorikRows,
  filterBehandlingshistorik,
  matchesBehandlingshistorikSearch,
} from '../behandlingshistorik-filter'
import { collectionDecisionEvent, commitEventFromEntry, rattelseEvent } from '../behandlingshistorik'
import type { BehandlingshistorikActorType, BehandlingshistorikEvent } from '../behandlingshistorik-types'

let seq = 0
function event(overrides: Partial<BehandlingshistorikEvent> = {}): BehandlingshistorikEvent {
  seq += 1
  return {
    id: `ev-${seq}`,
    occurred_at: '2026-03-10T09:30:00.000Z',
    category: 'verifikation',
    code: 'journal_entry.committed',
    event: 'Verifikation bokförd',
    object: 'A413',
    actor: { type: 'user', user_id: 'user-1', label: 'anna@example.se' },
    details: ['Datum: 2026-03-09', 'Text: Hyra mars'],
    source: 'journal_entries',
    count: 1,
    ...overrides,
  }
}

function actor(type: BehandlingshistorikActorType, label: string): BehandlingshistorikEvent['actor'] {
  return { type, user_id: 'user-1', label }
}

const baseEntry = {
  id: 'entry-1',
  voucher_series: 'A',
  voucher_number: 12,
  entry_date: '2026-03-09',
  description: 'Hyra mars',
  source_type: 'manual',
  status: 'posted',
  committed_at: '2026-03-10T09:30:00.000Z',
  user_id: 'user-1',
  committed_actor_type: null,
  committed_actor_label: null,
  commit_method: 'user_accept',
  reverses_id: null,
  correction_of_id: null,
}

describe('behandlingshistorikActorKind', () => {
  it('reads a signed-in person as a person', () => {
    expect(behandlingshistorikActorKind(event())).toBe('person')
  })

  it('reads every key, connection, the assistant and a service account as an agent', () => {
    for (const type of ['api_key', 'mcp_oauth', 'agent_chat', 'service_account'] as const) {
      expect(behandlingshistorikActorKind(event({ actor: actor(type, 'Claude åt anna@example.se') }))).toBe('agent')
    }
  })

  it('reads a scheduled run and the system as rules and system', () => {
    expect(behandlingshistorikActorKind(event({ actor: actor('cron', 'Schemalagd körning') }))).toBe('system')
    expect(behandlingshistorikActorKind(event({ actor: actor('system', 'Systemet: Arkiv') }))).toBe('system')
  })

  it('reads every event of the Import category as an import, whoever started it', () => {
    expect(behandlingshistorikActorKind(event({ category: 'import', code: 'sie_import.completed', event: 'SIE-fil importerad' }))).toBe('import')
    expect(
      behandlingshistorikActorKind(event({ category: 'import', code: 'sie_import.undone', actor: actor('mcp_oauth', 'Claude åt anna@example.se') })),
    ).toBe('import')
  })

  it('reads a verifikat an SIE import wrote as an import, also when an agent submitted the file', () => {
    const imported = commitEventFromEntry({
      ...baseEntry,
      source_type: 'import',
      commit_method: 'migration',
      committed_actor_type: 'mcp_oauth',
      committed_actor_label: 'SIE import: Claude (Anthropic)',
    })!
    expect(behandlingshistorikActorKind(imported)).toBe('import')
  })

  it('reads the storno of an SIE undo and a verifikat booked here by who did it', () => {
    const undo = commitEventFromEntry({
      ...baseEntry,
      source_type: 'storno',
      reverses_id: 'imported-1',
      commit_method: 'migration',
      committed_actor_type: 'api_key',
      committed_actor_label: 'SIE undo: Nyckel',
    })!
    expect(behandlingshistorikActorKind(undo)).toBe('agent')
    expect(behandlingshistorikActorKind(commitEventFromEntry(baseEntry)!)).toBe('person')
  })

  it('reads the correction history an SIE file carried as an import', () => {
    const ev = rattelseEvent(
      {
        id: 'r1',
        journal_entry_id: 'entry-1',
        rattelse_type: 'lines',
        old_description: null,
        new_description: null,
        old_entry_date: null,
        new_entry_date: null,
        struck_lines: [],
        added_lines: [],
        actor: null,
        created_at: '2026-03-11T08:00:00Z',
        source: 'sie_import',
        sie_import_id: 'import-1',
        external_signature: null,
      },
      new Map([['entry-1', baseEntry]]),
    )
    expect(behandlingshistorikActorKind(ev)).toBe('import')
  })

  it("keeps a person's decision on an agent's proposal the person's", () => {
    const ev = collectionDecisionEvent(
      {
        id: 'cd-1',
        case_id: 'case-1',
        occurred_at: '2026-03-20T10:00:00.000Z',
        label: 'approve_step',
        actor_user_id: 'user-2',
        raw: { action: 'approve_step', channel: 'agent' },
      },
      undefined,
    )
    expect(ev.details).toContain('Föreslaget av en agent eller API-nyckel')
    expect(behandlingshistorikActorKind(ev)).toBe('person')
  })
})

describe('matchesBehandlingshistorikSearch', () => {
  it('finds the voucher whatever the spacing and case', () => {
    const ev = event({ object: 'A413' })
    expect(matchesBehandlingshistorikSearch(ev, 'A 413')).toBe(true)
    expect(matchesBehandlingshistorikSearch(ev, 'a413')).toBe(true)
    expect(matchesBehandlingshistorikSearch(ev, '  a  4 1 3 ')).toBe(true)
    expect(matchesBehandlingshistorikSearch(event({ object: 'A 413' }), 'A413')).toBe(true)
    expect(matchesBehandlingshistorikSearch(ev, 'A414')).toBe(false)
  })

  it('reads the event, the file it concerns, who did it and the details', () => {
    expect(matchesBehandlingshistorikSearch(event({ event: 'Underlag borttaget', object: 'Kvitto mars.pdf' }), 'kvittomars')).toBe(true)
    expect(matchesBehandlingshistorikSearch(event(), 'verifikation bokförd')).toBe(true)
    expect(matchesBehandlingshistorikSearch(event(), 'ANNA@')).toBe(true)
    expect(matchesBehandlingshistorikSearch(event({ actor: actor('mcp_oauth', 'Claude åt anna@example.se') }), 'claude')).toBe(true)
    expect(matchesBehandlingshistorikSearch(event(), 'hyra mars')).toBe(true)
  })

  it('folds the non-breaking spaces of an amount like any other space', () => {
    const ev = event({ details: ['Tillagda rader (1): 6540 D 12 500,00'] })
    expect(matchesBehandlingshistorikSearch(ev, '12 500')).toBe(true)
    expect(matchesBehandlingshistorikSearch(ev, '12500,00')).toBe(true)
  })

  it('never runs from one field into the next', () => {
    // event "Verifikation bokförd" + object "A413": "bokfördA413" spans two fields.
    expect(matchesBehandlingshistorikSearch(event(), 'bokförd A413')).toBe(false)
  })

  it('finds every event when nothing, or only spaces, is typed', () => {
    expect(matchesBehandlingshistorikSearch(event(), '')).toBe(true)
    expect(matchesBehandlingshistorikSearch(event(), '   ')).toBe(true)
  })

  it('handles an event with nothing it concerns', () => {
    expect(matchesBehandlingshistorikSearch(event({ object: null }), 'A413')).toBe(false)
  })
})

describe('filterBehandlingshistorik', () => {
  const rows = behandlingshistorikRows([
    event({ id: 'p-ver', object: 'A1' }),
    event({ id: 'a-ver', object: 'A2', actor: actor('api_key', 'Lager åt anna@example.se') }),
    event({ id: 'p-kp', category: 'kontoplan', code: 'account.created', event: 'Konto skapat', object: '1930' }),
    event({ id: 's-ovr', category: 'ovrigt', code: 'system.release', event: 'Ny programversion i drift', object: 'v1', actor: actor('system', 'Systemet') }),
    event({ id: 'i-imp', category: 'import', code: 'sie_import.completed', event: 'SIE-fil importerad', object: 'bok.se' }),
  ])
  const ids = (r: ReturnType<typeof filterBehandlingshistorik>) => r.rows.map((row) => row.event.id)

  it('lets everything through with no filter, in order', () => {
    const result = filterBehandlingshistorik(rows, { category: 'all', kind: 'all', search: '' })
    expect(ids(result)).toEqual(['p-ver', 'a-ver', 'p-kp', 's-ovr', 'i-imp'])
    expect(result.categoryCounts).toMatchObject({ all: 5, verifikation: 2, kontoplan: 1, ovrigt: 1, import: 1, beslut: 0 })
    expect(result.kindCounts).toEqual({ all: 5, person: 2, agent: 1, system: 1, import: 1 })
  })

  it('narrows by kind, and the category counts follow it', () => {
    const result = filterBehandlingshistorik(rows, { category: 'all', kind: 'person', search: '' })
    expect(ids(result)).toEqual(['p-ver', 'p-kp'])
    expect(result.categoryCounts).toMatchObject({ all: 2, verifikation: 1, kontoplan: 1, ovrigt: 0, import: 0 })
    // The kind's own counts ignore the kind: each says what choosing it would show.
    expect(result.kindCounts).toEqual({ all: 5, person: 2, agent: 1, system: 1, import: 1 })
  })

  it('narrows by category, and the kind counts follow it', () => {
    const result = filterBehandlingshistorik(rows, { category: 'verifikation', kind: 'all', search: '' })
    expect(ids(result)).toEqual(['p-ver', 'a-ver'])
    expect(result.kindCounts).toEqual({ all: 2, person: 1, agent: 1, system: 0, import: 0 })
    expect(result.categoryCounts.all).toBe(5)
  })

  it('combines category, kind and search, and both sets of counts follow the search', () => {
    const result = filterBehandlingshistorik(rows, { category: 'verifikation', kind: 'agent', search: 'a 2' })
    expect(ids(result)).toEqual(['a-ver'])
    expect(result.categoryCounts).toMatchObject({ all: 1, verifikation: 1 })
    expect(result.kindCounts).toEqual({ all: 1, person: 0, agent: 1, system: 0, import: 0 })
  })

  it('answers no rows when nothing matches', () => {
    const result = filterBehandlingshistorik(rows, { category: 'all', kind: 'all', search: 'finns inte' })
    expect(result.rows).toEqual([])
    expect(result.categoryCounts.all).toBe(0)
    expect(result.kindCounts.all).toBe(0)
  })
})

describe('actorKindsPresent', () => {
  it('lists the kinds that occur, in the filter order', () => {
    const rows = behandlingshistorikRows([
      event({ category: 'import', code: 'sie_import.completed' }),
      event(),
      event({ actor: actor('cron', 'Schemalagd körning') }),
    ])
    expect(actorKindsPresent(rows)).toEqual(['person', 'system', 'import'])
    expect(actorKindsPresent([])).toEqual([])
  })
})
