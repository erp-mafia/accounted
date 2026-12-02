/**
 * The invoice PDF's layouts (company_settings.invoice_layout): standard,
 * letter and centered arrange the identity band and rule the line table
 * differently, and nothing else.
 *
 * - The settings accept the three layouts and nothing else.
 * - The renderer picks the stored layout, and an unknown or missing one
 *   renders as standard.
 * - Every layout prints exactly the same texts (ML 17 kap 24 §: no field is
 *   left out by a layout) and the same rows and payment area.
 * - No layout changes a row's height or the table header's height, so the
 *   row fitting (text-fit.ts) and the page breaks hold for all three.
 * - The status stamp (paid, credited, cancelled) never strikes through
 *   another text in any layout, however long the document number.
 */
import { describe, expect, it } from 'vitest'
import type { ReactElement } from 'react'
import { Font, pdf, renderToBuffer } from '@react-pdf/renderer'
import layoutDocument from '@react-pdf/layout'
import { UpdateSettingsSchema } from '@/lib/api/schemas'
import { GENERAL_SETTINGS_FIELDS, toSettingsResource } from '@/lib/operations/company-settings'
import { InvoicePDF, brandingFromCompanySettings, type InvoicePdfInvoice } from '@/lib/invoices/pdf-template'
import {
  CENTRED_LOGO_SLOT_WIDTH_PT,
  CONTENT_WIDTH_PT,
  INVOICE_LAYOUT_SPECS,
  createStyles,
  resolveBranding,
  type InvoiceBranding,
} from '@/lib/invoices/pdf/styles'
import { PAGE_MARGIN_PT } from '@/lib/invoices/pdf/geometry'
import { TABLE_ROW_CHROME_PT } from '@/lib/invoices/pdf/text-fit'
import { makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { pdfTextStrings } from '@/tests/pdf-text'
import { INVOICE_LAYOUTS, type InvoiceItem, type InvoiceLayout } from '@/types'
import { styleOf, treeElements, treeTextLeaves } from './pdf-tree'

const company = makeCompanySettings({
  company_name: 'Layoutbolaget AB',
  org_number: '5566778899',
  address_line1: 'Storgatan 1',
  postal_code: '111 22',
  city: 'Stockholm',
  vat_number: 'SE556677889901',
  f_skatt: true,
  bankgiro: '5050-1055',
  invoice_show_bankgiro: true,
})

const customer = makeCustomer({
  name: 'Kundbolaget i Norrland AB',
  customer_type: 'swedish_business',
  org_number: '5599887766',
  vat_number: 'SE559988776601',
  address_line1: 'Lilla vägen 12',
  address_line2: 'c/o Ekonomiavdelningen',
  postal_code: '972 31',
  city: 'Luleå',
  customer_number: 'K-1007',
  language: 'sv',
})

const invoice = (overrides: Partial<InvoicePdfInvoice> = {}): InvoicePdfInvoice =>
  makeInvoice({
    status: 'sent',
    invoice_number: '1042',
    invoice_date: '2026-10-02',
    due_date: '2026-11-01',
    delivery_date: '2026-09-28',
    your_reference: 'Anna Andersson',
    our_reference: 'Bo Berg',
    subtotal: 3000,
    vat_amount: 750,
    total: 3750,
    remaining_amount: 3750,
    reverse_charge_text: null,
    ...overrides,
  })

function rows(count: number): InvoiceItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `item-${i}`,
    invoice_id: 'invoice-1',
    sort_order: i,
    line_type: 'product',
    description: `Konsulttimmar vecka ${i + 1}`,
    quantity: 1,
    unit: 'tim',
    unit_price: 1000,
    line_total: 1000,
    vat_rate: 25,
    vat_amount: 250,
    created_at: '2026-09-01T00:00:00Z',
  }) as InvoiceItem)
}

const HEADER = 'Tack för att du valde oss'

function render(layout: InvoiceLayout | undefined, overrides: Partial<InvoicePdfInvoice> = {}, items = rows(3)) {
  const branding: InvoiceBranding = { ...brandingFromCompanySettings({ ...company, invoice_layout: layout }), headerText: HEADER }
  return InvoicePDF({ invoice: invoice(overrides), customer, items, company, branding })
}

describe('invoice_layout in the settings', () => {
  it('accepts the three layouts and nothing else', () => {
    for (const layout of ['standard', 'letter', 'centered']) {
      expect(UpdateSettingsSchema.safeParse({ invoice_layout: layout }).success, layout).toBe(true)
    }
    expect(UpdateSettingsSchema.safeParse({ invoice_layout: 'modern' }).success).toBe(false)
    expect(UpdateSettingsSchema.safeParse({ invoice_layout: null }).success).toBe(false)
    expect(UpdateSettingsSchema.safeParse({ invoice_layout: 'Standard' }).success).toBe(false)
    expect(INVOICE_LAYOUTS).toEqual(['standard', 'letter', 'centered'])
  })

  it('is written by settings.update and read back in the settings resource', () => {
    expect(GENERAL_SETTINGS_FIELDS).toContain('invoice_layout')
    expect(toSettingsResource('c1', { invoice_layout: 'letter' }).invoice_layout).toBe('letter')
    // A database without the column yet answers null.
    expect(toSettingsResource('c1', {}).invoice_layout).toBeNull()
  })
})

describe('the renderer picks the layout', () => {
  it('takes the stored layout from the company settings', () => {
    for (const layout of INVOICE_LAYOUTS) {
      const branding = brandingFromCompanySettings({ ...company, invoice_layout: layout })
      expect(resolveBranding(branding).layout).toBe(layout)
    }
  })

  it('renders an unknown or missing layout as standard', () => {
    expect(resolveBranding(brandingFromCompanySettings(company)).layout).toBe('standard')
    expect(resolveBranding(undefined).layout).toBe('standard')
    expect(resolveBranding({ layout: 'modern' as InvoiceLayout }).layout).toBe('standard')
  })

  it('arranges the band and rules the table per layout', () => {
    expect(INVOICE_LAYOUT_SPECS).toEqual({
      standard: { band: 'logo_and_title', table: 'hairlines' },
      letter: { band: 'customer_top_right', table: 'ruled' },
      centered: { band: 'centred_logo', table: 'striped' },
    })
    const standard = createStyles({ layout: 'standard' })
    const letter = createStyles({ layout: 'letter' })
    const centered = createStyles({ layout: 'centered' })

    // Standard is the stylesheet every invoice had.
    expect(createStyles()).toEqual(standard)
    expect(standard.titleBlock).toEqual({ alignItems: 'flex-end', maxWidth: 270 })
    expect(standard.tableRow.borderBottomColor).toBe('#e2e2df')
    expect(standard.tableHeader).not.toHaveProperty('borderTopWidth')

    expect(letter.titleBlock).toMatchObject({ alignItems: 'flex-start' })
    expect(letter.tableHeader).toMatchObject({ borderTopWidth: 0.75, borderBottomWidth: 0.75 })
    expect(letter.tableRow.borderBottomColor).toBe('#d6d6d2')

    expect(centered.titleBlock).toMatchObject({ flexDirection: 'row', justifyContent: 'center' })
    expect(centered.logo.objectPosition).toBe('center top')
    expect(centered.tableRowStripe.backgroundColor).toBe(centered.tableRowStripe.borderBottomColor)
  })

  it('keeps every row and the table header as tall in every layout', () => {
    const headerChrome = (s: Record<string, unknown>) =>
      ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth', 'marginTop', 'marginBottom']
        .reduce((sum, key) => sum + (Number(s[key]) || 0), 0)
    for (const layout of INVOICE_LAYOUTS) {
      const s = createStyles({ layout })
      expect(2 * Number(s.tableRow.paddingVertical) + Number(s.tableRow.borderBottomWidth), layout).toBe(TABLE_ROW_CHROME_PT)
      expect(headerChrome(s.tableHeader as Record<string, unknown>), layout).toBe(6.75)
      expect(s.tableRowStripe).not.toHaveProperty('paddingVertical')
      expect(s.tableRowStripe).not.toHaveProperty('borderBottomWidth')
    }
  })
})

describe('every layout prints the same invoice', () => {
  it('prints exactly the same texts as standard, for an invoice, a credit note and a quote', () => {
    const cases: Array<Partial<InvoicePdfInvoice>> = [
      {},
      { credited_invoice_id: 'original-1', invoice_number: '1043', subtotal: -3000, vat_amount: -750, total: -3750 },
      { document_type: 'quote', invoice_number: 'OF-12', valid_until: '2026-11-15' } as Partial<InvoicePdfInvoice>,
    ]
    for (const overrides of cases) {
      const standard = [...treeTextLeaves(render('standard', overrides))].sort()
      for (const layout of ['letter', 'centered'] as const) {
        expect([...treeTextLeaves(render(layout, overrides))].sort(), layout).toEqual(standard)
      }
    }
  })

  it('names both parties, the number and the dates in every layout', () => {
    for (const layout of INVOICE_LAYOUTS) {
      const leaves = treeTextLeaves(render(layout))
      const text = leaves.join('\n')
      for (const expected of ['Layoutbolaget AB', 'Kundbolaget i Norrland AB', 'Lilla vägen 12', 'Luleå', '1042', '2026-10-02', '2026-11-01', '2026-09-28', 'SE559988776601']) {
        expect(text, `${layout}: ${expected}`).toContain(expected)
      }
    }
  })

  it('tints every other row of the striped table, and no row elsewhere', () => {
    const tinted = (layout: InvoiceLayout) =>
      treeElements(render(layout, {}, rows(4)))
        .filter((el) => Array.isArray(el.props.style) && styleOf(el).backgroundColor === '#f5f5f2' && styleOf(el).flexDirection === 'row')
        .length
    expect(tinted('centered')).toBe(2)
    expect(tinted('standard')).toBe(0)
    expect(tinted('letter')).toBe(0)
  })

  it('renders a PDF in every layout, with the payment details', { timeout: 60_000 }, async () => {
    for (const layout of INVOICE_LAYOUTS) {
      const buffer = await renderToBuffer(render(layout))
      const text = pdfTextStrings(buffer).join('\n')
      expect(text, layout).toContain('5050-1055')
      expect(text, layout).toContain('Kundbolaget i Norrland AB')
    }
  })
})

interface LaidOutNode {
  type: string
  value?: string
  box?: { top: number; left: number; height: number; width: number }
  children?: LaidOutNode[]
}

async function firstPage(element: ReactElement): Promise<LaidOutNode> {
  const instance = pdf(element as Parameters<typeof pdf>[0]) as unknown as { container: { document: unknown } }
  const layout = layoutDocument as unknown as (document: unknown, fontStore: unknown) => Promise<LaidOutNode>
  const root = await layout(instance.container.document, Font)
  return (root.children ?? [])[0]!
}

function textOf(node: LaidOutNode): string {
  let out = node.type === 'TEXT_INSTANCE' ? (node.value ?? '') : ''
  for (const child of node.children ?? []) out += textOf(child)
  return out
}

interface PlacedBox {
  type: string
  text: string
  top: number
  bottom: number
  left: number
  right: number
}

/** Every TEXT and VIEW node of the page with its page-relative box, in document order. */
function placedBoxes(page: LaidOutNode): PlacedBox[] {
  const out: PlacedBox[] = []
  const visit = (node: LaidOutNode, offsetTop: number, offsetLeft: number) => {
    const top = offsetTop + (node.box?.top ?? 0)
    const left = offsetLeft + (node.box?.left ?? 0)
    if ((node.type === 'TEXT' || node.type === 'VIEW') && node.box) {
      out.push({ type: node.type, text: textOf(node), top, bottom: top + node.box.height, left, right: left + node.box.width })
    }
    for (const child of node.children ?? []) visit(child, top, left)
  }
  for (const child of page.children ?? []) visit(child, 0, 0)
  return out
}

const overlaps = (a: PlacedBox, b: PlacedBox) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

describe('the status stamp', () => {
  const paid = { status: 'paid' as const, paid_at: '2026-10-20T10:00:00Z', paid_amount: 3750, remaining_amount: 0 }
  const stamps: Array<{ name: string; stamp: string; overrides: Partial<InvoicePdfInvoice> }> = [
    { name: 'paid', stamp: 'BETALD 2026-10-20', overrides: paid },
    { name: 'credited', stamp: 'KREDITERAD', overrides: { status: 'credited' } },
    { name: 'cancelled', stamp: 'MAKULERAD', overrides: { status: 'cancelled' } },
    {
      name: 'cancelled proforma',
      stamp: 'MAKULERAD',
      overrides: { status: 'cancelled', document_type: 'proforma' } as Partial<InvoicePdfInvoice>,
    },
  ]
  const numbers = ['1042', 'F2026-000001042', 'PROFORMA-10042']

  it('strikes through no other text, whatever the stamp and the number, in any layout', { timeout: 120_000 }, async () => {
    for (const layout of INVOICE_LAYOUTS) {
      for (const { name, stamp: stampText, overrides } of stamps) {
        for (const invoice_number of numbers) {
          const where = `${layout}, ${name}, ${invoice_number}`
          const placed = placedBoxes(await firstPage(render(layout, { ...overrides, invoice_number })))
          // The stamp's own box: the innermost VIEW holding only its word,
          // its border and padding included.
          const stamp = placed.filter((box) => box.type === 'VIEW' && box.text === stampText).at(-1)
          expect(stamp, where).toBeDefined()
          expect(placed.some((box) => box.type === 'TEXT' && box.text.includes(invoice_number)), where).toBe(true)
          const struck = placed.filter(
            (box) => box.type === 'TEXT' && box.text !== stampText && box.text.trim() !== '' && overlaps(stamp!, box),
          )
          expect(struck.map((box) => box.text), where).toEqual([])
          if (layout === 'centered') {
            // In the logo row, right of the logo slot, with room for its tilt.
            const slotRight = PAGE_MARGIN_PT + (CONTENT_WIDTH_PT + CENTRED_LOGO_SLOT_WIDTH_PT) / 2
            expect(stamp!.left, where).toBeGreaterThanOrEqual(slotRight + 2)
            expect(stamp!.bottom, where).toBeLessThanOrEqual(placed.find((box) => box.text === 'FAKTURA' || box.text === 'PROFORMAFAKTURA')!.top)
          }
        }
      }
    }
  })
})
