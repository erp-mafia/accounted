/**
 * The price on an article's line when the document changes currency, in the
 * three forms with an article picker. The rule is one (lib/articles/line-price.ts);
 * here each form is run, since each has to tell the rule the same things
 * about its lines and to ask it on every change.
 */
import { Controller, type Control } from 'react-hook-form'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, json, press, type Drawn, type Page } from '@/tests/drawn'
import { createMockSupabase } from '@/tests/helpers'
import { renderHook } from '@/tests/render-hook'

const { EURO, KRONA, KRONA_2 } = vi.hoisted(() => ({
  EURO: '3f0c1f0e-6f0a-4c5e-9d55-0d3a3c6f7a01',
  KRONA: '3f0c1f0e-6f0a-4c5e-9d55-0d3a3c6f7a02',
  KRONA_2: '3f0c1f0e-6f0a-4c5e-9d55-0d3a3c6f7a03',
}))

vi.mock('next-intl', () => {
  // The key stands for its text: the tests press and read by it.
  const t = (key: string) => key
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('next/navigation', () => {
  const router = { push: () => {}, replace: () => {}, back: () => {} }
  const params = new URLSearchParams()
  return { useRouter: () => router, useSearchParams: () => params, usePathname: () => '/invoices/new' }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))
vi.mock('@/contexts/CompanyContext', () => {
  const context = { company: { id: 'company', entity_type: 'aktiebolag' }, role: 'owner' }
  return { useCompany: () => context, useFreeEmails: () => null, useEmailSending: () => false }
})
vi.mock('@/lib/supabase/client', () => ({ createClient: () => createMockSupabase().supabase }))
vi.mock('@/components/invoices/editor/use-editor-previews', () => ({ useInvoicePdfPreview: () => ({ missing: [] }) }))
vi.mock('@/lib/reference-data/hooks', () => {
  const article = (id: string, price_excl_vat: number, currency: string) => ({
    id, name: id, type: 'service', unit: 'st', price_excl_vat, currency, vat_rate: 25, revenue_account: null, active: true,
  })
  const german = {
    vat_registration_id: 'de', country: 'DE', vat_number: 'DE123456789', currency: 'EUR', rates: [19, 7],
    valid_from: null, valid_to: null, archived: false, accounts: [], missing_accounts: [],
  }
  const none: unknown[] = []
  const reference = {
    isLoading: false, error: null, settings: null, refresh: () => {}, refetch: () => {}, updateSettings: () => {},
    customers: none, accounts: none, periods: none, dimensions: none, designs: none, registrations: [german],
    articles: [article(EURO, 100, 'EUR'), article(KRONA, 500, 'SEK'), article(KRONA_2, 300, 'SEK')],
  }
  return new Proxy({}, { has: () => true, get: (_, name) => (name === 'then' ? undefined : () => reference) })
})

import { ArticlePriceNote } from '@/components/articles/ArticlePriceNote'
import ArticleCombobox from '@/components/invoices/ArticleCombobox'
import InvoiceEditor from '@/components/invoices/InvoiceEditor'
import NewRecurringScheduleDialog from '@/components/invoices/NewRecurringScheduleDialog'
import SalesOrderForm from '@/components/sales-orders/SalesOrderForm'

const nothing = () => {}
const CUSTOMER = '3f0c1f0e-6f0a-4c5e-9d55-0d3a3c6f7a10'

interface Form {
  page: Page
  /** Picks the article on a line, or on a new one after the last. 'none' takes the article off it. */
  pick(line: number, article: string): Promise<void>
  /** A person types in the line's price field; null empties it. */
  type(line: number, price: number | null): Promise<void>
  currency(next: string): Promise<void>
  remove(line: number): Promise<void>
  save(): Promise<void>
}

/** The lines of a saved document, by article and price. */
type SavedLine = [article_id: string, unit_price: number]
const savedItems = (lines: SavedLine[]) =>
  lines.map(([article_id, unit_price], sort_order) => ({
    sort_order, line_type: 'product', description: 'Rad', quantity: 1, unit: 'st', unit_price, discount_percent: 0, vat_rate: 25, article_id,
  }))

const all = (page: Page, matches: (el: Drawn) => boolean) => drawn(page.current).filter(matches)
const named = (el: Drawn, name: string) => (el.type as { name?: string }).name === name

/** The component that holds the form's state, run as the outer one draws it. */
async function inner(outer: () => unknown, name: string): Promise<Page> {
  const frame = await renderHook(outer, undefined)
  const form = drawn(frame.current).find((el) => named(el, name))!
  await frame.unmount()
  const page = await renderHook(() => (form.type as unknown as (props: unknown) => unknown)(form.props), undefined)
  Object.assign(window, { setTimeout, clearTimeout })
  return page
}

/** What a Controller draws, its change passed on to the form as react-hook-form does. */
function controlled(page: Page, name: string): Drawn {
  const { props } = all(page, (el) => el.type === Controller && el.props.name === name)[0]!
  const onChange = (value: unknown) =>
    (props.control as Control).register(name).onChange({ type: 'change', target: { name, value } })
  return props.render({ field: { name, onChange, onBlur: nothing, ref: nothing } })
}

// Every product line has a note under its price field, which reads the price and the document's currency.
const notes = (page: Page) => all(page, (el) => el.type === ArticlePriceNote).map((el) => el.props)
const prices = ({ page }: Form) => notes(page).map(({ price }) => (Number.isNaN(price) ? null : price))
const currencyOf = ({ page }: Form) => notes(page)[0]!.currency

const pickInCombobox = (page: Page, line: number, article: string) =>
  page.act(() => all(page, (el) => el.type === ArticleCombobox)[line]!.props.onChange(article))
const submit = (page: Page) =>
  page.act(() => all(page, (el) => el.props.onSubmit)[0]!.props.onSubmit({ preventDefault: nothing }))

const savedInvoice = (lines: SavedLine[], currency: string) => ({
  id: 'inv', customer_id: CUSTOMER, currency, invoice_date: '2026-12-01', due_date: '2026-12-31', document_type: 'invoice', items: savedItems(lines),
})
const openInvoice = (saved?: SavedLine[], currency = 'SEK') =>
  openEditor(saved ? { mode: 'copy', initial: savedInvoice(saved, currency) } : { mode: 'create' })

async function openEditor(props: object) {
  const page = await inner(() => InvoiceEditor(props as never), 'InvoiceEditorForm')
  const rowMenu = (line: number, action: string) =>
    page.act(() => all(page, (el) => el.props.onSelect && [el.props.children].flat().includes(action))[line]!.props.onSelect())
  return {
    page,
    rowMenu,
    async pick(line, article) {
      if (line < notes(page).length) {
        await rowMenu(line, 'row_menu_pick_article')
        return page.act(() => controlled(page, `items.${line}.article_id`).props.onChange(article))
      }
      await page.act(() => all(page, (el) => el.props.role === 'combobox')[0]!.props.onFocus())
      const option = all(page, (el) => el.props.role === 'option' && el.key === article)[0]!
      await page.act(() => option.props.onPointerDown({ preventDefault: nothing }))
    },
    type: (line, price) =>
      page.act(() => controlled(page, `items.${line}.unit_price`).props.onValueChange(price ?? Number.NaN)),
    async currency(next) {
      await page.act(() => all(page, (el) => named(el, 'DetailsChips'))[0]?.props.onSelect('currency'))
      await page.act(() => controlled(page, 'currency').props.onValueChange(next))
    },
    remove: (line) => rowMenu(line, 'row_menu_remove_row'),
    save: () =>
      page.act(() => {
        const topBar = all(page, (el) => el.props.renderTopBar)[0]!.props.renderTopBar(null)
        topBar.props.menu.actions.find((action: { key: string }) => action.key === 'save_draft').onSelect()
      }),
  } satisfies Form & { rowMenu: unknown }
}

async function openSchedule(saved?: SavedLine[], currency = 'SEK'): Promise<Form> {
  const schedule = saved && {
    id: 's', customer_id: CUSTOMER, name: 'Avtal', status: 'active', day_of_month: 1, interval_months: 1,
    next_run_date: '2099-01-01', payment_terms_days: 30, currency, auto_send: false, items: savedItems(saved),
  }
  const props = { open: true, onOpenChange: nothing, onSaved: nothing, schedule: schedule as never }
  const page = await inner(() => NewRecurringScheduleDialog(props), 'NewRecurringScheduleForm')
  return {
    page,
    async pick(line, article) {
      if (line === notes(page).length) await press(page, 'add_row')
      await pickInCombobox(page, line, article)
    },
    type(line, price) {
      const { name, onChange } = all(page, (el) => el.props.name === `items.${line}.unit_price`)[0]!.props
      return page.act(() => onChange({ type: 'change', target: { name, value: price ?? Number.NaN } }))
    },
    currency: (next) => page.act(() => controlled(page, 'currency').props.onValueChange(next)),
    remove: (line) => press(page, 'remove_row', line),
    save: () => submit(page),
  }
}

async function openOrder(saved?: SavedLine[], currency = 'SEK'): Promise<Form> {
  const initial = saved && { id: 'o', customer_id: CUSTOMER, order_date: '2026-12-01', currency, items: savedItems(saved) }
  const page: Page = await renderHook(() => SalesOrderForm({ mode: saved ? 'edit' : 'create', initial: initial as never }), undefined)
  return {
    page,
    async pick(line, article) {
      if (line === notes(page).length) await press(page, 'add_row')
      await pickInCombobox(page, line, article)
    },
    type(line, price) {
      const field = all(page, (el) => el.props['aria-label'] === 'th_unit_price')[line]!
      return page.act(() => field.props.onChange({ target: { value: price === null ? '' : String(price) } }))
    },
    currency(next) {
      const select = all(page, (el) => el.props.onValueChange && drawn(el).some((part) => part.props.id === 'so-currency'))[0]!
      return page.act(() => select.props.onValueChange(next))
    },
    remove: (line) => press(page, 'remove_row', line),
    save: () => submit(page),
  }
}

let sent: { items: { unit_price: number }[] }[]
beforeEach(() => {
  // The forms' timers move the caret and the page, and watch a red line: none has to run.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  sent = []
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    if (init?.method) sent.push(JSON.parse(String(init.body)))
    return json(200, { data: init?.method ? { id: 'saved' } : null })
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe.each([
  ['the invoice editor', openInvoice],
  ['a recurring invoice', openSchedule],
  ['a sales order', openOrder],
])('%s', (_form, open: (saved?: SavedLine[], currency?: string) => Promise<Form>) => {
  it('an article that changes the currency by itself brings the prices of the other lines along', async () => {
    const form = await open()
    await form.pick(0, EURO)
    await form.pick(1, KRONA)
    expect([currencyOf(form), prices(form)]).toEqual(['EUR', [100, null]])
    await form.pick(0, KRONA_2)
    expect([currencyOf(form), prices(form)]).toEqual(['SEK', [300, 500]])
    await form.page.unmount()
  })

  it('a price a person typed stays, also one that is the price of the article', async () => {
    const form = await open()
    await form.pick(0, KRONA)
    await form.pick(1, KRONA)
    await form.type(1, 500)
    await form.currency('EUR')
    expect(prices(form)).toEqual([null, 500])
    await form.page.unmount()
  })

  it('a price that took the place of a typed one is not a typed price', async () => {
    const form = await open()
    await form.pick(0, KRONA)
    await form.pick(1, KRONA)
    await form.type(0, null)
    await form.type(1, 480)
    await form.currency('EUR')
    await form.currency('SEK')
    await form.pick(1, KRONA_2)
    expect(prices(form)).toEqual([500, 300])
    await form.currency('EUR')
    expect(prices(form)).toEqual([null, null])
    await form.page.unmount()
  })

  it('a line gets back the price it was saved with, never that of another line', async () => {
    const form = await open([[KRONA, 450], [KRONA, 400]])
    await form.pick(2, KRONA)
    await form.currency('EUR')
    expect(prices(form)).toEqual([null, null, null])
    await form.currency('SEK')
    expect(prices(form)).toEqual([450, 400, 500])
    await form.currency('EUR')
    await form.remove(0)
    await form.currency('SEK')
    expect(prices(form)).toEqual([400, 500])
    await form.page.unmount()
  })

  it('a price that an article left on the line is no typed price either, once the article is off it', async () => {
    const form = await open([[KRONA, 450]])
    await form.pick(1, KRONA_2)
    await form.pick(0, 'none')
    await form.pick(1, 'none')
    expect(prices(form)).toEqual([450, 300])
    await form.currency('EUR')
    expect(prices(form)).toEqual([null, null])
    await form.save()
    expect(sent).toEqual([])
    await form.type(1, 28)
    await form.currency('SEK')
    expect(prices(form)).toEqual([450, 28])
    await form.page.unmount()
  })

  it('a saved document keeps its currency when an article priced in another is picked', async () => {
    const form = await open([[EURO, 90]], 'EUR')
    await form.pick(0, KRONA_2)
    expect([currencyOf(form), prices(form)]).toEqual(['EUR', [null]])
    await form.page.unmount()
  })

  it('a line left without a price asks for one, also once the article is off it', async () => {
    const form = await open([[KRONA, 450]])
    await form.pick(1, EURO)
    expect(prices(form)).toEqual([450, null])
    await form.pick(1, 'none')
    await form.save()
    expect(sent).toEqual([])
    await form.type(1, 1100)
    await form.save()
    expect(sent.map(({ items }) => items.map((item) => item.unit_price))).toEqual([[450, 1100]])
    await form.page.unmount()
  })
})

describe('only in the invoice editor', () => {
  const reading = {
    buyer: null, external_invoice_number: 'SB-1', invoice_date: '2026-12-01', due_date: '2026-12-31', received_date: '2026-12-02',
    currency: 'EUR', rows: [{ description: 'Royalty', quantity: 1, unit: 'st', unit_price: 900, vat_rate: 25 }],
  }
  it.each([
    ['a draft', { mode: 'edit', initial: savedInvoice([[EURO, 90]], 'EUR') }],
    ['a self-billed invoice read from its document', {
      mode: 'create', initialSelfBilled: true, selfBilledFromInbox: { inboxItemId: 'i', documentId: 'd', fileName: null, values: reading },
    }],
  ])('%s keeps its currency too when an article priced in another is picked', async (_name, props) => {
    const form = await openEditor(props)
    expect(currencyOf(form)).toBe('EUR')
    await form.pick(0, KRONA_2)
    expect([currencyOf(form), prices(form)]).toEqual(['EUR', [null]])
    await form.page.unmount()
  })

  it('a price typed including VAT is a typed price', async () => {
    const form = await openInvoice()
    await form.pick(0, KRONA)
    await form.rowMenu(0, 'row_menu_price_incl_vat_on')
    const field = control(form.page, 'invoice-line-incl-vat-0', 0, 'onChange')
    await form.page.act(() => field.props.onChange({ target: { value: '625' } }))
    expect(prices(form)).toEqual([500])
    await form.currency('EUR')
    expect(prices(form)).toEqual([500])
    await form.page.unmount()
  })

  it('a row that is moved takes the price it was saved with along', async () => {
    const form = await openInvoice([[KRONA, 450], [KRONA, 400]])
    const { values, onReorder } = all(form.page, (el) => el.props.onReorder)[0]!.props
    await form.page.act(() => onReorder([values[1], values[0]]))
    await form.currency('EUR')
    await form.currency('SEK')
    expect(prices(form)).toEqual([400, 450])
    await form.page.unmount()
  })

  it('a price that comes back takes away what a refused save said about it', async () => {
    const form = await openInvoice()
    const refused = () => all(form.page, (el) => el.props.children === 'validation_price_invalid').length
    await form.pick(0, EURO)
    await form.pick(1, KRONA)
    await form.save()
    expect(refused()).toBe(1)
    await form.pick(0, KRONA_2)
    expect(refused()).toBe(0)
    await form.page.unmount()
  })

  it('a VAT registration picked while no row has an amount brings its currency and the prices in it', async () => {
    const form = await openInvoice()
    await form.pick(0, KRONA)
    await form.pick(1, EURO)
    await form.remove(0)
    expect([currencyOf(form), prices(form)]).toEqual(['SEK', [null]])
    const { registrations, onRegistration } = all(form.page, (el) => el.props.onRegistration)[0]!.props
    await form.page.act(() => onRegistration(registrations[0]))
    expect([currencyOf(form), prices(form)]).toEqual(['EUR', [100]])
    await form.page.unmount()
  })
})
