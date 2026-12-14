/**
 * How the invoice lists and their record pages use the way back to a list
 * (lib/lists/last-read.ts, lib/navigation/list-view-query.ts), read from their
 * source: a render test would not catch a list that stops handing its address
 * to the record, a remembered list keyed without the company, or a record
 * page that changes its record and leaves the remembered rows standing.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')

/** The body of `const name = (...) => { ... }` or `async function name(...) { ... }`, by its braces. */
function body(src: string, opener: string): string {
  const start = src.indexOf(opener)
  expect(start, opener).toBeGreaterThan(-1)
  const open = src.indexOf('{', start + opener.length - 1)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) return src.slice(open, i + 1)
  }
  throw new Error(`unbalanced ${opener}`)
}

const LISTS = [
  { page: 'src/app/(dashboard)/invoices/page.tsx', store: 'invoiceListLastRead', records: 'INVOICE_RECORD_BASE' },
  {
    page: 'src/app/(dashboard)/supplier-invoices/page.tsx',
    store: 'supplierInvoiceListLastRead',
    records: 'SUPPLIER_INVOICE_RECORD_BASE',
  },
] as const

describe.each(LISTS)('$page', ({ page, store, records }) => {
  const src = read(page)
  const remember = body(src, 'const rememberListContext = () => {')

  it('hands its own address to the record, with a resting search written first', () => {
    expect(remember).toContain('href: listHref')
    expect(remember.indexOf('flushListAddress()')).toBeGreaterThan(-1)
    expect(remember.indexOf('flushListAddress()')).toBeLessThan(remember.indexOf('writeListContext('))
  })

  it('keeps and reads its rows only under the company id', () => {
    const keys = [...src.matchAll(/lastReadKey\(([^,)]*)/g)].map((match) => match[1].trim())
    expect(keys.length).toBeGreaterThanOrEqual(2)
    for (const first of keys) expect(first).toBe('company.id')
    expect(src).toContain(`${store}.get(lastReadKey(company.id`)
    expect(src).toContain('key: lastReadKey(company.id')
  })

  it('keeps its rows only when it unmounts on the way to one of its records, never at a click', () => {
    expect(remember).not.toContain(`${store}.set(`)
    const sets = [...src.matchAll(new RegExp(`${store}\\.set\\(`, 'g'))]
    expect(sets).toHaveLength(1)
    const cleanup = src.slice(src.lastIndexOf('() => () => {', sets[0].index), sets[0].index)
    expect(cleanup).toContain(`isRecordPath(window.location.pathname, ${records})`)
  })

  it('uses its remembered rows once: the mount clears them', () => {
    expect(src).toMatch(new RegExp(`useEffect\\(\\(\\) => \\{\\s*${store}\\.clear\\(\\)\\s*\\}, \\[\\]\\)`))
  })
})

const RECORDS = [
  {
    page: 'src/app/(dashboard)/invoices/[id]/page.tsx',
    store: 'invoiceListLastRead',
    fetch: 'async function fetchInvoice() {',
    paths: 'INVOICE_LIST_PATHS, INVOICE_RECORD_BASE',
    // Writes that leave the page, or change what the list shows without
    // reading the invoice again: delete, quote cancel, convert, order, and a
    // collection case changed here.
    clearsAt: [
      'router.push(invoice.credited_invoice_id',
      'if (isQuote) router.push(listHref)',
      'router.push(`/invoices/${data.data.id}`)',
      'const salesOrderId',
      'const setCollectionCase = ',
    ],
  },
  {
    page: 'src/app/(dashboard)/supplier-invoices/[id]/page.tsx',
    store: 'supplierInvoiceListLastRead',
    fetch: 'async function fetchInvoice(): Promise<SupplierInvoice | null> {',
    paths: 'SUPPLIER_INVOICE_LIST_PATHS, SUPPLIER_INVOICE_RECORD_BASE',
    // Delete, the bank-entered tick patched in place, a bank payment, a
    // payment file and a decision on the bank details.
    clearsAt: [
      'router.push(listHref)',
      'setInvoice((prev) =>',
      'onDone={() => {\n            setIsBankDialogOpen(false)',
      'onCreated={() => {\n            setIsFileDialogOpen(false)',
      'onDecided={() => {',
    ],
  },
] as const

describe.each(RECORDS)('$page', ({ page, store, fetch, paths, clearsAt }) => {
  const src = read(page)

  it('clears the remembered list when it reads the record on screen again', () => {
    const reread = body(src, fetch)
    expect(reread).toMatch(new RegExp(`else(?: \\{[^}]*?)?\\s+${store}\\.clear\\(\\)`, 's'))
  })

  it.each(clearsAt)('clears it at a write that does not read the record again: %s', (write) => {
    const at = src.indexOf(write)
    expect(at, write).toBeGreaterThan(-1)
    expect(src.slice(Math.max(0, at - 300), at + write.length + 300)).toContain(`${store}.clear()`)
  })

  it('clears it when the page is left for anything but its list or another of its records', () => {
    expect(src).toContain(`keepsLastRead(window.location.pathname, ${paths})`)
  })
})
