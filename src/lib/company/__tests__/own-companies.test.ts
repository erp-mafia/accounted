import { describe, expect, it, vi } from 'vitest'
import { ownCompaniesWithOrgNumber } from '../own-companies'

interface Stored {
  id: string
  name?: string
  created_at?: string | null
  /** companies.org_number, as it is stored. */
  org_number?: string | null
  archived_at?: string | null
  /** The company_settings row; null when the company has none. */
  settings?: { company_name?: string | null; org_number?: string | null } | null
}

/** The user's company_members rows, answered a page at a time as PostgREST does. */
function database(companies: Stored[], error: { message: string } | null = null) {
  const filters: Array<[string, unknown]> = []
  const ordered: string[] = []
  const query = {
    select: () => query,
    eq: (column: string, value: unknown) => {
      filters.push([column, value])
      return query
    },
    is: (column: string, value: unknown) => {
      filters.push([column, value])
      return query
    },
    order: (column: string) => {
      ordered.push(column)
      return query
    },
    range: async (from: number, to: number) => {
      const live = companies.filter((c) => !filters.some(([column]) => column === 'companies.archived_at') || !c.archived_at)
      const rows = live.slice(from, to + 1).map((c) => ({
        role: 'owner',
        companies: {
          id: c.id,
          name: c.name ?? 'Exempel AB',
          created_at: c.created_at ?? null,
          org_number: c.org_number ?? null,
          archived_at: c.archived_at ?? null,
          company_settings: c.settings ? { company_name: null, org_number: null, ...c.settings } : null,
        },
      }))
      return error ? { data: null, error } : { data: rows, error: null }
    },
  }
  return { filters, ordered, client: { from: vi.fn(() => query) } as never }
}

const ids = async (companies: Stored[], orgNumber: string) =>
  (await ownCompaniesWithOrgNumber(database(companies).client, 'user-1', orgNumber)).map((company) => company.id)

describe('ownCompaniesWithOrgNumber', () => {
  it('recognises a company in either stored copy of the number, however it is written', async () => {
    const companies: Stored[] = [
      { id: 'a-plain', org_number: '5560125790', settings: { org_number: '5560125790' } },
      { id: 'b-hyphen', org_number: '556012-5790' },
      { id: 'c-twelve', org_number: '165560125790' },
      // Brought in from another system: the company row never got the number.
      { id: 'd-settings', org_number: null, settings: { org_number: '556012-5790' } },
      { id: 'e-empty', org_number: '', settings: { org_number: '5560125790' } },
      { id: 'f-other', org_number: '5591715734', settings: { org_number: '5591715734' } },
      { id: 'g-none', org_number: null, settings: { org_number: '' } },
      { id: 'h-no-settings' },
    ]
    expect(await ids(companies, '5560125790')).toEqual(['a-plain', 'b-hyphen', 'c-twelve', 'd-settings', 'e-empty'])
  })

  it("recognises a sole trader's own firm by the 10 digits, stored with or without the century", async () => {
    const companies: Stored[] = [
      { id: 'a', org_number: '8406012388' },
      { id: 'b', org_number: '19840601-2388' },
      { id: 'c', org_number: '8507162389' },
    ]
    expect(await ids(companies, '8406012388')).toEqual(['a', 'b'])
  })

  it('goes by the number that counts when the two copies differ', async () => {
    const companies: Stored[] = [{ id: 'a', org_number: '5560125790', settings: { org_number: '5591715734' } }]
    expect(await ids(companies, '5560125790')).toEqual([])
    expect(await ids(companies, '5591715734')).toEqual(['a'])
  })

  it('leaves out an archived company, so the user can start it again', async () => {
    const companies: Stored[] = [{ id: 'a', org_number: '5560125790', archived_at: '2026-11-01T00:00:00Z' }]
    expect(await ids(companies, '5560125790')).toEqual([])
  })

  it('finds a company beyond the first page of a long client list', async () => {
    const clients = Array.from({ length: 1000 }, (_, n): Stored => ({ id: `client-${n}`, org_number: '5591715734' }))
    const { client, ordered } = database([...clients, { id: 'last', org_number: '5560125790' }])
    expect((await ownCompaniesWithOrgNumber(client, 'user-1', '5560125790')).map((company) => company.id)).toEqual(['last'])
    // The pages fit together only when both are read in the same order.
    expect(ordered).toEqual(['company_id', 'company_id'])
  })

  it("asks for the user's own memberships and sends the database no number", async () => {
    const { client, filters } = database([])
    await ownCompaniesWithOrgNumber(client, 'user-1', '8406012388')
    expect(filters).toEqual([
      ['user_id', 'user-1'],
      ['companies.archived_at', null],
    ])
  })

  it('throws when the memberships cannot be read: that is not "none"', async () => {
    const { client } = database([], { message: 'connection reset' })
    await expect(ownCompaniesWithOrgNumber(client, 'user-1', '5560125790')).rejects.toThrow('connection reset')
  })
})
