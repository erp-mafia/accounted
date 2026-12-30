/**
 * The attest page of the app (/att-attestera), rendered under both
 * catalogues: a missing key or a broken ICU argument fails here, and English
 * shows no Swedish (the check:guards rule applied to the HTML).
 */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { looksSwedish } from '@/scripts/checks/swedish-ui-literal.mjs'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import type { AttestBatchInvoiceView } from '@/lib/supplier-invoices/attest-batch-route'
import type { AttestQueuePageData } from '@/lib/supplier-invoices/attest-queue'
import { AttestQueue } from '../AttestQueue'

vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: () => {} }) }))

const invoice = (id: string, overrides: Partial<AttestBatchInvoiceView> = {}): AttestBatchInvoiceView => ({
  id,
  supplier_name: 'Acme',
  supplier_invoice_number: 'F-1',
  arrival_number: 7,
  invoice_date: '2026-12-01',
  due_date: '2026-12-31',
  total: 1000,
  currency: 'SEK',
  has_document: true,
  overdue: false,
  registered_by: 'Cilla',
  state: 'open',
  may_approve: true,
  may_reject: true,
  reason: null,
  stage: null,
  acts_for_name: null,
  rejection: null,
  ...overrides,
})

const page = (overrides: Partial<AttestQueuePageData> = {}): AttestQueuePageData => ({ attests: true, waiting: 0, invoices: [], ...overrides })
const html = (data: AttestQueuePageData, locale: 'sv' | 'en') => renderInLocale(createElement(AttestQueue, { initial: data }), locale)
const text = (data: AttestQueuePageData, locale: 'sv' | 'en') => visibleText(html(data, locale)).join(' | ')

const at = '2026-12-02T12:00:00.000Z'
const listed = page({
  waiting: 140,
  invoices: [
    invoice('inv-1'),
    invoice('inv-2', { rejection: { by: 'Alex', own: false, at, comment: 'Wrong amount' } }),
    invoice('inv-3', { rejection: { by: 'Kim', own: true, at, comment: null } }),
    invoice('inv-4', { rejection: { by: null, own: false, at, comment: null } }),
  ],
})

describe('the attest page of the app', () => {
  it('lists the invoices, each with its document, and says who rejected one that waits again', () => {
    const sv = text(listed, 'sv')
    expect(sv).toContain('Att attestera')
    expect(sv).toMatch(/Nekad av Alex .*Kommentar: Wrong amount/)
    expect(sv).toContain('Du nekade den ')
    expect(sv).toContain('Visar de 4 som förfaller först av 140.')
    expect(html(listed, 'sv')).toContain('/api/supplier-invoices/attest-queue/document/inv-1')
    const en = text(listed, 'en')
    expect(en).toMatch(/Rejected by Alex on .*Comment: Wrong amount/)
    expect(en).toContain('You rejected it on ')
    expect(en).toContain('Showing the 4 that fall due first, of 140.')
  })

  it('ticks what nobody has rejected, and leaves a rejected one for the person to tick', () => {
    const boxes = [...html(listed, 'sv').matchAll(/<button[^>]*role="checkbox"[^>]*>/g)].map(([tag]) => tag.includes('aria-checked="true"'))
    expect(boxes).toEqual([true, false, false, false])
  })

  it('tells an empty list apart from a person nobody has chosen', () => {
    expect(text(page(), 'sv')).toContain('Inget väntar på din attest')
    expect(text(page({ attests: false }), 'sv')).toContain('Du är inte vald att attestera än')
    expect(text(page(), 'en')).toContain('Nothing is waiting for your approval')
    expect(text(page({ attests: false }), 'en')).toContain('You are not chosen to approve yet')
  })

  it('shows no Swedish in English', () => {
    for (const data of [listed, page(), page({ attests: false })]) {
      for (const line of visibleText(html(data, 'en'))) expect(looksSwedish(line), line).toBe(false)
    }
  })
})
