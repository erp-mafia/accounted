import { expect, it, vi } from 'vitest'

/**
 * Inkorg's first load (scripts/perf/README.md, "Page budgets"). The card opens
 * the supplier invoice form only on a click, so the form loads after the page,
 * and the template lines the card builds read the dimensions bag from a plain
 * module, so Zod (28 kB brotli) stays out.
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

it('loads neither Zod nor the supplier invoice form with Inkorg', async () => {
  await import('@/components/inkorg/InkorgPage')
  expect([...loaded]).toEqual([])
})
