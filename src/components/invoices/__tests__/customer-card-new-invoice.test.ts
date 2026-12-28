/**
 * A customer's card starts an invoice for that customer, as a supplier's card
 * does for a supplier: a quiet link in the invoices section's kicker line to
 * /invoices/new?customer=<id> (lib/invoices/editor/new-editor-params.ts reads
 * only an id shape). The editor chooses the customer only from the company's
 * own customer list, through customer_id as a pick by hand, so the card's
 * defaults apply. Components are not rendered in this suite (vitest runs in
 * `node`), so the wiring is pinned on the source and the copy on the
 * message files.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const SRC = path.resolve(__dirname, '../../..')
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8')

const card = read('app/(dashboard)/customers/[id]/page.tsx')
const page = read('app/(dashboard)/invoices/new/page.tsx')
const shell = read('components/invoices/editor/NewInvoiceEditor.tsx')
const editor = read('components/invoices/InvoiceEditor.tsx')

describe('a customer card starts an invoice for its customer', () => {
  it('offers the link beside the count, to a member who can write, for a card in use', () => {
    const section = card.slice(card.indexOf("kicker={t('section_invoices')}"))
    const aside = section.slice(0, section.indexOf('>\n        {customer.invoices'))
    expect(aside).toContain("{t('invoice_count', { count: customer.invoices.length })}")
    expect(aside).toContain('{canWrite && !customer.archived_at && (')
    expect(aside).toContain('<Link href={newEditorHref({ customerId: customer.id })} className={QUIET_LINK_CLASS}>')
  })

  it('carries the parsed id from the address to the editor, on a plain new document only', () => {
    expect(page).toContain('customerId={customerId}')
    expect(page).toMatch(/key=\{`[^`]*:\$\{customerId \?\? ''\}`\}/)
    const plain = shell.slice(shell.lastIndexOf('<InvoiceEditor'))
    expect(plain).toContain('initialCustomerId={customerId ?? undefined}')
    // The copy and the självfaktura from the Inkorg mount the editor without it.
    for (const match of shell.matchAll(/<InvoiceEditor key=[^\n]*/g)) {
      expect(match[0]).not.toContain('initialCustomerId')
    }
  })

  it('chooses the customer only from the company list, a customer in the field winning', () => {
    const start = editor.indexOf('const initialCustomerRef = useRef(')
    expect(start).toBeGreaterThan(-1)
    const effect = editor.slice(start, editor.indexOf('}, [customers, getValues, setValue])', start))
    expect(effect).toContain('!isEditMode && !isCopyMode && !props.initialSelfBilled')
    expect(effect).toContain("if (getValues('customer_id')) {")
    expect(effect).toContain('if (!customers.some((c) => c.id === wanted)) return')
    // Into customer_id, where the customer effect applies the card's defaults.
    expect(effect).toContain("setValue('customer_id', wanted)")
    expect(editor.indexOf('const initialCustomerRef = useRef(')).toBeLessThan(
      editor.indexOf('}, [watchCustomerId, customers, customersLoading, initialCustomer, adaptValue, getValues, mode, storedOutsideScope])'),
    )
  })
})

describe('a självfaktura from the Inkorg opens for the customer who issued it', () => {
  it('chooses the card the read buyer is, by the same door, and only once', () => {
    const start = editor.indexOf('const readBuyerRef = useRef(fromInbox?.values.buyer ?? null)')
    expect(start).toBeGreaterThan(-1)
    const effect = editor.slice(start, editor.indexOf('}, [customers, getValues, setValue])', start))
    expect(effect).toContain('customerForReadBuyer(customers, buyer)?.id')
    expect(effect.match(/readBuyerRef\.current = null/g)).toHaveLength(2)
    // Who to check it against: the chosen customer, or a customer still to choose.
    expect(editor).toContain("ts(watchCustomerId ? 'from_inbox_note' : 'from_inbox_note_pick_customer')")
  })
})

describe('Ny faktura copy on the customer card', () => {
  it.each([
    ['sv', sv.customer_detail.new_invoice],
    ['en', en.customer_detail.new_invoice],
  ] as const)('%s has the string, as the supplier card says it', (_locale, text) => {
    expect(typeof text).toBe('string')
    expect(text).not.toMatch(/[–—]/)
  })

  it('reads the same as the supplier card', () => {
    expect(sv.customer_detail.new_invoice).toBe(sv.supplier_detail.new_invoice)
    expect(en.customer_detail.new_invoice).toBe(en.supplier_detail.new_invoice)
  })
})
