/**
 * What the confirm shows is what is sent. A send can wait for the next number,
 * the payment details or the first logo, and the invoice can be another one
 * when the wait is over. The send goes on only for the invoice it was pressed
 * with. One that a person has changed takes a new press; one that the app has
 * changed by itself goes on as it stands now.
 */
import { Controller, type Control } from 'react-hook-form'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drawn, json, press, textOf, type Drawn } from '@/tests/drawn'
import {
  createMockSupabase, createRowsMockSupabase, makeCompanySettings, makeCustomer, makeVatRegistration, vatRegistrationChart, vatRegistrationRow,
} from '@/tests/helpers'
import { renderHook } from '@/tests/render-hook'
import type { Customer } from '@/types'

/** What the editor reads of the company, at every render: a test changes it as it goes. */
interface World {
  role: string
  settings: object
  customers: Customer[]
  articles: object[]
  accounts: object[]
  registrations: object[]
  /** Reads the company's settings again. */
  refetch: () => unknown
}
const { world, nothing, toast, dismiss } = vi.hoisted(() => ({ world: {} as World, nothing: () => {}, toast: vi.fn(), dismiss: vi.fn() }))

vi.mock('next-intl', () => {
  // The key stands for its text, followed by the values it is given.
  const t = (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key)
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => {
  const router = { push: nothing, replace: nothing, back: nothing }
  const params = new URLSearchParams()
  return { useRouter: () => router, useSearchParams: () => params, usePathname: () => '/invoices/new' }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast, dismiss }) }))
vi.mock('@/contexts/CompanyContext', () => {
  const company = { id: 'company-1', entity_type: 'aktiebolag' }
  return { useCompany: () => ({ company, role: world.role }), useFreeEmails: () => null, useEmailSending: () => true }
})
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => {
    const { supabase, mockResult } = createMockSupabase()
    // The company has no invoice yet.
    mockResult({ count: 0 })
    return supabase
  },
}))
vi.mock('@/components/invoices/editor/use-editor-previews', () => ({ useInvoicePdfPreview: () => ({ missing: [] }) }))
vi.mock('@/lib/reference-data/invalidate', () => ({ invalidateReferenceData: async () => {} }))
vi.mock('@/lib/reference-data/hooks', () => {
  const none: unknown[] = []
  const reference = {
    isLoading: false, error: null, refresh: nothing, refetch: nothing, updateSettings: nothing,
    periods: none, dimensions: none, designs: none,
  }
  return new Proxy({}, { has: () => true, get: (_, name) => (name === 'then' ? undefined : () => ({ ...reference, ...world })) })
})

import InvoiceEditor from '@/components/invoices/InvoiceEditor'
import { NoMailDomainsNotice } from '@/components/invoices/NoMailDomainsNotice'
import { CreateInvoiceSchema } from '@/lib/api/schemas'
import { getAmountToPay } from '@/lib/bookkeeping/invoice-rounding'
import { buildInvoiceWriteData } from '@/lib/invoices/build-invoice-write'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { NO_VAT_STATEMENT } from '@/lib/invoices/invoice-vat-override'
import { formatCurrency } from '@/lib/utils'

const id = (n: number) => `3f0c1f0e-6f0a-4c5e-9d55-0d3a3c6f7a${n}`
const [SWEDISH, PRIVATE, GERMAN, BUILDER, ACCOUNT, ARTICLE] = [10, 11, 12, 13, 20, 30].map(id) as [string, string, string, string, string, string]

const row = (description: string, unit_price: number, over: object = {}) => ({
  line_type: 'product', description, quantity: 1, unit: 'st', unit_price, discount_percent: 0, amount_only: false, vat_rate: 25,
  article_id: null, revenue_account: null, deduction_type: null, labor_hours: null, work_type: null, housing_designation: null,
  apartment_number: null, brf_org_number: null, accrual_period_start: null, accrual_period_end: null, accrual_balance_account: null,
  dimensions: null, ...over,
})
/** A bank account that an invoice in any currency can be paid to. */
const account = {
  id: ACCOUNT, name: 'Företagskonto', ledger_account: '1930', currency: 'SEK', enabled: true, invoice_payee: true, payee_iban: 'SE4550000000058398257466',
}
const PAYMENT_DETAILS = { bankgiro: '5555-1234', invoice_payment_accounts: { EUR: { iban: account.payee_iban } } }

let requests: { url: string; body: Record<string, unknown> | null }[]
/** What the server answers, by the start of the address. */
let answers: Record<string, (init?: RequestInit) => Promise<Response>>

beforeEach(() => {
  // The editor's timers move the focus and the page: none has to run.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  Object.assign(world, {
    role: 'owner',
    // Nothing to pay to yet: a send waits for the payment details.
    settings: makeCompanySettings({
      entity_type: 'aktiebolag', company_name: 'Bolaget AB', org_number: '5560125790', email: 'a@b.se', logo_url: 'logo.png', dimensions_enabled: true,
    }),
    customers: [
      makeCustomer({ id: SWEDISH, name: 'Kund AB', org_number: '5560125790' }),
      makeCustomer({ id: PRIVATE, name: 'Kim Kund', customer_type: 'individual', vat_number: null, org_number: null }),
      // Swedish VAT until the VAT number is checked, none after it.
      makeCustomer({ id: GERMAN, customer_type: 'eu_business', country: 'DE', vat_number: 'DE123456789', vat_number_validated: false }),
      // Omvänd betalningsskyldighet waits for the VAT number on the card.
      makeCustomer({ id: BUILDER, org_number: '5560125790', vat_number: null }),
    ],
    articles: [{ id: ARTICLE, company_id: 'company-1', article_number: '1', name: 'Arbete', name_en: 'Work', type: 'service', revenue_account: null }],
    accounts: [{ account_number: '1930', account_name: 'Bank' }],
    registrations: [makeVatRegistration()],
    refetch: nothing,
  } satisfies World)
  requests = []
  toast.mockClear()
  dismiss.mockClear()
  answers = {
    '/api/cash-accounts/payee-defaults': async () => json(200, { data: { accounts: [account], defaults: [] } }),
    '/api/invoices/next-number': async () => json(200, { data: { preview: 'F-7' } }),
    '/api/settings/peppol': async () =>
      json(200, { data: { transport: { available: true }, access: { send_enabled: true, remaining_sends: null } } }),
    '/api/digital-mailboxes': async () => {
      const connected = { available: { send: true }, connection: { send_state: 'active' } }
      return json(200, { data: { providers: { kivra: connected, billo: connected } } })
    },
  }
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method) requests.push({ url, body: init.body ? JSON.parse(String(init.body)) : null })
    const answer = Object.keys(answers).find((start) => url.startsWith(start))
    return answer ? answers[answer]!(init) : json(200, { data: { id: 'saved', invoice_number: 'F-7' } })
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** From now on the server takes its time with an answer: it comes when the test says so. */
function takesItsTime(start: string, answer: () => Response) {
  let arrive!: () => void
  const arrived = new Promise<void>((resolve) => (arrive = resolve))
  answers[start] = () => arrived.then(answer)
  return arrive
}

const customerOf = (customerId: string) => world.customers.find((customer) => customer.id === customerId)!
/** The customers as they are once one of the cards has changed. */
const withCard = (customerId: string, changed: Partial<Customer>) => ({
  customers: world.customers.map((customer) => (customer.id === customerId ? { ...customer, ...changed } : customer)),
})

/** The editor on a copy of an invoice of 750 kronor with VAT; `over` is what else the invoice says. */
async function openEditor(over: object = {}, props: object = { mode: 'copy' }) {
  const initial = {
    source_invoice_number: 'F-1', customer_id: SWEDISH, currency: 'SEK', document_type: 'invoice', our_reference: '', notes: '',
    default_dimensions: {}, payment_cash_account_id: null, vat_statement: null, items: [row('Arbete', 500), row('Resa', 100)], ...over,
  }
  // The editor draws one component, its form: that one is run.
  const frame = await renderHook(() => InvoiceEditor({ initial, ...props } as never), undefined)
  const form = drawn(frame.current)[0]!
  await frame.unmount()
  const page = await renderHook(() => (form.type as unknown as (props: unknown) => unknown)(form.props), undefined)
  Object.assign(window, { setTimeout, clearTimeout })

  const { act, render, unmount } = page
  const all = (matches: (el: Drawn) => boolean) => drawn(page.current).filter(matches).map((el) => el.props)
  const component = (name: string) => all((el) => (el.type as { name?: string }).name === name)[0]!
  const byId = (name: string) => all((el) => el.props.id === name)[0]!
  const topBar = () => all((el) => el.props.renderTopBar)[0]!.renderTopBar(null).props
  const { control } = all((el) => el.type === Controller)[0]! as { control: Control }
  return {
    act, unmount, all, component, byId, topBar,
    press: (name: string) => press(page, name),
    /** A person fills in a field, on screen or folded away. */
    fill: (name: string, value: unknown) => act(() => void control.register(name).onChange({ type: 'change', target: { name, value } })),
    rowMenu: (line: number, item: string) =>
      act(() => all((el) => el.props.onSelect && [el.props.children].flat().includes(item))[line]!.onSelect()),
    /** What the editor reads of the company has changed, and is read again. */
    readAgain: (changed: Partial<World>) => {
      Object.assign(world, changed)
      return render(undefined)
    },
    /** Presses one of the ways of sending: in the menu, or the button itself for the one that it stands for. */
    send: (way = 'manual') =>
      act(() => {
        const { menu, primary } = topBar()
        const entry = [...menu.channels, ...menu.actions].find(({ key }: { key: string }) => key === way)
        return entry ? entry.onSelect() : primary.onClick()
      }),
    confirm: () =>
      component('SendConfirmDialog') as {
        open: boolean; confirmDisabled: boolean; title: string; rows: { value: string }[]; onConfirm: () => void; onOpenChange: (open: boolean) => void
        voucher: { lines: { account_number: string; debit_amount: string | number; credit_amount: string | number }[] }
      },
  }
}
type Editor = Awaited<ReturnType<typeof openEditor>>

const valuesOf = (text: string) => JSON.parse(text.slice(text.indexOf('{'))) as Record<string, string>
/** What the confirm says is sent: the document, to whom, the amount and the date, and which of the invoice's dates it is. */
function shown(editor: Editor) {
  const { title, rows } = editor.confirm()
  const { value } = rows.at(-1)!
  const dated = value.startsWith('confirm_paid_value') ? 'invoice_date' : 'due_date'
  const { doc, customer } = valuesOf(title)
  const { amount, date } = valuesOf(value)
  return { said: { doc, customer, amount, date }, dated }
}
/** What the invoice in a request comes to, worked out by the server's own code. */
async function amountOf(body: object) {
  const input = CreateInvoiceSchema.parse(body)
  const [sales] = vatRegistrationChart()
  const { supabase } = createRowsMockSupabase({
    company_settings: [{ company_id: 'company-1', vat_registered: true, accounting_method: 'accrual', fiscal_year_start_month: 1 }],
    vat_registrations: [vatRegistrationRow()],
    chart_of_accounts: [...vatRegistrationChart(), { ...sales, account_number: '3041', default_vat_treatment: null }],
    articles: world.articles as Record<string, unknown>[],
    invoice_designs: [{ id: ARTICLE, company_id: 'company-1', name: 'Webbutiken' }],
  })
  const built = await buildInvoiceWriteData({
    supabase: supabase as never, companyId: 'company-1', documentType: input.document_type ?? 'invoice', input: input as never,
    customer: customerOf(input.customer_id),
  })
  if (!built.ok) throw new Error(JSON.stringify(built))
  const { total, currency, ore_rounding, deduction_total } = built.invoiceFields
  return formatCurrency(getAmountToPay({ total, currency, ore_rounding, deduction_total }, null).toPay, currency)
}
/** Presses the confirm's button and answers the invoice that was sent, which is the one that was shown. */
async function confirmed(editor: Editor, meanwhile?: () => Promise<unknown>) {
  expect(editor.confirm()).toMatchObject({ open: true, confirmDisabled: false })
  const { said, dated } = shown(editor)
  await editor.act(() => editor.confirm().onConfirm())
  await meanwhile?.()
  const body = requests.find((request) => request.body?.items)!.body!
  const customer = customerOf(body.customer_id as string).name
  expect({ doc: `doc_${body.document_type}`, customer, amount: await amountOf(body), date: body[dated] }).toEqual(said)
  return body
}

/** The send has not gone on, and the person is told under the top bar it was pressed in, where no toast hides it. */
function stopped(editor: Editor) {
  expect(editor.confirm().open).toBe(false)
  expect(dismiss).toHaveBeenCalledExactlyOnceWith()
  expect(editor.topBar()).toMatchObject({ failure: 'changed_meanwhile', primary: { disabled: false } })
}

/** Presses send, which waits, and answers what ends the wait. */
type Wait = (editor: Editor, way?: string) => Promise<() => Promise<unknown>>

/** The number the invoice gets, read right before the confirm. */
const forTheNumber = (answer: () => Response): Wait => async (editor, way) => {
  await editor.readAgain({ settings: { ...world.settings, ...PAYMENT_DETAILS } })
  const arrive = takesItsTime('/api/invoices/next-number', answer)
  await editor.send(way)
  return () => editor.act(arrive)
}
/** The company's payment details: typed in, or one of its bank accounts chosen, in the editor. */
const forPaymentDetails = (from: (editor: Editor) => () => unknown): Wait => async (editor, way) => {
  await editor.send(way)
  const save = from(editor)
  return () => {
    world.settings = { ...world.settings, ...PAYMENT_DETAILS }
    return editor.act(async () => void (await save()))
  }
}
const nextNumber = forTheNumber(() => json(200, { data: { preview: 'F-8' } }))
const typedIn = forPaymentDetails((editor) => editor.component('BankDetailsSetupForm').onComplete)
const accountChosen = forPaymentDetails((editor) => () => editor.component('PaymentSummary').onChooseAccount(ACCOUNT))
/** The company's first invoice asks for a logo in front of the confirm. */
const firstLogo: Wait = async (editor, way) => {
  await editor.readAgain({ settings: { ...world.settings, ...PAYMENT_DETAILS } })
  await editor.send(way)
  return () => editor.act(() => editor.component('FirstInvoiceLogoPrompt').onClose())
}

describe.each<[what: string, wait: Wait, start?: object, sent?: object, company?: () => Partial<World>]>([
  ['the next number', nextNumber],
  ['a next number that cannot be read', forTheNumber(() => { throw new TypeError('Failed to fetch') })],
  ['payment details typed in', typedIn],
  ['payment details from a bank account', forPaymentDetails((editor) => () => editor.component('InvoicePaymentDetailsPanel').onSaved(null))],
  ['the account for a currency', accountChosen, { currency: 'EUR' }],
  // Who may not change the company's payment details chooses an account for this invoice.
  ['the account for this invoice', accountChosen, { currency: 'EUR' }, { payment_cash_account_id: ACCOUNT }, () => ({ role: 'member' })],
  ['the first logo', firstLogo, {}, {}, () => ({ settings: { ...world.settings, logo_url: null } })],
])('a send that waits for %s', (_what, wait, start, sent, company) => {
  beforeEach(() => void Object.assign(world, company?.()))

  it('goes on with the invoice it was pressed with', async () => {
    const editor = await openEditor(start)
    const over = await wait(editor)
    expect(editor.confirm().open).toBe(false)
    await over()
    expect(await confirmed(editor)).toMatchObject({ ...sent, items: [{ unit_price: 500 }, { unit_price: 100 }] })
    expect(editor.topBar().failure).toBeNull()
    expect(dismiss).not.toHaveBeenCalled()
    await editor.unmount()
  })

  it('does not go on with another: that one takes a new press', async () => {
    const editor = await openEditor(start)
    const over = await wait(editor)
    await editor.fill('items.0.unit_price', 450)
    await over()
    stopped(editor)
    await editor.send()
    expect(await confirmed(editor)).toMatchObject({ items: [{ unit_price: 450 }, { unit_price: 100 }] })
    await editor.unmount()
  })
})

describe('every way of sending waits', () => {
  it.each([
    ['manual', ['/api/invoices', '/api/invoices/saved/mark-sent']],
    ['email', ['/api/invoices', '/api/invoices/saved/send']],
    ['peppol', ['/api/invoices', '/api/invoices/saved/peppol/send']],
    ['kivra', ['/api/invoices', '/api/invoices/saved/digital-mailbox/send']],
    ['billo', ['/api/invoices', '/api/invoices/saved/digital-mailbox/send']],
    ['create', ['/api/invoices']],
    ['issue_paid', ['/api/invoices', '/api/invoices/saved/mark-sent', '/api/invoices/saved/send-payment-confirmation']],
  ])('%s', async (way, sentTo) => {
    const editor = await openEditor()
    const over = await typedIn(editor, way)
    await editor.fill('items.0.unit_price', 450)
    await over()
    stopped(editor)
    await editor.send(way)
    expect(await confirmed(editor)).toMatchObject({ items: [{ unit_price: 450 }, { unit_price: 100 }] })
    expect(requests.map(({ url }) => url)).toEqual(sentTo)
    await editor.unmount()
  })
})

type Change = [what: string, change: (editor: Editor) => Promise<unknown>, sent: object, start?: object, wait?: Wait]
describe('an invoice that a person changes while its send waits takes a new press', () => {
  it.each<Change>([
    ['the currency', (editor) => editor.fill('currency', 'EUR'), { currency: 'EUR' }],
    ['a quantity', (editor) => editor.fill('items.0.quantity', 3), { items: [{ quantity: 3 }, { quantity: 1 }] }],
    ['a unit', (editor) => editor.fill('items.0.unit', 'tim'), { items: [{ unit: 'tim' }, { unit: 'st' }] }],
    ['a VAT rate', (editor) => editor.fill('items.0.vat_rate', 12), { items: [{ vat_rate: 12 }, { vat_rate: 25 }] }],
    ['a discount', (editor) => editor.fill('items.0.discount_percent', 10), { items: [{ discount_percent: 10 }, { discount_percent: 0 }] }],
    ["a row's text", (editor) => editor.fill('items.0.description', 'Möte'), { items: [{ description: 'Möte' }, { description: 'Resa' }] }],
    ["a row's account", (editor) => editor.fill('items.0.revenue_account', '3041'), { items: [{ revenue_account: '3041' }, {}] }],
    ["a row's dimension", (editor) => editor.fill('items.0.dimensions', { 6: 'P1' }), { items: [{ dimensions: { 6: 'P1' } }, {}] }],
    ['a row removed', (editor) => editor.rowMenu(0, 'row_menu_remove_row'), { items: [{ description: 'Resa' }] }],
    [
      'a row added',
      async (editor) => {
        await editor.press('+add_text_row')
        await editor.fill('items.2.description', 'Enligt avtal')
      },
      { items: [{ description: 'Arbete' }, { description: 'Resa' }, { description: 'Enligt avtal' }] },
    ],
    [
      'the order of the rows',
      (editor) => {
        const { values, onReorder } = editor.all((el) => el.props.onReorder)[0]!
        return editor.act(() => onReorder([...values].reverse()))
      },
      { items: [{ description: 'Resa' }, { description: 'Arbete' }] },
    ],
    ['the invoice date', (editor) => editor.fill('invoice_date', '2026-01-02'), { invoice_date: '2026-01-02' }],
    ['the due date', (editor) => editor.fill('due_date', '2099-01-02'), { due_date: '2099-01-02' }],
    ['the delivery date', (editor) => editor.fill('delivery_date', '2026-01-02'), { delivery_date: '2026-01-02' }],
    ['a reference', (editor) => editor.fill('your_reference', 'Kim'), { your_reference: 'Kim' }],
    ['the marking', (editor) => editor.fill('invoice_marking', 'PO 7'), { invoice_marking: 'PO 7' }],
    ['the note', (editor) => editor.fill('notes', 'Tack'), { notes: 'Tack' }],
    ['the delivery address', (editor) => editor.fill('delivery_address.city', 'Lund'), { delivery_address: { city: 'Lund' } }],
    [
      'a tax deduction',
      async (editor) => {
        await editor.fill('items.0.deduction_type', 'rut')
        await editor.fill('items.0.work_type', 'STAD')
        await editor.fill('items.0.labor_hours', 1)
        await editor.fill('deduction_personnummer', '199001012385')
      },
      { deduction_personnummer: '199001012385', items: [{ deduction_type: 'rut', work_type: 'STAD', labor_hours: 1 }, {}] },
      { customer_id: PRIVATE },
    ],
    [
      'how the buyers share a tax deduction',
      (editor) => {
        const { rows, onChange } = editor.component('DeductionBuyersFields')
        return editor.act(() => onChange([{ ...rows[0], share: '60' }, { ...rows[1], share: '40' }]))
      },
      { deduction_buyers: [{ name: 'Kim', share_percent: 60 }, { name: 'Robin', share_percent: 40 }] },
      {
        customer_id: PRIVATE,
        items: [row('Städning', 500, { deduction_type: 'rut', work_type: 'STAD', labor_hours: 1 })],
        deduction_buyers: [
          { name: 'Kim', personnummer: '199001012385', share: '' },
          { name: 'Robin', personnummer: '199002092386', share: '' },
        ],
      },
    ],
    ['the account to pay to', (editor) => editor.fill('payment_cash_account_id', ACCOUNT), { payment_cash_account_id: ACCOUNT }],
    ['the QR code', (editor) => editor.fill('qr_mode', 'none'), { qr_mode: 'none' }],
    ['the design', (editor) => editor.fill('invoice_design_id', ARTICLE), { invoice_design_id: ARTICLE }],
    ['the payment link', (editor) => editor.fill('payment_link_url', 'https://pay.se/1'), { payment_link_url: 'https://pay.se/1' }],
    ['the customer', (editor) => editor.fill('customer_id', PRIVATE), { customer_id: PRIVATE }],
    ['the kind of document', (editor) => editor.act(() => editor.topBar().onDocumentTypeChange('proforma')), { document_type: 'proforma' }],
    [
      'the last day of a quote',
      (editor) => editor.fill('valid_until', '2099-01-02'),
      { document_type: 'quote', valid_until: '2099-01-02' },
      {},
      async (editor, way) => {
        await editor.act(() => editor.topBar().onDocumentTypeChange('quote'))
        return nextNumber(editor, way)
      },
    ],
    // Kept beside the form.
    [
      'the rounding',
      (editor) => editor.act(() => editor.byId('ore-rounding').onCheckedChange(false)),
      { ore_rounding: false },
      { items: [row('Arbete', 500.5)] },
    ],
    [
      'the dimensions of the invoice',
      async (editor) => {
        await editor.act(() => editor.component('DetailsChips').onSelect('dimensions'))
        await editor.act(() => editor.component('LineDimensionFields').onChange('6', 'P1'))
      },
      { default_dimensions: { 6: 'P1' } },
    ],
    [
      'where the goods go',
      (editor) => editor.act(() => editor.component('GoodsDestinationField').onAnswer('US')),
      { delivery_country: 'US' },
      { vat_statement: { ...NO_VAT_STATEMENT, delivery_country: 'NO' }, items: [row('Bord', 500, { vat_rate: 0 })] },
    ],
    [
      'the VAT number it is made under',
      (editor) => {
        const { registrations, onRegistration } = editor.component('InvoiceVatRegistrationField')
        return editor.act(() => onRegistration(registrations[0]))
      },
      { vat_registration_id: makeVatRegistration().vat_registration_id, items: [{ vat_rate: 21 }, { vat_rate: 21 }] },
      { currency: 'EUR' },
      accountChosen,
    ],
    [
      'omvänd betalningsskyldighet',
      async (editor) => {
        await editor.press('+domestic_reverse_charge_add')
        await editor.act(() => editor.byId('domestic-reverse-charge').onCheckedChange(true))
      },
      { vat_treatment: 'reverse_charge_domestic', items: [{ vat_rate: 0 }, { vat_rate: 0 }] },
    ],
  ])('%s', async (_what, change, sent, start, wait = typedIn) => {
    const editor = await openEditor(start)
    const over = await wait(editor)
    await change(editor)
    await over()
    stopped(editor)
    await editor.send()
    expect(await confirmed(editor)).toMatchObject(sent)
    await editor.unmount()
  })

  it('the payment link of a draft, taken away', async () => {
    const draft = { id: 'draft', status: 'draft', invoice_date: '2026-12-01', due_date: '2026-12-31', payment_link_url: 'https://pay.se/1' }
    const editor = await openEditor(draft, { mode: 'edit' })
    const over = await typedIn(editor)
    await editor.fill('payment_link_url', '')
    await over()
    stopped(editor)
    await editor.send()
    expect(await confirmed(editor)).toMatchObject({ payment_link_url: '' })
    await editor.unmount()
  })
})

const withoutVat = { items: [{ vat_rate: 0, unit_price: 500 }, { vat_rate: 0, unit_price: 100 }] }
/** An open editor, and something that changes the invoice in it without a person changing the invoice. */
type Adaptation = [what: string, open: () => Promise<{ editor: Editor; happens: () => Promise<unknown> }>, sent: object]

describe.each<Adaptation>([
  [
    "the customer's VAT number is checked",
    async () => {
      const editor = await openEditor({ customer_id: GERMAN })
      const happens = () =>
        editor.act(() => {
          customerOf(GERMAN).vat_number_validated = true
          editor.component('VatTreatmentNotice').onValidated({ vat_number: 'DE123456789' })
        })
      return { editor, happens }
    },
    withoutVat,
  ],
  [
    "the customer's card is read again",
    async () => {
      const editor = await openEditor({ customer_id: GERMAN })
      return { editor, happens: () => editor.readAgain(withCard(GERMAN, { vat_number_validated: true, default_payment_terms: 90 })) }
    },
    { ...withoutVat, due_date: addDaysIso(todayIsoStockholm(), 90) },
  ],
  [
    "the customer's card is edited",
    async () => {
      const editor = await openEditor({ items: [row('Arbete', 500, { article_id: ARTICLE })] })
      const happens = async () => {
        await editor.act(() => editor.component('EditCustomerDialog').onSaved())
        await editor.readAgain(withCard(SWEDISH, { invoice_reference: 'Kim', invoice_marking: 'PO 7', language: 'en' }))
      }
      return { editor, happens }
    },
    { your_reference: 'Kim', invoice_marking: 'PO 7', items: [{ description: 'Work' }] },
  ],
  [
    'a price typed with VAT follows the rate',
    async () => {
      const editor = await openEditor({ customer_id: GERMAN, items: [row('Arbete', 500)] })
      await editor.rowMenu(0, 'row_menu_price_incl_vat_on')
      await editor.act(() => editor.byId('invoice-line-incl-vat-0').onChange({ target: { value: '1000' } }))
      return { editor, happens: () => editor.readAgain(withCard(GERMAN, { vat_number_validated: true })) }
    },
    { items: [{ vat_rate: 0, unit_price: 1000 }] },
  ],
  [
    "the buyer's VAT number is saved on the card",
    async () => {
      const editor = await openEditor({ customer_id: BUILDER })
      await editor.press('+domestic_reverse_charge_add')
      await editor.act(() => editor.byId('domestic-reverse-charge').onCheckedChange(true))
      const saved = takesItsTime('/api/customers', () => json(200, { data: { vat_number: 'SE556012579001' } }))
      await editor.act(() => editor.all((el) => el.props.action?.label.startsWith('domestic_reverse_charge_use_vat'))[0]!.action.onClick())
      const happens = () => {
        customerOf(BUILDER).vat_number = 'SE556012579001'
        return editor.act(saved)
      }
      return { editor, happens }
    },
    { vat_treatment: 'reverse_charge_domestic', ...withoutVat },
  ],
  [
    'a row is saved as an article',
    async () => {
      const saved = takesItsTime('/api/articles', () => json(200, { data: { id: ARTICLE, name: 'Arbete' } }))
      const editor = await openEditor()
      await editor.rowMenu(0, 'save_as_article')
      return { editor, happens: () => editor.act(saved) }
    },
    { items: [{ article_id: ARTICLE }, { article_id: null }] },
  ],
])('%s', (_what, open, sent) => {
  it('while the send waits: it goes on with the invoice as it stands now', async () => {
    const { editor, happens } = await open()
    const over = await typedIn(editor)
    await happens()
    await over()
    expect(await confirmed(editor)).toMatchObject(sent)
    await editor.unmount()
  })

  it('while the confirm is open: it shows and sends the invoice as it stands now', async () => {
    const { editor, happens } = await open()
    await (await typedIn(editor))()
    await happens()
    expect(await confirmed(editor)).toMatchObject(sent)
    await editor.unmount()
  })

  it('does not take what a person has changed along with it', async () => {
    const { editor, happens } = await open()
    const over = await typedIn(editor)
    await editor.fill('notes', 'Tack')
    await happens()
    await over()
    stopped(editor)
    await editor.unmount()
  })
})

describe('the account that a person chose turns out to be closed', () => {
  const openWithIt = async () => {
    const read = takesItsTime('/api/cash-accounts/payee-defaults', () => json(200, { data: { accounts: [], defaults: [] } }))
    const editor = await openEditor({ payment_cash_account_id: ACCOUNT })
    return { editor, closed: () => editor.act(read) }
  }

  it("while the send waits: the company's own account takes a new press", async () => {
    const { editor, closed } = await openWithIt()
    const over = await typedIn(editor)
    await closed()
    await over()
    stopped(editor)
    await editor.send()
    expect(await confirmed(editor)).toMatchObject({ payment_cash_account_id: '' })
    await editor.unmount()
  })

  it('while the confirm is open: it is still the one that is asked for, and the server refuses it', async () => {
    const { editor, closed } = await openWithIt()
    await (await typedIn(editor))()
    await closed()
    answers['/api/invoices'] = async () => json(400, { error: { code: 'INVOICE_PAYEE_ACCOUNT_INVALID' } })
    expect(await confirmed(editor)).toMatchObject({ payment_cash_account_id: ACCOUNT })
    expect(editor.confirm().open).toBe(true)
    // Closed again, the confirm no longer keeps it on the invoice.
    await editor.act(() => editor.confirm().onOpenChange(false))
    delete answers['/api/invoices']
    requests = []
    await editor.send()
    expect(await confirmed(editor)).toMatchObject({ payment_cash_account_id: '' })
    await editor.unmount()
  })
})

/** A list of customers that is read again has changed whenever anyone has changed anything on a card in it. */
describe.each<[what: string, open: () => Promise<Editor>, due: string]>([
  [
    'a due date that a person has picked',
    async () => {
      const editor = await openEditor()
      await editor.fill('due_date', '2099-06-30')
      return editor
    },
    '2099-06-30',
  ],
  [
    'the due date of a saved draft',
    () => openEditor({ id: 'draft', status: 'draft', invoice_date: '2026-12-01', due_date: '2027-06-30' }, { mode: 'edit' }),
    '2027-06-30',
  ],
])('%s stands when the customers are read again', (_what, open, due) => {
  const changedCards: [what: string, changed: () => Partial<World>][] = [
    ['another customer', () => withCard(PRIVATE, { phone: '070' })],
    ["the customer's phone number", () => withCard(SWEDISH, { phone: '070' })],
    ["the customer's payment terms", () => withCard(SWEDISH, { default_payment_terms: 14 })],
  ]
  it.each(changedCards)('before the send is pressed: %s', async (_changed, changed) => {
    const editor = await open()
    await editor.readAgain(changed())
    await (await typedIn(editor))()
    expect(await confirmed(editor)).toMatchObject({ due_date: due })
    await editor.unmount()
  })

  it.each(changedCards)('while the send waits: %s', async (_changed, changed) => {
    const editor = await open()
    const over = await typedIn(editor)
    await editor.readAgain(changed())
    await over()
    expect(await confirmed(editor)).toMatchObject({ due_date: due })
    await editor.unmount()
  })

  it.each(changedCards)('while the confirm is open: %s', async (_changed, changed) => {
    const editor = await open()
    await (await typedIn(editor))()
    await editor.readAgain(changed())
    expect(await confirmed(editor)).toMatchObject({ due_date: due })
    await editor.unmount()
  })
})

it("a saved draft's empty reference stands, whatever is on its customer's card", async () => {
  Object.assign(world, withCard(SWEDISH, { invoice_reference: 'Kim', invoice_marking: 'PO 7' }))
  const editor = await openEditor({ id: 'draft', status: 'draft', invoice_date: '2026-12-01', due_date: '2026-12-31' }, { mode: 'edit' })
  await editor.readAgain(withCard(PRIVATE, { phone: '070' }))
  await (await typedIn(editor))()
  expect(await confirmed(editor)).toMatchObject({ your_reference: '', invoice_marking: '' })
  await editor.unmount()
})

it('the due date stands when the customers are read again while the invoice date is typed', async () => {
  const editor = await openEditor()
  await editor.fill('invoice_date', '2026-01-02')
  await editor.fill('invoice_date', '')
  await editor.readAgain(withCard(PRIVATE, { phone: '070' }))
  await editor.fill('invoice_date', '2026-01-02')
  await (await typedIn(editor))()
  expect(await confirmed(editor)).toMatchObject({ invoice_date: '2026-01-02', due_date: '2026-02-01' })
  await editor.unmount()
})

describe('the due date follows the payment terms on the card', () => {
  const inDays = (days: number) => addDaysIso(todayIsoStockholm(), days)
  const editCard = async (editor: Editor, changed: Partial<Customer>) => {
    await editor.act(() => editor.component('EditCustomerDialog').onSaved())
    await editor.readAgain(withCard(SWEDISH, changed))
  }
  it.each<[what: string, change: (editor: Editor) => Promise<unknown>, due: string]>([
    ['of another customer that is picked', (editor) => editor.fill('customer_id', PRIVATE), inDays(10)],
    [
      'of the customer that is picked again',
      async (editor) => {
        await editor.fill('customer_id', '')
        await editor.fill('customer_id', SWEDISH)
      },
      inDays(30),
    ],
    ['that were changed from the editor', (editor) => editCard(editor, { default_payment_terms: 14 }), inDays(14)],
    [
      'of a customer that comes with the list',
      async (editor) => {
        const { customers } = world
        await editor.readAgain({ customers: [] })
        await editor.fill('customer_id', PRIVATE)
        await editor.readAgain({ customers })
      },
      inDays(10),
    ],
    ['but not a card that was saved from the editor with the same terms', (editor) => editCard(editor, { phone: '070' }), '2099-06-30'],
  ])('%s', async (_what, change, due) => {
    Object.assign(world, withCard(PRIVATE, { default_payment_terms: 10 }))
    const editor = await openEditor()
    await editor.fill('due_date', '2099-06-30')
    await change(editor)
    await (await typedIn(editor))()
    expect(await confirmed(editor)).toMatchObject({ due_date: due })
    await editor.unmount()
  })
})

describe('an invoice that is still the one the send was pressed with', () => {
  it('a price changed and changed back', async () => {
    const editor = await openEditor()
    const over = await typedIn(editor)
    await editor.fill('items.0.unit_price', 450)
    await editor.fill('items.0.unit_price', 500)
    await over()
    expect(await confirmed(editor)).toMatchObject({ items: [{ unit_price: 500 }, { unit_price: 100 }] })
    await editor.unmount()
  })

  it('a field opened on a new invoice and left empty', async () => {
    const editor = await openEditor({}, { mode: 'create', initial: undefined, initialCustomerId: SWEDISH })
    await editor.press('+add_row')
    await editor.fill('items.0.description', 'Arbete')
    await editor.fill('items.0.unit_price', 500)
    const over = await typedIn(editor)
    await editor.press('+invoice_marking_label')
    await editor.act(() => editor.byId('invoice_marking').ref({ name: 'invoice_marking', type: 'text', value: '' }))
    await over()
    expect(await confirmed(editor)).toMatchObject({ items: [{ unit_price: 500 }] })
    await editor.unmount()
  })
})

it('an invoice that has changed is not asked for a logo first', async () => {
  world.settings = { ...world.settings, logo_url: null }
  const editor = await openEditor()
  const over = await typedIn(editor)
  await editor.fill('items.0.unit_price', 450)
  await over()
  stopped(editor)
  expect(editor.component('FirstInvoiceLogoPrompt').open).toBe(false)
  await editor.send()
  expect(editor.component('FirstInvoiceLogoPrompt').open).toBe(true)
  await editor.unmount()
})

describe('until the confirm is there the top bar is busy, and takes no other press', () => {
  it.each<[what: string, wait: Wait, company?: () => Partial<World>]>([
    ['payment details typed in', typedIn],
    ['the first logo', firstLogo, () => ({ settings: { ...world.settings, logo_url: null } })],
  ])('while the number is read after %s', async (_what, wait, company) => {
    Object.assign(world, company?.())
    const editor = await openEditor()
    const over = await wait(editor)
    expect(editor.topBar().primary).toMatchObject({ loading: false, disabled: false })
    const arrive = takesItsTime('/api/invoices/next-number', () => json(200, { data: { preview: 'F-8' } }))
    await over()
    expect(editor.topBar().primary).toMatchObject({ loading: true, disabled: true })
    await editor.send('save_draft')
    expect(requests).toEqual([])
    await editor.act(arrive)
    expect(editor.topBar().primary).toMatchObject({ loading: false, disabled: false })
    await confirmed(editor)
    await editor.unmount()
  })

  describe.each<[what: string, wait: Wait, start?: object]>([
    ['payment details typed in', typedIn],
    ['the account for a currency', accountChosen, { currency: 'EUR' }],
  ])('while the settings are read again after %s', (_what, wait, start) => {
    it('until they are there', async () => {
      let read!: () => void
      world.refetch = () => new Promise<void>((resolve) => (read = resolve))
      const editor = await openEditor(start)
      await (await wait(editor))()
      expect(editor.topBar().primary).toMatchObject({ loading: true, disabled: true })
      expect(editor.confirm().open).toBe(false)
      await editor.act(() => read())
      expect(editor.topBar().primary).toMatchObject({ loading: false, disabled: false })
      await confirmed(editor)
      await editor.unmount()
    })

    it.each([
      ['that never come', () => new Promise(() => {}), 5000],
      ['that cannot be read', () => Promise.reject(new TypeError('Failed to fetch')), 0],
    ])('and goes on without settings %s', async (_which, refetch, ms) => {
      world.refetch = refetch
      const editor = await openEditor(start)
      vi.stubGlobal('document', { ...document, getElementById: nothing })
      await (await wait(editor))()
      expect(editor.topBar().primary).toMatchObject({ loading: ms > 0, disabled: ms > 0 })
      await editor.act(() => void vi.advanceTimersByTime(ms))
      expect(editor.topBar().primary).toMatchObject({ loading: false, disabled: false })
      await confirmed(editor)
      // What was saved is not said to have failed.
      expect(toast.mock.calls.filter(([said]) => said.variant === 'destructive')).toEqual([])
      await editor.unmount()
    })
  })

  it('and the logo does not ask once more for details that could not be read again', async () => {
    Object.assign(world, { settings: { ...world.settings, logo_url: null }, refetch: () => Promise.reject(new TypeError('Failed to fetch')) })
    const editor = await openEditor()
    await editor.send()
    await editor.act(() => void editor.component('BankDetailsSetupForm').onComplete())
    await editor.act(() => editor.component('FirstInvoiceLogoPrompt').onClose())
    await confirmed(editor)
    await editor.unmount()
  })

  it('but not for payment details that no send waits for', async () => {
    let read!: () => void
    world.refetch = () => new Promise<void>((resolve) => (read = resolve))
    const editor = await openEditor()
    await editor.act(() => editor.component('PaymentSummary').onAddDetails())
    await editor.act(() => void editor.component('BankDetailsSetupForm').onComplete())
    expect(editor.topBar().primary).toMatchObject({ loading: false, disabled: false })
    await editor.act(() => read())
    expect(editor.confirm().open).toBe(false)
    await editor.unmount()
  })
})

it('a draft that is saved instead takes the place of the send that waits', async () => {
  const editor = await openEditor()
  const over = await typedIn(editor)
  const saved = takesItsTime('/api/invoices', () => json(200, { data: { id: 'saved', invoice_number: null } }))
  await editor.send('save_draft')
  await over()
  expect(editor.confirm().open).toBe(false)
  await editor.act(saved)
  expect(editor.confirm().open).toBe(false)
  expect(requests.map(({ url }) => url)).toEqual(['/api/invoices'])
  await editor.unmount()
})

it('nothing goes on, and nothing is said, once the editor is left', async () => {
  const editor = await openEditor()
  const over = await nextNumber(editor)
  await editor.fill('items.0.unit_price', 450)
  await editor.unmount()
  const looked = vi.fn(() => [])
  vi.stubGlobal('document', { querySelectorAll: looked })
  await over()
  vi.advanceTimersByTime(5000)
  expect(looked).not.toHaveBeenCalled()
  expect(toast).not.toHaveBeenCalled()
})

it.each([
  ['a number', { preview: 'F-7' }],
  // The series was behind when the editor opened: the confirm would continue it on F-9.
  ['a series', { behind: true, continue_number: 'F-9', highest_number: 'F-8', first_allowed: 9 }],
])('%s that the payment details form may have changed is not stated until it is read again', async (_what, data) => {
  answers['/api/invoices/next-number'] = async () => json(200, { data })
  const editor = await openEditor()
  const over = await typedIn(editor)
  // The confirm gives up on its answer, the top bar still waits for one.
  answers['/api/invoices/next-number'] = async (init) => (init?.signal ? json(500, {}) : new Promise(() => {}))
  await over()
  expect(editor.confirm()).toMatchObject({ open: true, title: expect.stringMatching(/^confirm_title_manual_no_number/) })
  expect(editor.confirm().rows.map(({ value }) => value)).toContain('confirm_number_next')
  await confirmed(editor)
  expect(requests.map(({ url }) => url)).toEqual(['/api/invoices', '/api/invoices/saved/mark-sent'])
  await editor.unmount()
})

it('the top bar states the number that the payment details form has set, with no send waiting', async () => {
  const editor = await openEditor()
  expect(editor.topBar().meta).toContain('F-7')
  await editor.act(() => editor.component('PaymentSummary').onAddDetails())
  answers['/api/invoices/next-number'] = async () => json(200, { data: { preview: '2026-101' } })
  await editor.act(() => editor.component('BankDetailsSetupForm').onComplete())
  expect(editor.topBar().meta).toContain('2026-101')
  await editor.unmount()
})

it('a number read for another kind of document than the one on the page is not shown', async () => {
  const editor = await openEditor()
  const over = await nextNumber(editor)
  answers = { '/api/invoices/next-number?document_type=proforma': async () => json(200, { data: { preview: 'P-3' } }), ...answers }
  await editor.act(() => editor.topBar().onDocumentTypeChange('proforma'))
  await over()
  stopped(editor)
  expect(editor.topBar().meta).toContain('P-3')
  await editor.unmount()
})

it('nor one that the page asked for before the kind of document changed', async () => {
  const arrive = takesItsTime('/api/invoices/next-number', () => json(200, { data: { preview: 'F-8' } }))
  answers = { '/api/invoices/next-number?document_type=proforma': async () => json(200, { data: { preview: 'P-3' } }), ...answers }
  const editor = await openEditor()
  await editor.act(() => editor.topBar().onDocumentTypeChange('proforma'))
  await editor.act(arrive)
  expect(editor.topBar().meta).toContain('P-3')
  await editor.unmount()
})

it.each<[what: string, wait: Wait, company?: () => Partial<World>]>([
  ['the payment details form has set', typedIn],
  ['is left when somebody else has taken one', firstLogo, () => ({ settings: { ...world.settings, logo_url: null } })],
])('the confirm shows the number that %s', async (_what, wait, company) => {
  Object.assign(world, company?.())
  const editor = await openEditor()
  const over = await wait(editor)
  answers['/api/invoices/next-number'] = async () => json(200, { data: { preview: '2026-101' } })
  await over()
  expect(editor.confirm()).toMatchObject({ open: true, title: expect.stringContaining('"number":"2026-101"') })
  await editor.unmount()
})

it.each<[what: string, late: () => Response]>([
  ['an older number', () => json(200, { data: { preview: 'F-7' } })],
  ['an answer without one', () => json(500, {})],
  ['no answer', () => { throw new TypeError('Failed to fetch') }],
])('the number that the confirm has read stands when the page is given %s after it', async (_what, late) => {
  const editor = await openEditor()
  const over = await typedIn(editor)
  // Both ask for it once the details are saved, and the page gets its answer last.
  const arrive = takesItsTime('/api/invoices/next-number', late)
  const toThePage = answers['/api/invoices/next-number']!
  const series = { behind: true, continue_number: 'F-9', highest_number: 'F-8', first_allowed: 9 }
  answers['/api/invoices/next-number'] = async (init) => (init?.signal ? json(200, { data: series }) : toThePage())
  await over()
  const { title } = editor.confirm()
  expect(title).toContain('F-9')
  await editor.act(arrive)
  expect(editor.confirm()).toMatchObject({ open: true, title })
  await confirmed(editor)
  expect(requests.map(({ url }) => url)).toEqual(['/api/settings', '/api/invoices', '/api/invoices/saved/mark-sent'])
  await editor.unmount()
})

it('after a confirm that was closed the page still takes the number of another kind of document', async () => {
  answers = { '/api/invoices/next-number?document_type=proforma': async () => json(200, { data: { preview: 'P-3' } }), ...answers }
  const editor = await openEditor()
  await (await typedIn(editor))()
  await editor.act(() => editor.confirm().onOpenChange(false))
  await editor.act(() => editor.topBar().onDocumentTypeChange('proforma'))
  expect(editor.topBar().meta).toContain('P-3')
  await editor.unmount()
})

it.each<[what: string, read: () => Response, meanwhile: (editor: Editor) => unknown]>([
  ['was stopped', () => json(200, { data: { preview: 'F-8' } }), (editor) => editor.fill('items.0.unit_price', 450)],
  ['could not read one', () => json(500, {}), nothing],
])('the page takes the number it asked for when a send %s', async (_what, read, meanwhile) => {
  world.settings = { ...world.settings, ...PAYMENT_DETAILS }
  const toThePage = takesItsTime('/api/invoices/next-number', () => json(200, { data: { preview: 'F-7' } }))
  const page = answers['/api/invoices/next-number']!
  const toTheConfirm = takesItsTime('/api/invoices/next-number', read)
  const confirm = answers['/api/invoices/next-number']!
  answers['/api/invoices/next-number'] = (init) => (init?.signal ? confirm() : page())
  const editor = await openEditor()
  await editor.send()
  await meanwhile(editor)
  await editor.act(toTheConfirm)
  await editor.act(toThePage)
  expect(editor.topBar().meta).toContain('F-7')
  await editor.unmount()
})

it('nothing is taken off the screen when no send waits', async () => {
  const editor = await openEditor({ currency: 'EUR' })
  await editor.act(() => editor.component('PaymentSummary').onChooseAccount(ACCOUNT))
  expect(toast).toHaveBeenCalledOnce()
  expect(dismiss).not.toHaveBeenCalled()
  await editor.unmount()
})

describe.each<[what: string, currency: string, other: string, save: (editor: Editor) => Promise<() => Promise<unknown>>]>([
  [
    'an account chosen',
    'EUR',
    'USD',
    async (editor) => {
      const saved = takesItsTime('/api/cash-accounts/payee-defaults', () => json(200, { data: { accounts: [account], defaults: [] } }))
      await editor.act(() => void editor.component('PaymentSummary').onChooseAccount(ACCOUNT))
      return () => editor.act(saved)
    },
  ],
  [
    'payment details typed in',
    'SEK',
    'EUR',
    async (editor) => {
      // The form answers the editor as it was when the details were saved.
      const { onComplete } = editor.component('BankDetailsSetupForm')
      return () => editor.act(() => void onComplete())
    },
  ],
])('%s for the currency the invoice had', (_what, currency, other, save) => {
  /** The save is under way; after it the settings are read again, until `read`. */
  async function saving(pressed: boolean) {
    let read!: () => void
    world.refetch = () => new Promise<void>((resolve) => (read = resolve))
    const editor = await openEditor({ currency })
    vi.stubGlobal('document', { ...document, getElementById: nothing })
    if (pressed) await editor.send()
    else if (currency === 'SEK') await editor.act(() => editor.component('PaymentSummary').onAddDetails())
    return { editor, saved: await save(editor), read: () => editor.act(() => read()) }
  }

  it.each([['during the save'], ['while the settings are read again']])('lets no send through for the one it has now, pressed %s', async (when) => {
    const { editor, saved, read } = await saving(false)
    if (when !== 'during the save') await saved()
    await editor.fill('currency', other)
    await editor.send()
    if (when === 'during the save') await saved()
    await read()
    expect(editor.confirm().open).toBe(false)
    expect(editor.topBar().failure).toBeNull()
    // It still waits for an account of its own.
    await editor.act(() => editor.component('PaymentSummary').onChooseAccount(ACCOUNT))
    await read()
    expect(await confirmed(editor)).toMatchObject({ currency: other })
    await editor.unmount()
  })

  it('lets the send through once the invoice has it again', async () => {
    const { editor, saved, read } = await saving(true)
    await editor.fill('currency', other)
    await saved()
    await editor.fill('currency', currency)
    await read()
    expect(await confirmed(editor)).toMatchObject({ currency })
    await editor.unmount()
  })
})

it('a number that was read for an earlier press opens no confirm for one that waits for an account', async () => {
  const editor = await openEditor()
  vi.stubGlobal('document', { ...document, getElementById: nothing })
  // Pressed while the details are read again, so the top bar is free during the number too.
  let read!: () => void
  world.refetch = () => new Promise<void>((resolve) => (read = resolve))
  await editor.act(() => editor.component('PaymentSummary').onAddDetails())
  await editor.act(() => void editor.component('BankDetailsSetupForm').onComplete())
  await editor.send()
  const arrive = takesItsTime('/api/invoices/next-number', () => json(200, { data: { preview: 'F-8' } }))
  await editor.act(() => read())
  expect(editor.topBar().primary).toMatchObject({ disabled: false })
  await editor.fill('currency', 'EUR')
  await editor.send()
  await editor.act(arrive)
  expect(editor.confirm().open).toBe(false)
  expect(editor.topBar().failure).toBeNull()
  await editor.act(() => editor.component('PaymentSummary').onChooseAccount(ACCOUNT))
  await editor.act(() => read())
  expect(await confirmed(editor)).toMatchObject({ currency: 'EUR' })
  await editor.unmount()
})

it('the newest send opens the confirm, and only once', async () => {
  const editor = await openEditor()
  const older = await typedIn(editor)
  await editor.fill('items.0.unit_price', 450)
  const newer = await typedIn(editor)
  await newer()
  expect(await confirmed(editor)).toMatchObject({ items: [{ unit_price: 450 }, { unit_price: 100 }] })
  expect(editor.confirm().open).toBe(false)
  await older()
  expect(editor.confirm().open).toBe(false)
  expect(editor.topBar().failure).toBeNull()
  await editor.unmount()
})

it('a customer that the VAT of the invoice no longer fits is not sent it', async () => {
  customerOf(GERMAN).vat_number_validated = true
  const goods = { vat_statement: { ...NO_VAT_STATEMENT, vat_treatment: 'reverse_charge', delivery_country: 'DE' }, items: [row('Bord', 500, { vat_rate: 0 })] }
  const editor = await openEditor({ customer_id: GERMAN, ...goods })
  const over = await typedIn(editor)
  await editor.readAgain(withCard(GERMAN, { vat_number: null, vat_number_validated: false }))
  await over()
  stopped(editor)
  await editor.unmount()
})

it('the invoice that the confirm showed when it was pressed is sent, whatever the app changes on the way', async () => {
  answers['/api/invoices/next-number'] = async () =>
    json(200, { data: { behind: true, continue_number: 'F-9', highest_number: 'F-8', first_allowed: 9 } })
  const seriesContinued = takesItsTime('/api/settings', () => json(200, {}))
  const editor = await openEditor({ customer_id: GERMAN })
  await (await typedIn(editor))()
  await editor.act(() => editor.byId('swedish-vat-acknowledged').onCheckedChange(true))
  await confirmed(editor, async () => {
    await editor.readAgain(withCard(GERMAN, { vat_number_validated: true, default_payment_terms: 90 }))
    await editor.act(seriesContinued)
  })
  await editor.unmount()
})

describe('a recipient domain that takes no mail is named in the confirm', () => {
  beforeEach(() => {
    world.settings = { ...world.settings, ...PAYMENT_DETAILS, invoice_email_cc_addresses: ['arkiv@arkviet.se'] }
    customerOf(SWEDISH).email = 'faktura@exmaple.se'
    answers['/api/invoices/email-domain'] = async () => json(200, { data: { domains: [{ status: 'no_mail' }, { status: 'no_mail' }] } })
  })

  /** What the confirm says of the addresses it sends to, once DNS has answered. */
  async function saidOfRecipients(editor: Editor) {
    const props = editor.component('NoMailDomainsNotice') as Parameters<typeof NoMailDomainsNotice>[0] | undefined
    if (!props) return null
    const notice = await renderHook(() => NoMailDomainsNotice(props), undefined)
    await notice.act(() => vi.advanceTimersByTimeAsync(1000).then(() => {}))
    const said = textOf(notice.current)
    await notice.unmount()
    return said
  }

  it.each([
    ['email', 'recipient_domains_no_mail {"domains":"exmaple.se, arkviet.se"}'],
    ['issue_paid', 'recipient_domains_no_mail {"domains":"exmaple.se, arkviet.se"}'],
    // By hand it goes where the person sends it: to the customer's own address.
    ['manual', 'recipient_domain_no_mail {"domain":"exmaple.se"}'],
    ['peppol', null],
    ['kivra', null],
    ['create', null],
  ])('%s', async (way, said) => {
    const editor = await openEditor()
    await editor.send(way)
    expect(editor.confirm().open).toBe(true)
    expect(await saidOfRecipients(editor)).toBe(said)
    await editor.unmount()
  })

  it('and the customer card opens over the invoice, which stays as it was written', async () => {
    const editor = await openEditor()
    await editor.send('email')
    await editor.act(() => editor.component('NoMailDomainsNotice').onOpenCustomer())
    expect(editor.confirm().open).toBe(false)
    expect(editor.component('EditCustomerDialog')).toMatchObject({ customerId: SWEDISH, open: true })
    await editor.unmount()
  })

  it('but not while the invoice is sent: the confirm stays until the answer is in', async () => {
    const editor = await openEditor()
    await editor.send('email')
    const sent = takesItsTime('/api/invoices', () => json(200, { data: { id: 'saved', invoice_number: 'F-7' } }))
    await editor.act(() => editor.confirm().onConfirm())
    expect(editor.confirm()).toMatchObject({ open: true, busy: true })
    expect(editor.component('NoMailDomainsNotice').onOpenCustomer).toBeUndefined()
    await editor.act(sent)
    await editor.unmount()
  })
})

it.each([['issue_paid', '1930'], ['manual', '1510']])('the verifikat in the confirm has the öre on 3740, and none when it is switched off: %s', async (way, takes) => {
  const verifikat = async (is_active: boolean) => {
    world.accounts = [...world.accounts, { account_number: '3740', account_name: 'Öres- och kronutjämning', is_active }]
    const editor = await openEditor({ items: [row('Arbete', 550)] })
    await (await nextNumber(editor, way))()
    const { lines } = editor.confirm().voucher
    await editor.unmount()
    return lines.map((line) => [line.account_number, Number(line.debit_amount) - Number(line.credit_amount)])
  }
  const sale = [['3001', -550], ['2611', -137.5]]
  expect(await verifikat(true)).toEqual([[takes, 688], ...sale, ['3740', -0.5]])
  world.accounts = world.accounts.slice(0, 1)
  expect(await verifikat(false)).toEqual([[takes, 687.5], ...sale])
})

describe('the email text written for the invoice', () => {
  const draft = { id: 'draft', status: 'draft', invoice_date: '2026-12-01', due_date: '2026-12-31' }
  const written = { subject: 'Faktura {fakturanummer} för maj', body: 'Här är majfakturan.' }
  /** The Mejl tab as it is drawn now. */
  const mailTab = (editor: Editor) =>
    editor.all((el) => el.props.renderEmail)[0]!.renderEmail().props as {
      override: typeof written | null; onOverrideChange: (text: typeof written | null) => void
    }
  // A saved draft's own button is the save.
  const save = (editor: Editor) => editor.act(() => editor.topBar().primary.onClick())
  const savedBody = () => requests.find((request) => request.url.startsWith('/api/invoices'))!.body!

  it('is saved with the draft, and is there when the draft is opened again', async () => {
    const editor = await openEditor(draft, { mode: 'edit' })
    await editor.act(() => mailTab(editor).onOverrideChange(written))
    await save(editor)
    await editor.unmount()
    const body = savedBody()
    expect(body).toMatchObject({ email_subject: written.subject, email_body: written.body })

    const again = await openEditor({ ...draft, email_subject: body.email_subject, email_body: body.email_body }, { mode: 'edit' })
    expect(mailTab(again).override).toEqual(written)
    // Reset goes back to the company's text, and the save takes the saved one off.
    requests = []
    await again.act(() => mailTab(again).onOverrideChange(null))
    await save(again)
    await again.unmount()
    expect(savedBody()).toMatchObject({ email_subject: null, email_body: null })
  })
})
