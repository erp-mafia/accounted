/**
 * Registering a självfaktura from the Inkorg, from the document to the
 * customer it is registered on. The form opens for the customer the document
 * names, else for the only one the company has had självfakturor from so far,
 * and says which it was. The customer can always be changed.
 */
import { Controller, type Control } from 'react-hook-form'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drawn, json, textOf, type Drawn } from '@/tests/drawn'
import { createRowsMockSupabase, makeCompanySettings, makeCustomer } from '@/tests/helpers'
import { renderHook } from '@/tests/render-hook'
import type { Customer } from '@/types'

const { world, nothing } = vi.hoisted(() => ({
  world: { customers: [] as Customer[], tables: {} as Record<string, Record<string, unknown>[]>, settings: {} as object },
  nothing: () => {},
}))

vi.mock('next-intl', () => {
  // The key stands for its text.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => {
  const router = { push: nothing, replace: nothing, back: nothing }
  const params = new URLSearchParams()
  return { useRouter: () => router, useSearchParams: () => params, usePathname: () => '/invoices/new' }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: nothing, dismiss: nothing }) }))
vi.mock('@/contexts/CompanyContext', () => {
  const company = { id: 'company-1', entity_type: 'aktiebolag' }
  return { useCompany: () => ({ company, role: 'owner', isSandbox: false }), useFreeEmails: () => null, useEmailSending: () => false }
})
vi.mock('@/lib/supabase/client', () => ({ createClient: () => createRowsMockSupabase(world.tables).supabase }))
vi.mock('@/components/invoices/editor/use-editor-previews', () => ({ useInvoicePdfPreview: () => ({ missing: [] }) }))
vi.mock('@/lib/reference-data/hooks', () => {
  const none: unknown[] = []
  const reference = {
    isLoading: false, error: null, refresh: nothing, refetch: nothing, updateSettings: nothing,
    articles: none, accounts: none, periods: none, dimensions: none, designs: none, registrations: none,
  }
  return new Proxy({}, { has: () => true, get: (_, name) => (name === 'then' ? undefined : () => ({ ...reference, ...world })) })
})

import InvoiceEditor from '@/components/invoices/InvoiceEditor'
import NewInvoiceEditor from '../NewInvoiceEditor'

const [AGENCY, OTHER, ITEM] = [10, 11, 90].map((n) => `3f0c1f0e-6f0a-4c5e-9d55-0d3a3c6f7a${n}`) as [string, string, string]

/** The document as the Inkorg read it; `buyer` is who it says issued it. */
const received = (buyer: object | null) => ({
  id: ITEM, company_id: 'company-1', document_id: 'document-1', created_at: '2026-12-28T10:00:00Z', email_received_at: null,
  document: { file_name: 'avrakning.pdf', journal_entry_id: null },
  extracted_data: {
    buyer,
    invoice: { invoiceNumber: 'SF-7', invoiceDate: '2026-12-20', dueDate: '2027-01-19', paymentReference: null, currency: 'SEK' },
    lineItems: [{ description: 'Provision december', quantity: 1, unitPrice: 1000, lineTotal: 1000, vatRate: 25, accountSuggestion: null }],
    totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
    vatBreakdown: [{ rate: 25, base: 1000, amount: 250 }],
  },
})
const earlier = (customer_id: string, is_self_billed = true) => ({ company_id: 'company-1', customer_id, is_self_billed })

let registered: { customer_id: string }[]
beforeEach(() => {
  // The form's timers move the focus and the page: none has to run.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  world.settings = makeCompanySettings({ entity_type: 'aktiebolag', vat_registered: true })
  world.customers = [
    makeCustomer({ id: OTHER, name: 'Annan Kund AB', org_number: '556677-8899', vat_number: null }),
    makeCustomer({ id: AGENCY, name: 'Förmedlaren Sverige AB', org_number: '556012-5790', vat_number: null }),
  ]
  registered = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/invoices/self-billed') registered.push(JSON.parse(String(init?.body)))
    return json(200, { data: init?.method ? { id: 'saved' } : null })
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** Opens the document from the Inkorg, in a company with these invoices. */
async function openFromInbox(buyer: object | null, invoices: object[]) {
  world.tables = { invoice_inbox_items: [received(buyer)], invoices: invoices as Record<string, unknown>[] }
  const shell = await renderHook(
    () => NewInvoiceEditor({ copyFromId: null, selfBilled: true, inboxItemId: ITEM, documentType: null }),
    undefined,
  )
  await shell.act(() => vi.advanceTimersByTimeAsync(0).then(nothing))
  const opened = drawn(shell.current).find((el) => el.type === InvoiceEditor)!
  await shell.unmount()
  // The editor draws one component, its form: that one is run.
  const frame = await renderHook(() => InvoiceEditor(opened.props as never), undefined)
  const form = drawn(frame.current)[0]!
  await frame.unmount()
  const page = await renderHook(() => (form.type as unknown as (props: unknown) => unknown)(form.props), undefined)
  Object.assign(window, { setTimeout, clearTimeout })

  const all = (matches: (el: Drawn) => boolean) => drawn(page.current).filter(matches)
  const { control } = all((el) => el.type === Controller)[0]!.props as { control: Control }
  return {
    unmount: page.unmount,
    note: () => all((el) => el.type === 'p').map((el) => textOf(el)).find((text) => text.startsWith('from_inbox_note'))!.replace('from_inbox_open_document', ''),
    /** A person picks another customer. */
    pick: (customerId: string) =>
      page.act(() => void control.register('customer_id').onChange({ type: 'change', target: { name: 'customer_id', value: customerId } })),
    /** The company's customers are read again. */
    readAgain: () => {
      world.customers = [...world.customers]
      return page.render(undefined)
    },
    /** Registers it, and answers the customer it went on; null when the form asks for one. */
    register: async () => {
      await page.act(() => all((el) => el.props.renderTopBar)[0]!.props.renderTopBar(null).props.primary.onClick())
      return registered[0]?.customer_id ?? null
    },
  }
}

const UNREAD = null
const AGENCY_BY_SHORT_NAME = { name: 'Förmedlaren', orgNumber: null, vatNumber: null }
const AGENCY_BY_NUMBER = { name: 'Förmedlaren', orgNumber: '5560125790', vatNumber: null }
const OTHER_BY_NUMBER = { name: 'Annan Kund', orgNumber: '5566778899', vatNumber: null }
const STRANGER = { name: 'Tredje Bolaget AB', orgNumber: '5599887766', vatNumber: null }

describe('a självfaktura from the Inkorg opens for', () => {
  it.each<[string, object | null, object[], string | null, string]>([
    ['the only customer so far, when no buyer was read', UNREAD, [earlier(AGENCY), earlier(AGENCY)], AGENCY, 'from_inbox_note_only_customer'],
    ['the only customer so far, when the buyer has no match', AGENCY_BY_SHORT_NAME, [earlier(AGENCY)], AGENCY, 'from_inbox_note_only_customer_other_name'],
    ['the only one, whoever the company itself invoices', UNREAD, [earlier(AGENCY), earlier(OTHER, false)], AGENCY, 'from_inbox_note_only_customer'],
    ['nobody, when they have come from two customers', UNREAD, [earlier(AGENCY), earlier(OTHER)], null, 'from_inbox_note_pick_customer'],
    ['nobody, when it is the first one', UNREAD, [], null, 'from_inbox_note_pick_customer'],
    ['nobody, when it has the number of a company that is not in the register', STRANGER, [earlier(AGENCY)], null, 'from_inbox_note_pick_customer'],
    ['the customer it names, whoever the earlier ones came from', OTHER_BY_NUMBER, [earlier(AGENCY)], OTHER, 'from_inbox_note'],
    ['the customer it names, also the only one so far', AGENCY_BY_NUMBER, [earlier(AGENCY)], AGENCY, 'from_inbox_note'],
  ])('%s', async (_what, buyer, invoices, customer, note) => {
    const form = await openFromInbox(buyer, invoices)
    expect(form.note()).toBe(note)
    expect(await form.register()).toBe(customer)
    await form.unmount()
  })
})

it('gives way to the customer the document names once the register holds it, and says so', async () => {
  const [other, agency] = world.customers as [Customer, Customer]
  world.customers = [agency]
  const form = await openFromInbox({ ...OTHER_BY_NUMBER, name: other.name, orgNumber: null }, [earlier(AGENCY)])
  expect(form.note()).toBe('from_inbox_note_only_customer_other_name')
  world.customers = [other, agency]
  await form.readAgain()
  expect(form.note()).toBe('from_inbox_note')
  expect(await form.register()).toBe(OTHER)
  await form.unmount()
})

it('the customer that was chosen can be changed, and stays changed', async () => {
  const form = await openFromInbox(UNREAD, [earlier(AGENCY)])
  expect(form.note()).toBe('from_inbox_note_only_customer')
  await form.pick(OTHER)
  await form.readAgain()
  expect(form.note()).toBe('from_inbox_note')
  expect(await form.register()).toBe(OTHER)
  await form.unmount()
})
