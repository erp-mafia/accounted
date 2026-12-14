/**
 * How the invoice lists and their record pages use the way back to a list
 * (lib/lists/last-read.ts, lib/navigation/list-view-query.ts), read from their
 * source: a render test would not catch a list that stops handing its address
 * to the record, a remembered list keyed without the company, or a record
 * page whose clicks, re-reads or leaving no longer drop the remembered rows.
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
  },
  {
    page: 'src/app/(dashboard)/supplier-invoices/[id]/page.tsx',
    store: 'supplierInvoiceListLastRead',
    fetch: 'async function fetchInvoice(): Promise<SupplierInvoice | null> {',
    paths: 'SUPPLIER_INVOICE_LIST_PATHS, SUPPLIER_INVOICE_RECORD_BASE',
  },
] as const

describe.each(RECORDS)('$page', ({ page, store, fetch, paths }) => {
  const src = read(page)

  it('clears the remembered list on every click but a way back to the list, on every root it renders', () => {
    const handler = body(src, 'const dropListMemoryOnClick = (event: { target: EventTarget }) => {')
    expect(handler).toContain(`clickKeepsLastRead(event.target, ${paths}, window.location.origin)`)
    expect(handler).toContain(`${store}.clear()`)
    // Every root the page returns that holds a control: the invoice, and the
    // page that says it could not be read or found. The loading skeleton is
    // returned on one line and holds none.
    const page = src.slice(src.indexOf('export default function'))
    const roots = [...page.matchAll(/^ {2,4}return \($\n(.*)$/gm)].map((match) => match[1])
    expect(roots).toHaveLength(2)
    for (const root of roots) expect(root).toContain('onClickCapture={dropListMemoryOnClick}')
  })

  it('keeps no clear at single writes: the click rule covers them', () => {
    const clears = [...src.matchAll(new RegExp(`${store}\\.clear\\(\\)`, 'g'))]
    // The click rule, the re-read of the record on screen, and leaving the page.
    expect(clears).toHaveLength(3)
  })

  it('clears the remembered list when it reads the record on screen again', () => {
    const reread = body(src, fetch)
    expect(reread).toMatch(new RegExp(`else(?: \\{[^}]*?)?\\s+${store}\\.clear\\(\\)`, 's'))
  })

  it('clears it when the page is left for anything but its list or another of its records', () => {
    expect(src).toContain(`keepsLastRead(window.location.pathname, ${paths})`)
  })
})

// Kunder and Leverantörer find a party by org number, personnummer or e-mail:
// their search text stays out of the address, where it would travel in the
// page's own requests and in what is recorded about the page.
describe.each(['src/app/(dashboard)/customers/page.tsx', 'src/app/(dashboard)/suppliers/page.tsx'])('%s', (page) => {
  it('keeps its search out of the address', () => {
    const src = read(page)
    expect(src).not.toContain('useListViewAddress(')
    expect(src).not.toContain('readListSearch(')
    expect(src).toContain("const [searchTerm, setSearchTerm] = useState('')")
  })
})
