import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const PAGE = fs.readFileSync(path.resolve(__dirname, '../page.tsx'), 'utf8')

/** The source between two markers, both of which must exist. */
function between(start: string, end: string): string {
  const from = PAGE.indexOf(start)
  expect(from, start).toBeGreaterThan(-1)
  const to = PAGE.indexOf(end, from)
  expect(to, end).toBeGreaterThan(from)
  return PAGE.slice(from, to)
}

/**
 * A Peppol send refused before it goes out leaves no delivery row, so nothing
 * on the page says why: the reason was a toast that left after six seconds,
 * over a dialog that then looked as if Skicka had never been pressed. It stays
 * in the dialog's footer while it is open and on the page once it closes.
 * The sentences themselves are pinned in
 * src/lib/errors/__tests__/validation-details.test.ts.
 */
describe('a refused Peppol send says why for as long as its dialog is open', () => {
  const send = between('async function sendViaPeppol() {', 'async function runInvoicePreview(')

  const count = (source: string, call: string) => source.split(call).length - 1

  it('keeps the reason in the footer, and uses the toast only when the dialog was closed meanwhile', () => {
    const refused = send.slice(send.indexOf('} catch (error) {'))
    expect(refused).toContain(
      "if (peppolDialogOpenRef.current) setPeppolRefusal({ invoiceId: invoice.id, text: reason, source: 'send' })\n      else toast({ title: t('peppol_send_failed_title'), description: reason, variant: 'destructive' })",
    )
    expect(count(refused, 'toast(')).toBe(1)
    // The dialog closes at the month's limit and once the send went through, never on a refusal.
    const throwing = send.indexOf('if (!response.ok) {')
    expect(count(send.slice(0, throwing), 'setShowPeppolSendDialog(false)')).toBe(1)
    expect(send.slice(0, throwing)).toContain("'USAGE_LIMIT_REACHED') {\n        setShowPeppolSendDialog(false)")
    expect(send.slice(throwing, send.indexOf('setShowPeppolSendDialog(false)', throwing))).toContain('throw body?.error')
    expect(count(refused, 'setShowPeppolSendDialog(false)')).toBe(0)
  })

  it('draws it in the dialog, read out and masked', () => {
    const dialog = between('<Dialog open={showPeppolSendDialog}', '</Dialog>')
    const footer = dialog.slice(dialog.indexOf('<DialogFooter>'))
    expect(footer).toContain('{peppolRefusal && (')
    // A file name or an operator's code can be one long word.
    expect(footer).toContain('<DialogConsequence role="alert" className="text-destructive [overflow-wrap:anywhere]">')
    expect(footer).toContain('<span data-ph-mask="">{peppolRefusal}</span>')
  })

  const opening = between('const peppolDialogOpenRef = useRef(false)', '}, [showPeppolSendDialog])')

  it('clears it at the next press and at the next opening; a clean dry-run clears its own refusal', () => {
    expect(send.slice(0, send.indexOf('try {'))).toContain('setPeppolRefusal(null)')
    expect(opening).toContain('peppolDialogOpenRef.current = showPeppolSendDialog')
    expect(opening).toContain('if (showPeppolSendDialog) setPeppolRefusal(null)')
    const check = between('const peppolCheckInvoiceId', '}, [showPeppolSendDialog, peppolAttachmentsBusy')
    expect(check).toContain('checkedPeppolRefusal(current, peppolCheckInvoiceId, null)')
  })

  it('keeps a refused send visible on the page after the dialog closes', () => {
    const pageAlert = between('{peppolRefusal && !showPeppolSendDialog && (', '{/* Inkasso lives on the invoice')
    expect(pageAlert).toContain('<AttnLine')
    expect(pageAlert).toContain('action={isEditableDraft && canWrite')
    expect(pageAlert).toContain("{ label: t('edit_draft'), href: `/invoices/${invoice.id}/edit` }")
    expect(pageAlert).toContain("{t('peppol_send_failed_title')}.")
    expect(pageAlert).toContain('<span data-ph-mask="">{peppolRefusal}</span>')
  })

  it('leaves it to the toast when the page is left with the dialog open and the send running', () => {
    // Nothing shown would read as sent: a send that went through says so on the next page.
    expect(opening).toContain('return () => {\n      peppolDialogOpenRef.current = false\n    }')
  })
})
