import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { listAtoms, loadAtomById, loadAtomsAsSkills, loadReferenceById } from '../atoms'

/**
 * The three ways to read the atom registry agree: a list without bodies, one
 * atom by id, and every atom with its body. They differ in what they read, not
 * in which atoms they serve.
 */

interface Row {
  id: string
  tier: string
  title: string | null
  description: string
  sni_prefixes: string[] | null
  version: number
  reviewed_at: string | null
  updated_at: string
  body: string | null
  body_path: string
  is_active: boolean
  mcp_exposed: boolean
  parent_atom_id: string | null
}

function row(id: string, over: Partial<Row> = {}): Row {
  return {
    id, tier: 'horizontal', title: `Title ${id}`, description: `About ${id}.`, sni_prefixes: ['62.0'],
    version: 2, reviewed_at: null, updated_at: '2026-12-01T00:00:00+00:00',
    body: `# ${id}`, body_path: `.claude/skills/does-not-exist/${id}.md`,
    is_active: true, mcp_exposed: true, parent_atom_id: null, ...over,
  }
}

/** Filters the rows as the database would, and records the columns each query asked for. */
function registry(rows: Row[]) {
  const columns: string[] = []
  const client = {
    from: () => ({
      select: (selected: string) => {
        columns.push(selected)
        let found = rows as unknown as Record<string, unknown>[]
        const names = selected.split(',').map((name) => name.trim())
        const answer = () => found.map((r) => Object.fromEntries(names.map((name) => [name, r[name]])))
        const keep = (test: (r: Record<string, unknown>) => boolean) => {
          found = found.filter(test)
          return chain
        }
        const chain = {
          eq: (column: string, value: unknown) => keep((r) => r[column] === value),
          is: (column: string, value: unknown) => keep((r) => r[column] === value),
          // NULL <> '' is not true in SQL, so an absent body is left out too.
          neq: (column: string, value: unknown) => keep((r) => r[column] !== null && r[column] !== value),
          order: async () => ({ data: answer(), error: null }),
          maybeSingle: async () => ({ data: answer()[0] ?? null, error: null }),
        }
        return chain
      },
    }),
  }
  return { client: client as unknown as SupabaseClient, columns }
}

const ROWS = [
  row('horizontal/moms'),
  row('vertical/konsult-it', { tier: 'vertical' }),
  row('horizontal/withdrawn', { is_active: false }),
  row('horizontal/not-exposed', { mcp_exposed: false }),
  row('horizontal/moms/reference', { parent_atom_id: 'horizontal/moms' }),
  row('horizontal/empty', { body: '' }),
  row('horizontal/null', { body: null }),
]
const SERVED = ['horizontal/moms', 'vertical/konsult-it']

describe('reading the atom registry', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('lists the atoms loadAtomsAsSkills serves, without reading a body', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { client, columns } = registry(ROWS)

    const listed = await listAtoms(client)
    expect(columns.join()).not.toMatch(/body/)

    const full = await loadAtomsAsSkills(client)
    expect(listed.map((atom) => atom.slug)).toEqual(SERVED)
    expect(listed).toEqual(full.map(({ body: _body, ...rest }) => ({ ...rest, changedAt: '2026-12-01T00:00:00+00:00' })))
  })

  it('reads one atom as the whole list would return it, and nothing else by id', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { client } = registry(ROWS)
    const full = await loadAtomsAsSkills(client)

    for (const { id } of ROWS) {
      expect(await loadAtomById(client, id), id).toEqual(full.find((skill) => skill.slug === id) ?? null)
    }
    expect(await loadAtomById(client, 'horizontal/unknown')).toBeNull()
  })

  it('does not ask the database for an id it would refuse to look up', async () => {
    const { client, columns } = registry(ROWS)
    for (const id of ['', 'a'.repeat(20_000), 'horizontal/moms\u0000']) {
      expect(await loadAtomById(client, id)).toBeNull()
      expect(await loadReferenceById(client, id)).toBeNull()
    }
    expect(columns).toEqual([])
  })

  it('reports a failed read instead of answering that there is no such atom', async () => {
    const failing = {
      from: () => {
        const chain: Record<string, unknown> = {}
        for (const name of ['select', 'eq', 'is', 'neq']) chain[name] = () => chain
        chain.order = chain.maybeSingle = async () => ({ data: null, error: { message: 'timeout' } })
        return chain
      },
    } as unknown as SupabaseClient
    await expect(listAtoms(failing)).rejects.toThrow('timeout')
    await expect(loadAtomById(failing, 'horizontal/moms')).rejects.toThrow('timeout')
  })
})
