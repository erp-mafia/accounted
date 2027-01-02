import { expect, it, vi } from 'vitest'

/**
 * Inkorg's first load (scripts/perf/README.md, "Page budgets"). The card opens
 * the supplier invoice form, the kontering form and the direct booking form
 * only on a click, so the three load after the page, and the template lines
 * the card builds read the dimensions bag from a plain module, so Zod (28 kB
 * brotli) stays out.
 */
const loaded = vi.hoisted(() => new Set<string>())
vi.mock('zod', async (importOriginal) => {
  loaded.add('zod')
  return importOriginal()
})
vi.mock('@/components/supplier-invoices/NewSupplierInvoiceDialog', async (importOriginal) => {
  loaded.add('NewSupplierInvoiceDialog')
  return importOriginal()
})
vi.mock('@/components/extensions/general/EditKonteringDialog', async (importOriginal) => {
  loaded.add('EditKonteringDialog')
  return importOriginal()
})
vi.mock('@/components/extensions/general/BookDirectlyDialog', async (importOriginal) => {
  loaded.add('BookDirectlyDialog')
  return importOriginal()
})

it('loads neither Zod nor the forms the card opens on a click with Inkorg', async () => {
  await import('@/components/inkorg/InkorgPage')
  expect([...loaded]).toEqual([])
})
