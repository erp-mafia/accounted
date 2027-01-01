/**
 * The receipt in the utlägg dialog. The dialog covers the page it was opened
 * from, and date, amount and moms are read off the receipt, so the receipt
 * stands in the dialog, beside the form.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { drawn } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  const t = Object.assign((key: string) => key, { rich: (key: string) => key })
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/components/ui/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }))
vi.mock('@/contexts/CompanyContext', () => ({ useCompanyOptional: () => null }))
vi.mock('@/lib/reference-data/hooks', () => {
  const accounts: never[] = []
  return { useAccounts: () => ({ accounts }), useCashAccounts: () => ({ cashAccounts: [], isLoading: false }), useCompanySettings: () => ({ settings: null }), useEmployees: () => ({ employees: [], isLoading: false }) }
})
vi.mock('@/lib/hooks/use-bas-catalog', () => {
  const catalog = [{ account_number: '7690', account_name: 'Övriga personalkostnader' }]
  return { useBasCatalog: () => ({ catalog, chart: null }) }
})

import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import DocumentViewerPane from '@/components/bookkeeping/DocumentViewerPane'
import RegisterExpenseDialog from '@/components/extensions/general/RegisterExpenseDialog'
import { DialogContent } from '@/components/ui/dialog'

/** Stands in for the DOM's own class, which the node environment lacks. */
class FakeElement {
  focus = vi.fn()
  select = vi.fn()
}

async function draw(documentId: string | null) {
  const props = { open: true, onOpenChange: vi.fn(), payer: 'owner' as const, onSuccess: vi.fn(), item: { id: 'item-1', document_id: documentId, extracted_data: null } }
  const page = await renderHook(() => RegisterExpenseDialog(props), undefined)
  const find = (type: unknown) => drawn(page.current).find((el) => el.type === type)
  return { page, find, dialog: find(DialogContent)! }
}

/** Opens the dialog as Radix does, on a mouse or on a touch screen, with `field` first in the form. */
function openOn(pointer: 'fine' | 'coarse', { page, dialog }: Awaited<ReturnType<typeof draw>>, field: FakeElement | null = new FakeElement()) {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: pointer === 'coarse' }) })
  const form = drawn(page.current).find((el) => el.type === 'div' && el.props.ref)
  if (form) form.props.ref.current = { querySelector: () => field }
  const panel = new FakeElement()
  const event = { preventDefault: vi.fn(), currentTarget: panel }
  dialog.props.onOpenAutoFocus(event)
  return { panel, field, prevented: event.preventDefault.mock.calls.length > 0 }
}

describe('the receipt in the utlägg dialog', () => {
  beforeEach(() => {
    vi.stubGlobal('HTMLElement', FakeElement)
    vi.stubGlobal('HTMLInputElement', FakeElement)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('stands beside the form when there is one, in the width made for a page beside its controls', async () => {
    const withReceipt = await draw('doc-1')
    expect(withReceipt.dialog.props.size).toBe('document')
    expect(withReceipt.find(DocumentViewerPane)?.props.documentId).toBe('doc-1')

    const without = await draw(null)
    expect(without.dialog.props.size).toBe('form')
    expect(without.find(DocumentViewerPane)).toBeUndefined()
  })

  it('offers the standard accounts the chart lacks', async () => {
    const { find } = await draw('doc-1')
    expect(find(AccountCombobox)?.props.catalog).toEqual([expect.objectContaining({ account_number: '7690' })])
  })

  it("starts in the form's first field, not in the viewer's toolbar", async () => {
    const { field, panel, prevented } = openOn('fine', await draw('doc-1'))
    expect(prevented).toBe(true)
    expect(field!.focus).toHaveBeenCalledTimes(1)
    expect(field!.select).toHaveBeenCalledTimes(1)
    expect(panel.focus).not.toHaveBeenCalled()
  })

  it('starts on the dialog itself on a touch screen, where a focused field raises the keyboard over the receipt', async () => {
    const { field, panel, prevented } = openOn('coarse', await draw('doc-1'))
    expect(prevented).toBe(true)
    expect(panel.focus).toHaveBeenCalledTimes(1)
    expect(field!.focus).not.toHaveBeenCalled()
  })

  it('leaves the focus to the dialog when there is no receipt, or no field to start in', async () => {
    for (const pointer of ['fine', 'coarse'] as const) {
      expect(openOn(pointer, await draw(null))).toMatchObject({ prevented: false })
    }
    expect(openOn('fine', await draw('doc-1'), null)).toMatchObject({ prevented: false })
  })
})
