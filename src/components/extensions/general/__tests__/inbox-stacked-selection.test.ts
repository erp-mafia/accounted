import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const WORKSPACE = read('../InvoiceInboxWorkspace.tsx')
const SV = JSON.parse(read('../../../../messages/sv.json')) as Record<string, Record<string, string>>
const EN = JSON.parse(read('../../../../messages/en.json')) as Record<string, Record<string, string>>

/**
 * The inbox workspace below xl stacks the list, the preview and the fields
 * in one column. Measured at 390x844 with 25 documents: a tap on the first
 * row left the page where it was and opened the document 1,465 px further
 * down, after the last row, so the tap looked like it did nothing. The repo
 * does not render components in tests, so the source shape is pinned.
 */
describe('inbox workspace, stacked below xl', () => {
  const selectBody = WORKSPACE.slice(
    WORKSPACE.indexOf('const handleSelect = useCallback('),
    WORKSPACE.indexOf('// Seed the detail pane synchronously'),
  )

  const reveal = WORKSPACE.slice(
    WORKSPACE.indexOf('const revealDetails = useCallback('),
    WORKSPACE.indexOf('const backToList = useCallback('),
  )
  const back = WORKSPACE.slice(
    WORKSPACE.indexOf('const backToList = useCallback('),
    WORKSPACE.indexOf('if (isLoading) return <WorkspaceSkeleton />'),
  )

  it('scrolls only while stacked, the exact opposite of xl, and honours reduced motion', () => {
    expect(WORKSPACE).toContain("const STACKED_QUERY = '(width < 80rem)'")
    expect(reveal).toContain('if (!window.matchMedia(STACKED_QUERY).matches) return')
    expect(WORKSPACE).toContain("'(prefers-reduced-motion: reduce)'")
  })

  it('leaves the page alone when the preview is in view under a short list', () => {
    // At 1152x900 with three documents every click scrolled the list away
    // from a preview that was in view the whole time.
    expect(reveal).toContain("if (top < 0 || top > window.innerHeight / 2) goTo(preview, 'start')")
    // The focus moves all the same, so the next Tab goes on in the preview.
    expect(reveal).toContain('else preview.focus({ preventScroll: true })')
  })

  it('takes focus along, so the next Tab does not scroll back', () => {
    const goTo = WORKSPACE.slice(WORKSPACE.indexOf('function goTo('), WORKSPACE.indexOf('export default function InvoiceInboxWorkspace'))
    expect(goTo).toContain('element.scrollIntoView(')
    expect(goTo).toContain('element.focus({ preventScroll: true })')
  })

  it('brings the preview into view on a tap, never on a re-read', () => {
    // handleSelect also re-reads after a booking or a processing flip: those
    // must not move the page.
    expect(selectBody).not.toContain('scrollIntoView')
    expect(selectBody).not.toContain('revealDetails(')
    expect(WORKSPACE).toContain('void handleSelect(item.id)\n                        revealDetails(')
    expect(WORKSPACE).toContain('setSelectedPurchaseId(p.id)\n                        revealDetails(')
  })

  it('goes to the preview from the mail log only once the document opened', () => {
    // The log keeps the id of a document that has been removed since: the page
    // went 1,536 px down to an empty preview, with no way back.
    expect(WORKSPACE).toContain('void handleSelect(id).then((opened) => { if (opened && !openRef.current.purchaseId) revealDetails() })')
    // A mailed file that was not saved, and a mail in the log.
    expect(WORKSPACE.match(/onOpenItem=\{openFromLog\}/g)).toHaveLength(2)
    const missing = WORKSPACE.slice(WORKSPACE.indexOf("title: 'Kunde inte ladda dokumentet'"), WORKSPACE.indexOf('}, [items, toast, loadDocument])'))
    expect(missing).toContain('return false')
    // Nor when another row, or a purchase, was opened while the document was
    // on its way: the page went back down to the preview the person had just
    // left.
    expect(WORKSPACE).toContain('return detailRequestRef.current === request')
  })

  it('keeps the way back outside the preview pane, which the preview fills', () => {
    // Inside it, the preview reached 53 px over the fields below and "Tolka
    // med AI igen" could not be pressed.
    const pane = WORKSPACE.slice(WORKSPACE.indexOf('<main'), WORKSPACE.indexOf('</main>'))
    expect(pane).not.toContain("t('back_to_list')")
    expect(WORKSPACE).toContain('<div ref={previewTopRef} tabIndex={-1} className="xl:hidden')
  })

  it('leads back to the open row, or to the one beside it once that has left the list', () => {
    expect(back).toContain("r.getAttribute('aria-current') === 'true'")
    expect(back).toContain('r.dataset.rowId === neighbourRef.current?.id')
    // Beside the open one, however it was opened: remembered on the tap, it
    // belonged to the last row tapped, not to a document opened by an upload
    // or from the mail log.
    expect(WORKSPACE).toContain('neighbourRef.current = { of: open, id: (rows[at + 1] ?? rows[at - 1])?.id }')
    // A document from the mail log while the purchases are listed has no row
    // beside it: the way back led to the purchase after the last one opened.
    expect(WORKSPACE).toContain('const open = selectedPurchase?.id ?? selectedId')
    expect(back).toContain("else if (listRef.current) goTo(listRef.current, 'start')")
    // Both kinds of rows say which one they are and which one is open.
    expect(WORKSPACE.match(/data-row-id=\{(item|purchase)\.id\}\n\s+aria-current=\{selected \? 'true' : undefined\}/g)).toHaveLength(2)
  })

  it('keeps the open document the selected row while the purchases are listed', () => {
    // The preview kept showing it, but no row was marked and "Ta bort" left
    // the removed document open.
    const stage = WORKSPACE.slice(WORKSPACE.indexOf('const selectPipeStage ='), WORKSPACE.indexOf('const filteredPurchases = useMemo('))
    expect(stage).not.toContain('setSelectedId(')
  })

  it('lists the purchases without underlag in an inbox with no documents', () => {
    // "Saknas 3" led to "Inkorgen är tom." with no way to open the three.
    expect(WORKSPACE).toContain("(filter === 'missing' || filter === 'portal') && (purchases.length > 0 || purchasesUnknown)")
    expect(WORKSPACE).toContain(') : !hasAnyItem && !listsPurchases ? (')
  })

  it('shows the preview and the fields whenever something is open, listed or not', () => {
    // "Till listan" stood alone, with nothing under it, once the only document
    // had left the inbox or one was opened from the mail log.
    expect(WORKSPACE).toContain('const hasOpenDetail = selected !== null || selectedPurchase !== null')
    expect(WORKSPACE.match(/!hasAnyItem && !hasOpenDetail && 'hidden xl:block'/g)).toHaveLength(2)
    expect(WORKSPACE).toContain('{hasOpenDetail && (')
  })

  it('leads back to the list when the open document is removed', () => {
    // The fields and "Till listan" went with it, below a long list.
    const rail = WORKSPACE.slice(WORKSPACE.indexOf('<FieldsRail'), WORKSPACE.indexOf('onBookDirect={'))
    expect(rail).toContain('const { itemId, purchaseId } = openRef.current')
    expect(rail).toContain('if (removed && !itemId && !purchaseId && window.matchMedia(STACKED_QUERY).matches) backToList()')
  })

  it('leaves an open purchase open when another upload or reading finishes', () => {
    expect(WORKSPACE).toContain('setSelectedPurchaseId((open) => (open === transactionId ? null : open))')
    // A reading ends in handleSelect, so what opens a document on purpose
    // closes the purchase itself: the mail log, and an upload once it has
    // landed, when the purchase is the one that was open as it started. One
    // that fails leaves it open.
    expect(selectBody).not.toContain('setSelectedPurchaseId(')
    expect(WORKSPACE).toContain('setSelectedPurchaseId(null)\n    void handleSelect(id).then(')
    const upload = WORKSPACE.slice(WORKSPACE.indexOf('const uploadFile = useCallback('), WORKSPACE.indexOf('const uploadForPurchase = useCallback('))
    expect(upload.match(/setSelectedPurchaseId\(/g)).toHaveLength(1)
    expect(upload).toContain('setSelectedPurchaseId((open) => (open === purchaseBefore ? null : open))')
  })

  it('files a dropped document for a purchase only while that purchase is shown', () => {
    // Its id outlives it when it leaves the list, and the file was linked to
    // a purchase that nothing on the page showed.
    const drop = WORKSPACE.slice(WORKSPACE.indexOf('const handleDrop = useCallback('), WORKSPACE.indexOf('const undoRemoval = '))
    expect(drop).toContain('if (selectedPurchase) {\n      await uploadForPurchase(files, selectedPurchase.id)')
  })

  it('leaves another document open when an upload or an action on one finishes', () => {
    // "Tolka med AI igen", or a dialog closed while it was saving, took the
    // pane back from the next document the person had opened, and a removal
    // closed it.
    expect(WORKSPACE).toContain('if (openRef.current.itemId === tempId && json.data?.inbox_item_id) {')
    expect(WORKSPACE).toContain('if (openRef.current.itemId === id) await handleSelect(id)')
    expect(WORKSPACE.match(/rereadSelected\((targetId|selected\.id)\)/g)).toHaveLength(8)
    // Left: the reading that landed for the document that is open.
    expect(WORKSPACE.match(/handleSelect\(selected\.id\)/g)).toHaveLength(1)
    // The supplier invoice form for one document closed the form opened for
    // the next, with what was typed in it, or left for the credit's page.
    const created = WORKSPACE.slice(WORKSPACE.indexOf('onCreated={async (invoiceId) => {'), WORKSPACE.indexOf('const registered = createSupplierInvoiceAs'))
    expect(created).toContain('if (itemId !== selected.id || purchaseId) {')
    // One removal, and "Ta bort" on the ticked rows.
    expect(WORKSPACE).toContain('setSelected((open) => (open?.id === id ? null : open))')
    expect(WORKSPACE).toContain('setSelected((open) => (open && removed.has(open.id) ? null : open))')
  })

  it('does not say that every purchase has its underlag when they could not be read', () => {
    expect(WORKSPACE).toContain('const purchasesUnknown = purchasesLoadFailed && purchases.length === 0')
    // An older read never replaces a newer one, and one that failed says so
    // only while no other has been started since.
    expect(WORKSPACE).toContain('if (rows && read > reads.shown) {')
    expect(WORKSPACE).toContain('} else if (!rows && read === reads.started) {\n      setPurchasesLoadFailed(true)')
    const failed = WORKSPACE.indexOf("title={t('purchases_load_failed')}")
    expect(failed).toBeGreaterThan(0)
    expect(failed).toBeLessThan(WORKSPACE.indexOf("'Varje köp har sitt underlag.'"))
    expect(SV.inbox_workspace.purchases_load_failed).toBeTruthy()
    expect(EN.inbox_workspace.purchases_load_failed).toBeTruthy()
  })

  it('has the way back in both languages', () => {
    expect(SV.inbox_workspace.back_to_list).toBe('Till listan')
    expect(EN.inbox_workspace.back_to_list).toBe('Back to the list')
  })
})
