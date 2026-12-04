/**
 * insertStagedOperation stores a staged title as its Swedish text (title)
 * and its message (title_i18n, migration 20261204002000), and stages without
 * the message while the column is not there yet: the code is live a few
 * minutes before the migration runs.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { insertStagedOperation, type StagedOperationInsert } from '../stage'
import { stagedTitle } from '../staged-title'
import { writeWithTitleMessages } from '../staged-title-column'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never

const insertEcho: TableMockResolver = (calls) => {
  const insert = calls.find((c) => c.method === 'insert')
  if (!insert) return { data: null }
  return { data: { id: 'op-1', ...(insert.args[0] as Record<string, unknown>) } }
}

const INPUT: StagedOperationInsert = {
  companyId: COMPANY,
  userId: 'user-1',
  operationType: 'create_customer',
  title: stagedTitle('create_customer')`Ny kund: ${'Acme AB'}`,
  params: { name: 'Acme AB' },
  previewData: { name: 'Acme AB' },
  actor: { type: 'api_key', id: 'key-1', label: 'Live Key' },
}

const missing = (column: string) => ({
  data: null,
  error: { code: 'PGRST204', message: `Could not find the '${column}' column of 'pending_operations' in the schema cache` },
})

describe('insertStagedOperation title message', () => {
  beforeEach(() => vi.clearAllMocks())

  it('stores the Swedish text and the message beside it', async () => {
    const mock = createTableMockSupabase({ pending_operations: insertEcho })
    const { row } = await insertStagedOperation(mock.supabase as unknown as SupabaseClient, INPUT, log)
    expect(mock.payloads('pending_operations', 'insert')).toEqual([
      expect.objectContaining({ title: 'Ny kund: Acme AB', title_i18n: { key: 'create_customer', values: ['Acme AB'] } }),
    ])
    expect(row).toMatchObject({ title: 'Ny kund: Acme AB' })
  })

  it('stages without the message while the column is missing', async () => {
    const mock = createTableMockSupabase({
      pending_operations: (calls) => {
        const payload = calls.find((c) => c.method === 'insert')?.args[0] as Record<string, unknown> | undefined
        return payload && 'title_i18n' in payload ? missing('title_i18n') : insertEcho(calls)
      },
    })
    const { row } = await insertStagedOperation(mock.supabase as unknown as SupabaseClient, INPUT, log)
    const payloads = mock.payloads('pending_operations', 'insert')
    expect(payloads).toHaveLength(2)
    expect(payloads[1]).not.toHaveProperty('title_i18n')
    expect(payloads[1]).toMatchObject({ title: 'Ny kund: Acme AB' })
    expect(row).toMatchObject({ id: 'op-1', title: 'Ny kund: Acme AB' })
  })

  it('leaves another missing column to its own wrapper', async () => {
    const write = vi.fn().mockResolvedValue(missing('agent_reason'))
    await expect(writeWithTitleMessages(write)).resolves.toEqual(missing('agent_reason'))
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith(true)
  })
})
