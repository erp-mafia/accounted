/**
 * The size of the logo on the invoice PDF (company_settings.invoice_logo_size):
 * small, standard or large.
 *
 * - Standard is the slot every invoice has had, and an unknown or missing
 *   size prints as standard.
 * - A larger choice prints a larger logo, wide or square, in every layout.
 * - The size changes only the logo: the same texts print, and a company
 *   without a logo gets the same page whatever the size.
 * - Nothing runs into the logo: not the title (however long), not the
 *   customer block of the letter layout, not the status stamp.
 */
import { describe, expect, it } from 'vitest'
import type { ReactElement } from 'react'
import { Font, pdf } from '@react-pdf/renderer'
import layoutDocument from '@react-pdf/layout'
import { InvoicePDF, brandingFromCompanySettings, type PrintedPdfInvoice } from '@/lib/invoices/pdf-template'
import { CONTENT_WIDTH_PT, createStyles, resolveBranding } from '@/lib/invoices/pdf/styles'
import { LOGO_SLOTS, PAGE_MARGIN_PT } from '@/lib/invoices/pdf/geometry'
import { makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { INVOICE_LAYOUTS, INVOICE_LOGO_SIZES, type InvoiceItem, type InvoiceLayout, type InvoiceLogoSize } from '@/types'
import { treeTextLeaves } from './pdf-tree'

const items = [
  {
    id: 'item-1',
    invoice_id: 'invoice-1',
    sort_order: 0,
    line_type: 'product',
    description: 'Konsulttimmar',
    quantity: 1,
    unit: 'tim',
    unit_price: 1000,
    line_total: 1000,
    vat_rate: 25,
    vat_amount: 250,
    created_at: '2026-09-01T00:00:00Z',
  },
] as InvoiceItem[]

const customer = makeCustomer({
  name: 'Kundbolaget i Norrland med ett långt namn AB',
  customer_type: 'swedish_business',
  address_line1: 'Lilla vägen 12',
  postal_code: '972 31',
  city: 'Luleå',
  language: 'sv',
})

async function logoDataUrl(width: number, height: number): Promise<string> {
  const { default: sharp } = await import('sharp')
  const png = await sharp({ create: { width, height, channels: 3, background: '#1450a0' } }).png().toBuffer()
  return `data:image/png;base64,${png.toString('base64')}`
}

interface Options {
  size?: InvoiceLogoSize
  layout?: InvoiceLayout
  logo?: string | null
  overrides?: Partial<PrintedPdfInvoice>
}

function render({ size, layout, logo = null, overrides = {} }: Options) {
  const company = makeCompanySettings({
    company_name: 'Logotypbolaget AB',
    logo_url: logo,
    invoice_show_logo: true,
    invoice_layout: layout,
    invoice_logo_size: size,
  })
  const invoice: PrintedPdfInvoice = {
    ...makeInvoice({ status: 'sent', invoice_number: '1042', invoice_date: '2026-10-02', due_date: '2026-11-01' }),
    ...overrides,
  }
  return InvoicePDF({ invoice, customer, items, company, branding: brandingFromCompanySettings(company) })
}

interface LaidOutNode {
  type: string
  value?: string
  box?: { top: number; left: number; height: number; width: number }
  children?: LaidOutNode[]
}

interface Box {
  type: string
  text: string
  top: number
  bottom: number
  left: number
  right: number
}

function textOf(node: LaidOutNode): string {
  return (node.type === 'TEXT_INSTANCE' ? (node.value ?? '') : '') + (node.children ?? []).map(textOf).join('')
}

/** Every box on the first page, page-relative, in document order. */
async function boxes(element: ReactElement): Promise<Box[]> {
  const instance = pdf(element as Parameters<typeof pdf>[0]) as unknown as { container: { document: unknown } }
  const layout = layoutDocument as unknown as (document: unknown, fontStore: unknown) => Promise<LaidOutNode>
  const root = await layout(instance.container.document, Font)
  const out: Box[] = []
  const visit = (node: LaidOutNode, offsetTop: number, offsetLeft: number) => {
    const top = offsetTop + (node.box?.top ?? 0)
    const left = offsetLeft + (node.box?.left ?? 0)
    if (node.box) {
      out.push({ type: node.type, text: textOf(node), top, bottom: top + node.box.height, left, right: left + node.box.width })
    }
    for (const child of node.children ?? []) visit(child, top, left)
  }
  for (const child of (root.children ?? [])[0]!.children ?? []) visit(child, 0, 0)
  return out
}

const width = (box: Box) => box.right - box.left
const height = (box: Box) => box.bottom - box.top
const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
const image = (placed: Box[]) => placed.find((box) => box.type === 'IMAGE')!

/** What the logo measures on paper: scaled to fit inside its box, never cropped. */
const printed = (box: Box, aspect: number) => Math.min(width(box), height(box) * aspect)

describe('which size prints', () => {
  it('takes the stored size, and prints an unknown or missing one as standard', () => {
    const company = makeCompanySettings()
    for (const size of INVOICE_LOGO_SIZES) {
      expect(resolveBranding(brandingFromCompanySettings({ ...company, invoice_logo_size: size })).logoSize).toBe(size)
    }
    expect(resolveBranding(brandingFromCompanySettings(company)).logoSize).toBe('standard')
    expect(resolveBranding(undefined).logoSize).toBe('standard')
    expect(resolveBranding({ logoSize: 'huge' as InvoiceLogoSize }).logoSize).toBe('standard')
  })

  it('keeps the standard slot as it has always been', () => {
    expect(LOGO_SLOTS.standard).toEqual({ height: 60, width: 220, centredWidth: 195 })
    expect(createStyles()).toEqual(createStyles({ logoSize: 'standard' }))
    expect(createStyles().logoSlot).toEqual({ height: 60, width: 220 })
    expect(createStyles({ layout: 'letter' }).bandCustomer.width).toBeCloseTo(CONTENT_WIDTH_PT - 260, 5)
  })
})

describe('the logo on the page', () => {
  it('prints larger with a larger choice, wide or square, in every layout', { timeout: 60_000 }, async () => {
    for (const [w, h] of [[1200, 200], [600, 600]] as const) {
      const logo = await logoDataUrl(w, h)
      for (const layout of INVOICE_LAYOUTS) {
        const sizes: number[] = []
        for (const size of INVOICE_LOGO_SIZES) sizes.push(printed(image(await boxes(render({ size, layout, logo }))), w / h))
        const [small, standard, large] = sizes as [number, number, number]
        const where = `${layout} ${w}x${h}: ${sizes.join(', ')}`
        expect(small / standard, where).toBeLessThan(0.8)
        expect(large / standard, where).toBeGreaterThan(1.25)
      }
    }
  })

  it('never runs into the title, the customer or the stamp', { timeout: 120_000 }, async () => {
    const logo = await logoDataUrl(1200, 200)
    const paid = { status: 'paid' as const, paid_at: '2026-10-20T10:00:00Z', paid_amount: 1250, remaining_amount: 0 }
    const documents: Array<Partial<PrintedPdfInvoice>> = [
      {},
      paid,
      { ...paid, invoice_number: 'F2026-000001042' },
      { status: 'cancelled' },
      { credited_invoice_id: 'original-1' },
      { document_type: 'quote' },
      { document_type: 'proforma', invoice_number: 'PROFORMA-10042' },
      { document_type: 'proforma', status: 'cancelled' },
      { document_type: 'order_confirmation' },
      { document_type: 'delivery_note' },
    ]
    for (const layout of INVOICE_LAYOUTS) {
      for (const size of INVOICE_LOGO_SIZES) {
        for (const overrides of documents) {
          const where = `${layout}, ${size}, ${JSON.stringify(overrides)}`
          const placed = await boxes(render({ size, layout, logo, overrides }))
          const drawn = image(placed)
          const texts = placed.filter((box) => box.type === 'TEXT' && box.text.trim() !== '')
          expect(texts.filter((box) => overlaps(drawn, box)).map((box) => box.text), where).toEqual([])
          expect(drawn.left, where).toBeGreaterThanOrEqual(PAGE_MARGIN_PT - 0.1)

          // The stamp's own frame, its border and padding included, meets
          // neither the logo nor another text.
          const stampText = texts.find((box) => /^(BETALD|MAKULERAD)/.test(box.text))?.text
          expect(Boolean(stampText), where).toBe(overrides.status === 'paid' || overrides.status === 'cancelled')
          if (!stampText) continue
          const stamp = placed.filter((box) => box.type === 'VIEW' && box.text === stampText).at(-1)!
          expect(overlaps(stamp, drawn), where).toBe(false)
          expect(texts.filter((box) => box.text !== stampText && overlaps(stamp, box)).map((box) => box.text), where).toEqual([])
        }
      }
    }
  })

  it('keeps the title on one line beside a large logo, the longest ones too', { timeout: 60_000 }, async () => {
    const logo = await logoDataUrl(1200, 200)
    for (const [document_type, title] of [
      ['invoice', 'FAKTURA'],
      ['proforma', 'PROFORMAFAKTURA'],
      ['order_confirmation', 'ORDERBEKRÄFTELSE'],
    ] as const) {
      const placed = await boxes(render({ size: 'large', logo, overrides: { document_type } }))
      const box = placed.find((b) => b.type === 'TEXT' && b.text === title)!
      expect(height(box), title).toBeLessThan(30)
      expect(box.right, title).toBeLessThanOrEqual(PAGE_MARGIN_PT + CONTENT_WIDTH_PT + 0.1)
    }
  })
})

describe('what the size leaves alone', () => {
  it('prints the same texts in every size', async () => {
    const logo = await logoDataUrl(600, 160)
    for (const layout of INVOICE_LAYOUTS) {
      const standard = treeTextLeaves(render({ size: 'standard', layout, logo }))
      for (const size of ['small', 'large'] as const) {
        expect(treeTextLeaves(render({ size, layout, logo })), `${layout} ${size}`).toEqual(standard)
      }
    }
  })

  it('does not move the company name that prints in place of a logo', async () => {
    for (const layout of ['standard', 'centered'] as const) {
      const nameAt = async (size: InvoiceLogoSize) => (await boxes(render({ size, layout }))).find((box) => box.text === 'Logotypbolaget AB')
      const standard = await nameAt('standard')
      expect(standard).toBeDefined()
      expect(await nameAt('small'), layout).toEqual(standard)
      expect(await nameAt('large'), layout).toEqual(standard)
    }
  })
})
