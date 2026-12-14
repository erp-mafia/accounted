/**
 * "Ny faktura" on a supplier's card opens the register dialog with that
 * supplier chosen. The id travels as ?supplier= beside ?new=, belongs to the
 * dialog and never to the list's view, and only ever selects a supplier the
 * company's own supplier list holds. Components are not rendered in this
 * suite (vitest runs in `node`), so the wiring is pinned on the source.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const SRC = path.resolve(__dirname, '../../..')
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8')

const card = read('app/(dashboard)/suppliers/[id]/page.tsx')
const list = read('app/(dashboard)/supplier-invoices/page.tsx')
const dialog = read('components/supplier-invoices/NewSupplierInvoiceDialog.tsx')
const form = read('components/supplier-invoices/NewSupplierInvoiceForm.tsx')

describe('a supplier card starts an invoice for its supplier', () => {
  it('links to the register dialog with the supplier it shows', () => {
    expect(card).toContain('href={`/supplier-invoices?new=1&supplier=${encodeURIComponent(supplier.id)}`}')
    expect(card).not.toContain('href="/supplier-invoices?new=1"')
  })

  it('hands ?supplier= to the dialog only without an inbox item, and the dialog to the form', () => {
    expect(list).toContain("const initialSupplierId = inboxItemId ? null : searchParams.get('supplier')")
    expect(list).toMatch(/<NewSupplierInvoiceDialog[\s\S]*?initialSupplierId=\{initialSupplierId\}/)
    expect(dialog).toContain('initialSupplierId={initialSupplierId}')
  })

  it('keeps ?supplier= out of the list view and out of Back after the dialog', () => {
    // The view keys the address writer owns: the dialog's parameters are not among them.
    const call = "useListViewAddress('/supplier-invoices', {"
    const keys = list.slice(list.indexOf(call) + call.length)
    const owned = keys.slice(0, keys.indexOf('})'))
    expect(owned).toContain('tab:')
    expect(owned).not.toMatch(/\bsupplier\b|\bnew\b|inbox_item_id/)
    // Closing drops every parameter of the dialog.
    expect(list).toContain("const closeNewInvoice = () => router.replace('/supplier-invoices', { scroll: false })")
    // A registration takes the dialog's address out of the history.
    const created = list.slice(list.indexOf('const handleCreated = '))
    expect(created.slice(0, created.indexOf('closeNewInvoice()'))).toContain(
      'router.replace(`/supplier-invoices/${invoiceId}`)'
    )
    expect(created.slice(0, created.indexOf('closeNewInvoice()'))).not.toContain(
      'router.push(`/supplier-invoices/${invoiceId}`)'
    )
  })

  it('selects only a supplier from the company list, as entry state that a pick of the person wins over', () => {
    const effect = form.slice(form.indexOf('const initialSupplierRef = useRef(initialSupplierId)'))
    const body = effect.slice(0, effect.indexOf('}, [suppliers, getValues, setValue])'))
    expect(body).toContain("if (getValues('supplier_id')) {")
    expect(body).toContain('if (!suppliers.some((s) => s.id === wanted)) return')
    // No shouldDirty: the form opened this way is not an edit.
    expect(body).toContain("setValue('supplier_id', wanted)")
    expect(body).not.toContain('shouldDirty')
  })
})
