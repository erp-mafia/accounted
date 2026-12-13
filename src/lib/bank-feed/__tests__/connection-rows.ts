import type { TableMockResolver } from '@/tests/helpers'

type Row = Record<string, unknown>

/** What a PostgREST filter names: a column, or a key of a jsonb one ('consent_attempt->>listing_consent_id'). */
function valueAt(row: Row, column: string): unknown {
  const [name, key] = column.split('->>')
  const value = row[name]
  return (key ? (value as Row | null | undefined)?.[key] : value) ?? null
}

/**
 * bank_connections answering from `rows` with the writes applied, as that
 * table's one resolver in createTableMockSupabase: a step reads what the one
 * before it wrote, and a conditional write misses a row that has changed
 * since it was read. As the table's triggers have it, an update moves
 * updated_at, and a write that adds or removes a connection or changes its
 * status takes the company's lock, and is refused while another holds it.
 * `meanwhile` runs once, after the first read: what another session does
 * before the first write.
 */
export function connectionRows(rows: Row[], meanwhile?: () => void): TableMockResolver {
  const locked = new Set<unknown>()
  let interruption = meanwhile
  let writes = 0
  return async (chain) => {
    const holds = (row: Row) =>
      chain.every(({ method, args }) => {
        const [column, value] = args as [string, unknown]
        if (method === 'eq' || method === 'is') return valueAt(row, column) === value
        if (method === 'in') return (value as unknown[]).includes(valueAt(row, column))
        if (method === 'or') return column.split(',').some((term) => valueAt(row, term.replace('.not.is.null', '')) !== null)
        return true
      })
    const write = chain.find(({ method }) => ['insert', 'update', 'delete'].includes(method))
    const payload = (write?.args[0] ?? {}) as Row
    const hit: Row[] = write?.method === 'insert' ? [{ id: 'new', ...payload }] : rows.filter(holds)

    if (write && (write.method !== 'update' || 'status' in payload)) {
      const companies = hit.map((row) => row.company_id)
      if (companies.some((company) => locked.has(company))) return { data: null, error: { code: 'PT409', message: 'CASH_ACCOUNT_OPERATION_BUSY' } }
      companies.forEach((company) => locked.add(company))
      await new Promise((resolve) => setImmediate(resolve))
      companies.forEach((company) => locked.delete(company))
    }
    if (write?.method === 'insert') rows.push(...hit)
    if (write?.method === 'update') for (const row of hit) Object.assign(row, payload, { updated_at: `write-${++writes}` })
    if (write?.method === 'delete') for (const row of hit) rows.splice(rows.indexOf(row), 1)

    const data = hit.map((row) => structuredClone(row))
    if (!write) {
      interruption?.()
      interruption = undefined
    }
    return { data: chain.some(({ method }) => method === 'single' || method === 'maybeSingle') ? (data[0] ?? null) : data, error: null }
  }
}
