/**
 * Before a send of several invoices, and before one reminder, the person reads
 * which of them go to a domain that takes no mail. Only what is part of the
 * send as it stands is named, the lookup never holds the button, and no answer
 * says nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { control, drawn, json, textOf, type Drawn, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key)
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ company: { id: 'company-1' }, role: 'owner', isSandbox: false }) }))
vi.mock('@/lib/invoices/reminders-enabled', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/reminders-enabled')>()),
  REMINDERS_SENDING_ENABLED: true,
}))
vi.mock('@/lib/supabase/client', async () => {
  const { createRowsMockSupabase } = await import('@/tests/helpers')
  return { createClient: () => createRowsMockSupabase({ migration_source_records: [] }).supabase }
})

import { NoMailDomainsNotice } from '@/components/invoices/NoMailDomainsNotice'
import { NoMailInvoicesNotice } from '@/components/invoices/NoMailInvoicesNotice'
import { ReminderBatchDialog } from '@/components/reminders/ReminderBatchDialog'
import { SendReminderDialog } from '@/components/reminders/SendReminderDialog'
import { TurnOnRemindersSheet } from '@/components/reminders/TurnOnRemindersSheet'
import { BulkSendInvoicesDialog } from '../BulkSendInvoicesDialog'

/** The server's answers by the start of the address; the domain check answers from DNS below. */
let answers: Record<string, unknown>
let asked: string[][]
let dns: (domain: string) => string
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  answers = {}
  asked = []
  dns = (domain) => (domain.startsWith('dead') ? 'no_mail' : 'ok')
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.startsWith('/api/invoices/email-domain')) {
      const domains = new URL(url, 'http://localhost').searchParams.getAll('domain')
      asked.push(domains)
      return json(200, { data: { domains: domains.map((domain) => ({ domain, status: dns(domain) })) } })
    }
    const start = Object.keys(answers).find((path) => url.startsWith(path))
    return start ? json(200, { data: answers[start] }) : json(404, {})
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const settle = (page: Page, ms = 0) => page.act(() => vi.advanceTimersByTimeAsync(ms).then(() => {}))
const named = (page: Page, name: string) => drawn(page.current).find((el) => (el.type as { name?: string }).name === name)?.props

/** What the line under the dialog's list says once DNS has answered; null when there is no line. */
async function said<Props>(page: Page, Notice: (props: Props) => unknown) {
  const props = named(page, (Notice as { name: string }).name) as Props | undefined
  if (!props) return null
  const line = await renderHook(() => Notice(props), undefined)
  await settle(line, 1000)
  const text = textOf(line.current)
  await line.unmount()
  return text
}
const names = (invoices: string, domains = 1) => `recipient_domain_invoices_no_mail ${JSON.stringify({ invoices, domains })}`

/** A component that only opens another one: the other is drawn. */
async function inside(element: unknown) {
  const { type, props } = element as Drawn
  return renderHook(() => (type as (props: object) => unknown)(props), undefined)
}

describe('the bulk send', () => {
  const invoice = (id: string, invoiceNumber: string | null, customerName: string) => ({
    id, invoiceNumber, customerName, invoiceDate: '2026-12-01', shownAmount: 100, currency: 'SEK',
  })
  const invoices = [invoice('a', '1042', 'Kund AB'), invoice('b', null, 'Utkast AB'), invoice('c', '1044', 'Peppol AB'), invoice('d', '1045', 'Redan AB')]
  async function open(domain: string, plan: object = {}) {
    answers['/api/invoices/send-plan'] = {
      steps: [
        { id: 'a', action: 'deliver', way: 'email', firstEmail: true },
        { id: 'b', action: 'issue', way: 'email' },
        { id: 'c', action: 'issue', way: 'peppol' },
        { id: 'd', action: 'skip', reason: 'already_sent', way: 'email', lastSentOn: '2026-12-02', resendable: true },
      ],
      mail_domains: { a: ['fine.se'], b: [domain], c: [domain], d: [domain] },
      ...plan,
    }
    const page = await renderHook(
      () => BulkSendInvoicesDialog({ open: true, onOpenChange: () => {}, invoices, booksAtIssue: true, onCompanyChanged: () => {}, onDone: () => {} }),
      undefined,
    )
    await settle(page)
    return page
  }

  it('names the invoice emailed to a domain that takes no mail, not one that goes another way or is left out', async () => {
    const page = await open('dead-bulk.se')
    // The lookup runs beside the button, never before it.
    expect(control(page, 'bulk_send_confirm_label').props.disabled).toBe(false)
    expect(asked).toEqual([])
    expect(await said(page, NoMailInvoicesNotice)).toBe(names('Utkast AB (dead-bulk.se)'))

    await page.act(() => control(page, 'bulk-send-resend', 0, 'onCheckedChange').props.onCheckedChange(true))
    expect(await said(page, NoMailInvoicesNotice)).toBe(names('Utkast AB (dead-bulk.se) och 1045 Redan AB (dead-bulk.se)'))
    await page.unmount()
  })

  it('says nothing when DNS did not answer clearly, or when the plan names no domain', async () => {
    dns = () => 'unknown'
    const unclear = await open('dead-unclear.se')
    expect(await said(unclear, NoMailInvoicesNotice)).toBe('')
    await unclear.unmount()
    const older = await open('dead-older.se', { mail_domains: undefined })
    expect(await said(older, NoMailInvoicesNotice)).toBe('')
    await older.unmount()
  })
})

describe('NoMailInvoicesNotice', () => {
  it('says a domain every invoice goes to once, and asks a large batch in slices', async () => {
    const emails = Array.from({ length: 60 }, (_, i) => ({ id: String(i), name: `${i} Kund`, domains: [`kund${i}.se`, 'dead-copy.se'], goes: true }))
    const line = await renderHook(() => NoMailInvoicesNotice({ emails }), undefined)
    await settle(line, 1000)
    expect(textOf(line.current)).toBe('recipient_domain_all_no_mail {"domains":"dead-copy.se","count":1}')
    expect(asked.map((domains) => domains.length)).toEqual([50, 11])
    await line.unmount()
  })

  it('asks nothing about an invoice that is left out', async () => {
    const emails = [
      { id: '1', name: '1 Kund', domains: ['going.se'], goes: true },
      { id: '2', name: '2 Kund', domains: ['dead-left-out.se'], goes: false },
    ]
    const line = await renderHook(() => NoMailInvoicesNotice({ emails }), undefined)
    await settle(line, 1000)
    expect(asked).toEqual([['going.se']])
    expect(textOf(line.current)).toBe('')
    await line.unmount()
  })
})

describe('reminders', () => {
  const item = (id: string, domain: string) => ({
    kind: 'reminder', invoice_id: id, invoice_number: `F-${id}`, customer_name: 'Kund AB', due_date: '2026-12-01', remaining_amount: 100,
    currency: 'SEK', level: 1, recipient: `a@${domain}`, bank: 'fresh', mail_domains: [domain],
  })

  it('the daily batch names the ticked invoices', async () => {
    answers['/api/pending-operations/op-1/items'] = {
      id: 'op-1', status: 'pending', created_at: '2026-12-29', batch_date: '2026-12-29', excluded: [], removed_invoice_ids: [],
      items: [item('1', 'dead-batch.se'), item('2', 'fine.se')],
    }
    const page = await renderHook(() => ReminderBatchDialog({ operationId: 'op-1', open: true, onOpenChange: () => {} }), undefined)
    await settle(page)
    expect(await said(page, NoMailInvoicesNotice)).toBe(names('F-1 Kund AB (dead-batch.se)'))

    await page.act(() => control(page, 'batch_item_aria {"number":"F-1"}', 0, 'onCheckedChange').props.onCheckedChange())
    expect(await said(page, NoMailInvoicesNotice)).toBe('')
    await page.unmount()
  })

  it('one reminder names the domain and links to the customer, unless nothing would be sent', async () => {
    const preview = { invoiceId: 'i', invoiceNumber: 'F-1', level: 1, subject: '', html: '', to: 'a@dead-one.se', mailDomains: ['dead-one.se'], customerId: 'customer-1' }
    const props = { open: true, onOpenChange: () => {}, invoiceId: 'i', companyId: 'company-1', canWrite: true, onSent: () => {} }
    for (const [decision, text] of [
      [{ kind: 'remind', level: 1 }, 'recipient_domain_no_mail {"domain":"dead-one.se"}'],
      [{ kind: 'skip', reason: 'complete' }, null],
    ] as const) {
      answers['/api/reminders/preview'] = { ...preview, decision }
      const page = await inside(SendReminderDialog(props))
      await settle(page)
      expect(await said(page, NoMailDomainsNotice)).toBe(text)
      if (text) expect(named(page, 'NoMailDomainsNotice')).toMatchObject({ customerId: 'customer-1' })
      await page.unmount()
    }
  })

  it('the reminders picked when they are turned on: only the picked are named', async () => {
    const pick = (id: string) => ({ ...item(id, 'dead-pick.se'), overdue_days: 9 })
    answers['/api/reminders/overview'] = {
      available: true, enabled: false, enabledAt: null, collectionsConnected: false, offerableCount: 2, schedule: { days: [10, 20, 30] },
      overdueCount: 2, pickable: [pick('1'), pick('2')], pickableTruncated: false, automatic: { scope: 'off', since: null, eligible: false, cleanStreak: 0 },
    }
    const page = await inside(TurnOnRemindersSheet({ open: true, onOpenChange: () => {} }))
    await settle(page)
    expect(await said(page, NoMailInvoicesNotice)).toBe('')
    await page.act(() => named(page, 'PickList')!.onToggle('2'))
    expect(await said(page, NoMailInvoicesNotice)).toBe(names('F-2 Kund AB (dead-pick.se)'))
    await page.unmount()
  })
})
