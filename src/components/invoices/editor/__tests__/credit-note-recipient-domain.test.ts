/**
 * The credit note's own send step names a recipient domain that takes no mail,
 * as the send steps of an invoice do.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { drawn, held, json, textOf, type Drawn } from '@/tests/drawn'
import { createRowsMockSupabase, makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { renderHook } from '@/tests/render-hook'

const { books } = vi.hoisted(() => ({ books: {} as Record<string, Record<string, unknown>[]> }))

vi.mock('next-intl', () => {
  const t = (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key)
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => {
  const router = { push: () => {}, replace: () => {} }
  return { useRouter: () => router }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/contexts/CompanyContext', () => {
  const company = { id: 'company-1', entity_type: 'aktiebolag' }
  return { useCompany: () => ({ company, role: 'owner', isSandbox: false }), useEmailSending: () => true }
})
vi.mock('@/lib/supabase/client', () => ({ createClient: () => createRowsMockSupabase(books).supabase }))
vi.mock('@/components/invoices/editor/use-editor-previews', () => ({ useInvoicePdfPreview: () => ({ missing: [], pageCount: 1, error: null }) }))
vi.mock('@/lib/reference-data/hooks', () => {
  const settings = makeCompanySettings({ entity_type: 'aktiebolag', invoice_email_cc_addresses: ['arkiv@arkviet.se'] })
  return { useCompanySettings: () => ({ settings, error: null }) }
})

import { NoMailDomainsNotice } from '@/components/invoices/NoMailDomainsNotice'
import { CreditNoteEditor } from '../CreditNoteEditor'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const customer = makeCustomer({ id: 'customer-1', email: 'faktura@exmaple.se' })
  const item = {
    id: 'item-1', invoice_id: 'invoice-1', sort_order: 0, line_type: 'product', description: 'Arbete', quantity: 1, unit: 'st',
    unit_price: 10000, line_total: 10000, vat_rate: 25, vat_amount: 2500, article_id: null, revenue_account: null, deduction_type: null,
  }
  books.invoices = [{ ...makeInvoice({ id: 'invoice-1', status: 'sent' }), customer, items: [item] }]
  vi.stubGlobal('fetch', async () => json(200, { data: { domains: [{ status: 'no_mail' }, { status: 'no_mail' }] } }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function openCreditNote() {
  const page = await renderHook(() => CreditNoteEditor({ invoiceId: 'invoice-1' }), undefined)
  await page.act(() => vi.advanceTimersByTimeAsync(0).then(() => {}))
  const find = (matches: (el: Drawn) => boolean) => drawn(page.current).find(matches)?.props
  const propsOf = (name: string) => find((el) => (el.type as { name?: string }).name === name)
  const reason = () => find((el) => el.props.id === 'credit-reason')!
  /** Opens the confirm of one of the ways of sending. */
  const send = async (way: string) => {
    const { channels, actions } = propsOf('InvoiceEditorShell')!.renderTopBar(null).props.menu
    await page.act(() => [...channels, ...actions].find(({ key }: { key: string }) => key === way).onSelect())
    expect(propsOf('SendConfirmDialog')).toMatchObject({ open: true })
  }
  return { page, propsOf, reason, send }
}

it.each([
  ['email', 'recipient_domains_no_mail {"domains":"exmaple.se, arkviet.se"}'],
  // By hand it goes where the person sends it: to the customer's own address.
  ['manual', 'recipient_domain_no_mail {"domain":"exmaple.se"}'],
  ['create', null],
])('a credit note sent with %s', async (way, said) => {
  const { page, propsOf, send } = await openCreditNote()
  await send(way)

  const notice = propsOf('NoMailDomainsNotice') as Parameters<typeof NoMailDomainsNotice>[0] | undefined
  if (said === null) {
    expect(notice).toBeUndefined()
  } else {
    const line = await renderHook(() => NoMailDomainsNotice(notice!), undefined)
    await line.act(() => vi.advanceTimersByTimeAsync(1000).then(() => {}))
    expect(textOf(line.current)).toBe(said)
    await line.unmount()
  }
  await page.unmount()
})

it("the customer's card opens over the credit note, which keeps what is typed and sends to the address saved there", async () => {
  const { page, propsOf, reason, send } = await openCreditNote()
  await page.act(() => reason().onChange({ target: { value: 'Fel antal timmar' } }))
  await send('email')
  await page.act(() => propsOf('NoMailDomainsNotice')!.onOpenCustomer())
  expect(propsOf('SendConfirmDialog')).toMatchObject({ open: false })
  expect(propsOf('EditCustomerDialog')).toMatchObject({ customerId: 'customer-1', open: true })

  await page.act(() => propsOf('EditCustomerDialog')!.onSaved(makeCustomer({ id: 'customer-1', email: 'faktura@example.se' })))
  await send('email')
  expect(propsOf('NoMailDomainsNotice')!.recipients).toMatchObject({ to: ['faktura@example.se'] })
  expect(reason().value).toBe('Fel antal timmar')
  await page.unmount()
})

it('while it is sent the confirm stays, so the card cannot be opened', async () => {
  const { page, propsOf, send } = await openCreditNote()
  await send('email')
  const { answer, give } = held()
  vi.stubGlobal('fetch', () => answer)
  await page.act(() => propsOf('SendConfirmDialog')!.onConfirm())
  expect(propsOf('SendConfirmDialog')).toMatchObject({ open: true, busy: true })
  expect(propsOf('NoMailDomainsNotice')!.onOpenCustomer).toBeUndefined()
  await page.act(() => give(json(500, { error: { code: 'INTERNAL_ERROR', message: '' } })))
  expect(propsOf('SendConfirmDialog')).toMatchObject({ open: true, busy: false })
  expect(propsOf('NoMailDomainsNotice')!.onOpenCustomer).toBeDefined()
  await page.unmount()
})
