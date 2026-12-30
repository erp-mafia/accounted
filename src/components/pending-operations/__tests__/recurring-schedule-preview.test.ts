/**
 * What a person reads before they approve an agent's recurring invoice: when
 * it runs, how often, until when, whether each invoice is sent with no
 * further approval, and the lines it bills. Drawn from the operation's own dry
 * run (what staging stores as preview_data) and rendered under both
 * catalogues, so a field the dry run renames cannot leave the card unseen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { createRecurringSchedule, updateRecurringSchedule } from '@/lib/invoices/recurring-schedule-actions'
import { recurringInvoiceSchedulesCreate, recurringInvoiceSchedulesUpdate } from '@/lib/operations/recurring-invoice-schedules'
import type { OperationContext } from '@/lib/operations/types'
import { ApprovalPreviewCard } from '../ApprovalHoverPreview'
import { OperationPreview } from '../OperationPreview'

const CUSTOMER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_CUSTOMER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SCHEDULE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const DESIGN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const { supabase, enqueue, reset } = createQueuedMockSupabase()
const ctx = { supabase, companyId: 'company-1', userId: 'user-1' } as unknown as OperationContext

beforeEach(() => {
  reset()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T12:00:00Z') })
})
afterEach(() => {
  vi.useRealTimers()
})

/** The preview as the approval card gets it: out of a jsonb column. */
async function stored(outcome: Promise<unknown>): Promise<Record<string, unknown>> {
  const { ok, preview } = (await outcome) as { ok: boolean; preview: Record<string, unknown> }
  expect(ok).toBe(true)
  return JSON.parse(JSON.stringify(preview))
}

async function newSchedule(fields: Record<string, unknown>, ...reads: unknown[]) {
  enqueue({ data: { id: CUSTOMER, name: 'Provkund Sjö AB', email: 'kund@example.com' } })
  for (const data of reads) enqueue({ data })
  const input = recurringInvoiceSchedulesCreate.input.parse({
    customer_id: CUSTOMER,
    name: 'Hyra lokal 4',
    day_of_month: 25,
    items: [{ description: 'Hyra', quantity: 1, unit: 'st', unit_price: 8000 }],
    ...fields,
  })
  return stored(createRecurringSchedule(ctx, input, { dryRun: true }))
}

const CURRENT = {
  id: SCHEDULE,
  name: 'Hyra lokal 4',
  status: 'active',
  customer_id: CUSTOMER,
  day_of_month: 25,
  interval_months: 1,
  send_hour: 8,
  payment_terms_days: 30,
  currency: 'SEK',
  your_reference: null,
  our_reference: null,
  notes: null,
  period_start: null,
  auto_send: false,
  default_dimensions: {},
  next_run_date: '2027-01-25',
  end_date: null,
  last_run_at: null,
  generated_count: 4,
  customer: { name: 'Provkund Sjö AB', email: 'kund@example.com' },
  items: [{ line_type: 'product', description: 'Hyra', quantity: 1, unit: 'st', unit_price: 8000, vat_rate: null, sort_order: 0 }],
}

async function changedSchedule(fields: Record<string, unknown>, ...reads: unknown[]) {
  enqueue({ data: CURRENT })
  for (const data of reads) enqueue({ data })
  const input = recurringInvoiceSchedulesUpdate.input.parse({ schedule_id: SCHEDULE, ...fields })
  return stored(updateRecurringSchedule(ctx, input, { dryRun: true }))
}

type Kind = 'create_recurring_schedule' | 'update_recurring_schedule'

/** The card as one line of text, as the review and the chat draw it. */
const read = (operation_type: Kind, preview_data: Record<string, unknown>, locale: 'sv' | 'en' = 'sv', template = false) =>
  visibleText(renderInLocale(createElement(OperationPreview, { op: { operation_type, preview_data }, detail: template, template }), locale)).join(' ')

describe('the approval card of a new recurring invoice', () => {
  it('states the rhythm, the first and the last day, that it sends by itself, and what each invoice bills', async () => {
    const preview = await newSchedule({ interval_months: 3, end_date: '2027-12-31', auto_send: true, payment_terms_days: 20 })
    for (const template of [false, true]) {
      expect(read('create_recurring_schedule', preview, 'sv', template)).toBe(
        'Kund Provkund Sjö AB Namn Hyra lokal 4 Intervall Varje kvartal Dag i månaden 25 Klockslag 08:00 ' +
          'Första faktureringsdatum 2027-01-25 Slutdatum 2027-12-31 Skickas automatiskt Ja Betalningsvillkor (dagar) 20 ' +
          'Rader på varje faktura Hyra (1 st) 8 000 kr Per faktura, exkl. moms 8 000 kr',
      )
      expect(read('create_recurring_schedule', preview, 'en', template)).toBe(
        'Customer Provkund Sjö AB Name Hyra lokal 4 Interval Every quarter Day of month 25 Time of day 08:00 ' +
          'First invoice date 2027-01-25 End date 2027-12-31 Sent automatically Yes Payment terms (days) 20 ' +
          'Lines on every invoice Hyra (1 st) 8 000 kr Per invoice, excl. VAT 8 000 kr',
      )
    }
  })

  it('says so when it has no end and leaves a draft', async () => {
    const card = read('create_recurring_schedule', await newSchedule({}))
    expect(card).toContain('Intervall Varje månad')
    expect(card).toContain('Slutdatum Tills vidare')
    expect(card).toContain('Skickas automatiskt Nej')
  })

  it.each([
    [1, 'Varje månad', 'Every month'],
    [2, 'Var 2:a månad', 'Every 2 months'],
    [3, 'Varje kvartal', 'Every quarter'],
    [5, 'Var 5:e månad', 'Every 5 months'],
    [6, 'Varje halvår', 'Every six months'],
    [12, 'Varje år', 'Every year'],
    [22, 'Var 22:a månad', 'Every 22 months'],
    [24, 'Vartannat år', 'Every two years'],
  ])('writes an interval of %i months in words', async (interval_months, sv, en) => {
    const preview = await newSchedule({ interval_months })
    expect(read('create_recurring_schedule', preview)).toContain(`Intervall ${sv} Dag`)
    expect(read('create_recurring_schedule', preview, 'en')).toContain(`Interval ${en} Day`)
  })

  it('names the design its invoices print in, and says nothing about the standard look', async () => {
    const preview = await newSchedule({ invoice_design_id: DESIGN, auto_send: true }, { id: DESIGN, name: 'Webbutiken' })
    const card = read('create_recurring_schedule', preview)
    expect(card).toContain('Skickas automatiskt Ja Design Webbutiken')
    expect(card).not.toContain(DESIGN)
    expect(read('create_recurring_schedule', await newSchedule({}))).not.toContain('Design')
  })

  it('states the amounts in the currency it bills in', async () => {
    const card = read('create_recurring_schedule', await newSchedule({ currency: 'EUR' }))
    expect(card).toContain('Per faktura, exkl. moms 8 000 €')
    expect(card).not.toContain('kr')
  })

  it("shows the same facts beside the row's Godkänn, where the click is the approval", async () => {
    const preview_data = await newSchedule({ interval_months: 12 })
    const op = { operation_type: 'create_recurring_schedule', title: 'Nytt återkommande fakturaschema: Hyra lokal 4', params: {}, preview_data }
    const card = visibleText(renderInLocale(createElement(ApprovalPreviewCard, { op } as never), 'sv')).join(' ')
    for (const fact of ['Intervall Varje år', 'Första faktureringsdatum 2027-01-25', 'Slutdatum Tills vidare', 'Skickas automatiskt Nej', 'Per faktura, exkl. moms 8 000 kr']) {
      expect(card).toContain(fact)
    }
  })
})

describe('the approval card of a change to a recurring invoice', () => {
  it('states each field it changes, before and after, the moved run included', async () => {
    const preview = await changedSchedule({ day_of_month: 1, interval_months: 3, end_date: '2027-12-31', auto_send: true, send_hour: 14 })
    const card = read('update_recurring_schedule', preview)
    for (const change of [
      'Dag i månaden 25 → 1',
      'Intervall Varje månad → Varje kvartal',
      'Klockslag 08:00 → 14:00',
      'Nästa faktureringsdatum 2027-01-25 → 2027-01-01',
      'Slutdatum Tills vidare → 2027-12-31',
      'Skickas automatiskt Nej → Ja',
    ]) {
      expect(card).toContain(change)
    }
  })

  it('says that it pauses', async () => {
    expect(read('update_recurring_schedule', await changedSchedule({ status: 'paused' }))).toContain('Status Aktiv → Pausad')
    expect(read('update_recurring_schedule', await changedSchedule({ status: 'paused' }), 'en')).toContain('Status Active → Paused')
  })

  it('names the customer it moves to', async () => {
    const preview = await changedSchedule({ customer_id: OTHER_CUSTOMER }, { id: OTHER_CUSTOMER, name: 'Annan Kund AB', email: null })
    expect(read('update_recurring_schedule', preview)).toContain('Kund Provkund Sjö AB → Annan Kund AB')
  })

  it('lists the lines it replaces and the new ones, with their amounts', async () => {
    const preview = await changedSchedule({ items: [{ description: 'Hyra', quantity: 1, unit: 'st', unit_price: 80000 }] })
    expect(read('update_recurring_schedule', preview)).toBe('Kund Provkund Sjö AB Nuvarande rader (ersätts) Hyra (1 st) 8 000 kr Nya rader Hyra (1 st) 80 000 kr')
  })
})

describe('the design on the approval card of a change', () => {
  it('names the look it leaves and the look it gets, both ways', async () => {
    const chosen = await changedSchedule({ invoice_design_id: DESIGN }, { id: DESIGN, name: 'Webbutiken' })
    expect(chosen).toMatchObject({ current: { invoice_design_name: null }, proposed: { invoice_design_name: 'Webbutiken' } })
    const card = read('update_recurring_schedule', chosen)
    expect(card).toMatch(/Design Standard .*Webbutiken/)
    expect(card).not.toContain(DESIGN)

    enqueue({ data: { ...CURRENT, invoice_design_id: DESIGN } })
    enqueue({ data: { id: DESIGN, name: 'Webbutiken' } })
    const input = recurringInvoiceSchedulesUpdate.input.parse({ schedule_id: SCHEDULE, invoice_design_id: null })
    const standard = await stored(updateRecurringSchedule(ctx, input, { dryRun: true }))
    expect(read('update_recurring_schedule', standard)).toMatch(/Design Webbutiken .*Standard/)
  })
})

describe('the design on the approval card of an invoice', () => {
  const invoiceCard = (operation_type: 'create_invoice' | 'update_invoice', preview_data: Record<string, unknown>) =>
    visibleText(renderInLocale(createElement(OperationPreview, { op: { operation_type, preview_data } }), 'sv')).join(' ')

  it('is its name on a new one and on a change, and Standard when the change clears it', () => {
    const invoice = { customer_name: 'Provkund Sjö AB', currency: 'SEK' }
    expect(invoiceCard('create_invoice', { ...invoice, items: [], invoice_design_name: 'Webbutiken' })).toContain('Design Webbutiken')
    expect(invoiceCard('create_invoice', { ...invoice, items: [] })).not.toContain('Design')
    const changed = invoiceCard('update_invoice', { ...invoice, changes: { invoice_design_id: DESIGN }, invoice_design_name: 'Webbutiken' })
    expect(changed).toContain('Design Webbutiken')
    expect(changed).not.toContain(DESIGN)
    expect(invoiceCard('update_invoice', { ...invoice, changes: { invoice_design_id: null }, invoice_design_name: null })).toContain('Design Standard')
    expect(invoiceCard('update_invoice', { ...invoice, changes: { notes: 'x' } })).not.toContain('Design')
  })
})
