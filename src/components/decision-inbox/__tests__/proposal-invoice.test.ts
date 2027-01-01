import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drawn, json, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

const swr = vi.hoisted(() => ({ data: undefined as unknown, asked: [] as unknown[] }))
vi.mock('swr', () => ({
  default: (key: unknown) => {
    swr.asked.push(key)
    return { data: key ? swr.data : undefined, error: undefined, mutate: async () => {} }
  },
  useSWRConfig: () => ({ mutate: async () => {} }),
}))
vi.mock('next-intl', () => {
  const t = (key: string, values?: { reason?: string }) => (values?.reason ? `${key}: ${values.reason}` : key)
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))
vi.mock('@/components/pending-operations/use-account-names', () => ({ useAccountNamesSource: () => new Map() }))
vi.mock('@/lib/attribution/use-attribution', () => ({ useAttribution: () => ({ format: () => null }) }))
const toast = vi.hoisted(() => vi.fn())
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast }), toast }))
const sayUnlessShown = vi.hoisted(() => vi.fn())
vi.mock('@/components/ui/lost-failure', async (importOriginal) => ({ ...(await importOriginal<object>()), sayUnlessShown }))

import { AttestInPlace } from '@/components/supplier-invoices/attest/AttestInPlace'
import type { StageContext } from '../stage-context'
import ProposalStage from '../stages/ProposalStage'

/** A proposal about a supplier invoice in the Inkorg: named for what it does, booked and attested in one press. */

const REGISTERS = {
  kind: 'registers', supplier_name: 'Exempel Kontor AB', supplier_invoice_number: '4471', due: '2098-06-14', books_on: '2098-05-15', attest: true,
  facts: { what: 'Papper', accounts: [{ account: '6110', amount: 1000, name: 'Kontorsmateriel' }], accounts_currency: 'SEK', reason: { kind: 'first' }, booked: null, looks_paid: null },
}
const proposal = (operation_type: string, params: object) => ({ id: 'op', status: 'pending', operation_type, title: 'Faktura', params, preview_data: { total: 1250, currency: 'SEK' }, risk_level: 'medium', actor_type: 'mcp_oauth', created_at: '2026-12-01T10:00:00Z' })
const handled = vi.fn(async () => {})
const open = (op: object) =>
  renderHook(
    () =>
      ProposalStage({
        operationId: 'op',
        ctx: { read: { proposals: new Map([['op', op]]), refreshAttests: async () => {} }, canWrite: true, handled, approving: new Set(), approvalResults: {}, setApproving: () => {}, setApprovalFailure: () => {} } as unknown as StageContext,
      }),
    undefined,
  )
const registering = () => open(proposal('create_supplier_invoice_from_inbox', { inbox_item_id: 'item-1' }))
const primary = (page: Page) => drawn(page.current).find((el) => el.props.primary)!.props.primary
let calls: string[]
const answerWith = (approve: Response) =>
  vi.stubGlobal('fetch', async (url: string, init?: { method?: string }) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`)
    return url.endsWith('/commit') ? json(200, { data: { supplier_invoice_id: 'inv-1' } }) : approve
  })

beforeEach(() => {
  vi.clearAllMocks()
  calls = []
  swr.data = REGISTERS
  swr.asked = []
})
afterEach(() => vi.unstubAllGlobals())

describe('an invoice the approval registers', () => {
  it('names the button for what it does, and waits for the read to name it', async () => {
    const label = async (read: unknown) => {
      swr.data = read
      const page = await registering()
      const { label: text, disabled } = primary(page)
      await page.unmount()
      return [text, disabled]
    }
    expect(await label(REGISTERS)).toEqual(['book_and_approve', false])
    expect(await label({ ...REGISTERS, attest: false })).toEqual(['book', false])
    expect(await label({ ...REGISTERS, attest: false, books_on: null })).toEqual(['register', false])
    expect((await label(undefined))[1]).toBe(true)
    expect(await label(null)).toEqual(['approve_amount', false])
  })

  it('books and attests it in one press, and says so once', async () => {
    const page = await registering()
    answerWith(json(200, { data: { attest: { approved: true, remaining: [] } } }))
    await page.act(() => primary(page).onClick())
    expect(calls).toEqual(['POST /api/pending-operations/op/commit', 'POST /api/supplier-invoices/inv-1/approve'])
    expect(toast.mock.calls.map(([said]) => said.title)).toEqual(['done_attested'])
    expect(handled).toHaveBeenCalledWith('proposal')
    await page.unmount()
  })

  it('says it is booked but not attested when the attest is refused, and leaves the list all the same', async () => {
    const page = await registering()
    answerWith(json(409, { error: { code: 'ATTEST_NOT_PENDING', message: 'Den är redan betald.' } }))
    await page.act(() => primary(page).onClick())
    expect(sayUnlessShown).toHaveBeenCalledWith(expect.stringMatching(/^Exempel Kontor AB · booked_not_attested: /))
    expect(toast).not.toHaveBeenCalled()
    expect(handled).toHaveBeenCalledWith('proposal')
    await page.unmount()
  })

  it('only books where the approver may not attest it', async () => {
    swr.data = { ...REGISTERS, attest: false }
    const page = await registering()
    answerWith(json(200, {}))
    await page.act(() => primary(page).onClick())
    expect(calls).toEqual(['POST /api/pending-operations/op/commit'])
    await page.unmount()
  })
})

it('an invoice the proposal asks for the attest of is answered in the attest view itself', async () => {
  const invoice = { supplier_invoice_id: 'inv-1', supplier_name: 'Exempel Kontor AB', supplier_invoice_number: '4471', arrival_number: 7, total: 1250, currency: 'SEK', due_date: '2098-06-14' }
  swr.data = { kind: 'attests', invoice }
  const page = await open(proposal('approve_supplier_invoice', { supplier_invoice_id: 'inv-1' }))
  const view = page.current as { type: unknown; props: { invoice: object; onDecided: () => void } }
  expect(view.type).toBe(AttestInPlace)
  expect(view.props.invoice).toBe(invoice)
  await page.act(() => view.props.onDecided())
  expect(handled).toHaveBeenCalledWith('proposal')
  await page.unmount()
})

it('asks about no other proposal', async () => {
  const page = await open(proposal('categorize_transaction', { transaction_id: 't' }))
  expect(swr.asked.filter((key) => String(key).includes('/api/pending-operations/'))).toEqual([])
  expect(primary(page).label).toBe('approve_amount')
  await page.unmount()
})
