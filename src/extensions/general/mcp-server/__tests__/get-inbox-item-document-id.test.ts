import { beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { tools } from '../server'

/**
 * gnubok_get_inbox_item answers for the item's document id too. An upload's
 * document shares its inbox item's id, but a mail or WhatsApp arrival gives
 * its document an id of its own, so an agent that read document_id off
 * gnubok_list_inbox_items or gnubok_get_transaction and asked for it here met
 * a bare not-found, and asked again with the same id.
 */
const get = tools.find((candidate) => candidate.name === 'gnubok_get_inbox_item')!

const COMPANY_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const ITEM_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_ITEM_ID = '66666666-6666-4666-8666-666666666666'
// A mail arrival: the document has an id of its own.
const DOC_ID = '33333333-3333-4333-8333-333333333333'
const UNKNOWN_ID = '77777777-7777-4777-8777-777777777777'

const ITEM = { id: ITEM_ID, company_id: COMPANY_ID, status: 'received', source: 'email', document_id: DOC_ID }
const NO_ROWS = { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' }

type Call = { method: string; args: unknown[] }
const eqArg = (calls: Call[], column: string) => calls.find((c) => c.method === 'eq' && c.args[0] === column)?.args[1]

/**
 * The item read by its own id (single), the read of the items holding a
 * document (by document_id), every other read of the table empty.
 */
function inboxItems(holders: string[]): TableMockResolver {
  return (calls) => {
    if (calls.some((c) => c.method === 'single' || c.method === 'maybeSingle')) {
      const id = eqArg(calls, 'id')
      if (id === ITEM_ID) return { data: ITEM }
      if (typeof id === 'string' && !/^[0-9a-f-]{36}$/.test(id)) {
        return { data: null, error: { code: '22P02', message: `invalid input syntax for type uuid: "${id}"` } }
      }
      return { data: null, error: NO_ROWS }
    }
    if (eqArg(calls, 'document_id') === DOC_ID) return { data: holders.map((id) => ({ id })) }
    return { data: [] }
  }
}

function run(inboxItemId: unknown, holders: string[] = [ITEM_ID]) {
  const mock = createTableMockSupabase({ invoice_inbox_items: inboxItems(holders) })
  return { mock, result: get.execute({ inbox_item_id: inboxItemId }, COMPANY_ID, USER_ID, mock.supabase as never) }
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('gnubok_get_inbox_item by the document id', () => {
  it('keeps its schema: the document id is accepted, not advertised', () => {
    expect(Object.keys((get.inputSchema as { properties: Record<string, unknown> }).properties)).toEqual(['inbox_item_id'])
  })

  it('answers for its own id as before, without looking for a holder', async () => {
    const { mock, result } = run(ITEM_ID)
    await expect(result).resolves.toMatchObject({ id: ITEM_ID, document_id: DOC_ID })
    expect(mock.findCalls('invoice_inbox_items', 'eq').some((args) => args[0] === 'document_id')).toBe(false)
  })

  it('answers for the document id of a mail arrival with the item that holds it', async () => {
    const { mock, result } = run(DOC_ID)
    await expect(result).resolves.toMatchObject({ id: ITEM_ID, document_id: DOC_ID })
    // The holder is looked up in the caller's company only.
    const holderRead = mock.findCalls('invoice_inbox_items', 'eq')
    expect(holderRead).toContainEqual(['document_id', DOC_ID])
    expect(holderRead.filter((args) => args[0] === 'company_id').every((args) => args[1] === COMPANY_ID)).toBe(true)
  })

  it('refuses a document two items hold, naming both', async () => {
    const { result } = run(DOC_ID, [ITEM_ID, OTHER_ITEM_ID])
    const err = await result.catch((e: unknown) => e)
    expect(getStructuredError(err).code).toBe('VALIDATION_ERROR')
    expect((err as Error).message).toContain(ITEM_ID)
    expect((err as Error).message).toContain(OTHER_ITEM_ID)
  })

  it('answers an id that is neither with the typed inbox item refusal, which points to the list', async () => {
    const { result } = run(UNKNOWN_ID)
    const err = await result.catch((e: unknown) => e)
    const structured = getStructuredError(err)
    expect(structured.code).toBe('INBOX_ITEM_NOT_FOUND')
    expect((err as Error).message).toContain(UNKNOWN_ID)
    expect(structured.remediation?.tool).toBe('gnubok_list_inbox_items')
  })

  it('answers a truncated id with the same refusal, without a holder lookup', async () => {
    const truncated = '3f6397d4-287f-42a2-810d-a87e2e3f405'
    const { mock, result } = run(truncated)
    const err = await result.catch((e: unknown) => e)
    expect(getStructuredError(err).code).toBe('INBOX_ITEM_NOT_FOUND')
    expect((err as Error).message).toContain(truncated)
    expect(mock.findCalls('invoice_inbox_items', 'eq').some((args) => args[0] === 'document_id')).toBe(false)
  })

  it('throws a database failure as itself, never as a wrong id', async () => {
    const mock = createTableMockSupabase({
      invoice_inbox_items: { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } },
    })
    const err = await get.execute({ inbox_item_id: ITEM_ID }, COMPANY_ID, USER_ID, mock.supabase as never).catch((e: unknown) => e)
    expect((err as { code?: string }).code).toBe('57014')
  })
})
