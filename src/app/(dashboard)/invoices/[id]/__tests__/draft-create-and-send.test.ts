import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { getErrorMessage } from '@/lib/errors/get-error-message'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const PAGE = read('../page.tsx')
const DIALOG = read('../../../../../components/invoices/SendInvoiceDialog.tsx')
const EDITOR = read('../../../../../components/invoices/InvoiceEditor.tsx')
const MESSAGES = {
  sv: JSON.parse(read('../../../../../messages/sv.json')),
  en: JSON.parse(read('../../../../../messages/en.json')),
}

/** The source from `start` to the first line that closes it at `indent`. */
function body(src: string, start: string, indent = '  '): string {
  const from = src.indexOf(start)
  expect(from, start).toBeGreaterThan(-1)
  const to = src.indexOf(`\n${indent}}\n`, from)
  return src.slice(from, to)
}

/**
 * An unnumbered draft of a customer invoice is created and sent on one
 * confirm from its own page: a split button whose face is the editor's send
 * way, the page's send dialog creating first (lib/invoices/create-before-send.ts).
 */
describe('the unnumbered draft page: one confirm creates and sends', () => {
  it('scopes the split button to an unnumbered draft of a customer invoice of our own', () => {
    expect(PAGE).toContain('const sendCreatesInvoice = isUnnumberedDraft && !isCreditNote && !isSelfBilled')
  })

  it('keeps "Granska & skapa" for the kinds it leaves out', () => {
    expect(PAGE).toContain('{isUnnumberedDraft && canIssueDraft && !sendCreatesInvoice && (')
    expect(PAGE).toContain("{t('finalize_action')}")
  })

  it('shows one split button, its face from the editor rule, remembered under its own key', () => {
    expect(PAGE).toContain('<SplitButton')
    expect(PAGE).toContain('persistKey={DRAFT_SEND_SURFACE}')
    expect(PAGE).toContain('initialModeKey={draftSend.face}')
    const face = body(PAGE, 'const draftSend = sendCreatesInvoice')
    expect(face).toContain('resolveDraftSendFace({')
    expect(face).toContain('customerWay: customer?.invoice_send_way')
    expect(face).toContain('companyOrder: companySettings?.invoice_send_order')
    expect(face).toContain('remembered: uiState?.create_mode?.[DRAFT_SEND_SURFACE]')
    // A way picked by hand stays with its invoice: the button remounts per invoice.
    const key = PAGE.slice(PAGE.indexOf('const draftSendKey = draftSend'), PAGE.indexOf('const peppolOtherWay'))
    expect(key).toContain('invoice.id,')
  })

  it('opens the existing confirm of each way, and "Skapa utan att skicka" opens the finalize dialog', () => {
    const start = body(PAGE, 'const startDraftSend = (channel: EditorChannel) => {')
    expect(start).toContain("if (channel === 'email' || channel === 'manual') openSendDialog(channel)")
    expect(start).toContain("else if (channel === 'peppol') setShowPeppolSendDialog(true)")
    expect(start).toContain('else setMailboxConfirmProvider(channel)')
  })

  it('asks the checks before a Peppol, Kivra or Billo send numbers the draft, and opens nothing on a refusal', () => {
    const start = body(PAGE, 'const startDraftSend = (channel: EditorChannel) => {')
    const check = start.indexOf('else if (refuseBeforeNumbering()) return')
    expect(check).toBeGreaterThan(-1)
    expect(check).toBeLessThan(start.indexOf('setShowPeppolSendDialog(true)'))
    expect(check).toBeLessThan(start.indexOf('setMailboxConfirmProvider(channel)'))
    const refuse = body(PAGE, 'const refuseBeforeNumbering = (): boolean => {')
    expect(refuse).toContain('savedDraftPreIssueRefusal({ invoice, settings: companySettings, periods: fiscalPeriods })')
    expect(refuse).toContain('preIssueRefusalText(refusal, {')
    const options = PAGE.slice(PAGE.indexOf('const draftSendOptions'), PAGE.indexOf('const draftSendKey'))
    expect(options).toContain("label: tShell('action_create_without_sending')")
    expect(options).toContain('onSelect: () => void openFinalizeDialog()')
    // A blocked way says why, in the editor's words; a viewer meets the lock.
    expect(options).toContain('tShell(CHANNEL_BLOCK_KEYS[option.reason])')
    expect(options).toContain('disabled: !option.available || !canWrite')
  })

  it('hands the send dialog the create and the read-again', () => {
    expect(PAGE).toContain('createsInvoice={sendCreatesInvoice}')
    // The function itself: the dialog waits for the invoice at the rate its send takes.
    expect(PAGE).toContain('onInvoiceChanged={fetchInvoice}')
  })

  it('has the send dialog ask for the rate of a draft only: one issued meanwhile keeps the rate the customer was sent', () => {
    expect(DIALOG).toContain('/refresh-exchange-rate?draft=true')
  })
})

describe('the send dialog creates before it sends', () => {
  const confirm = body(DIALOG, 'const handleConfirm = async () => {')

  it('asks the checks before anything is numbered, then creates, then sends', () => {
    const guard = confirm.indexOf('if (createsOnConfirm && (numbering === null || createRefusal !== null)) return')
    const create = confirm.indexOf('await createBeforeSend({')
    const send = confirm.indexOf("const url = mode === 'email'")
    expect(guard).toBeGreaterThan(-1)
    expect(create).toBeGreaterThan(guard)
    expect(send).toBeGreaterThan(create)
  })

  it('sends a retry on the number the first press got', () => {
    expect(confirm).toContain('invoiceNumber: numberBeforeCreate(createdNumber, invoice.invoice_number)')
    expect(confirm).toContain('if (confirmingRef.current) return')
  })

  it('takes no second press once the invoice was changed under it: the rows shown here are for the old one', () => {
    const at = confirm.indexOf("if (refusal?.error?.code === 'INVOICE_CHANGED_DURING_ISSUE') {")
    expect(at).toBeGreaterThan(-1)
    const changed = confirm.slice(at, confirm.indexOf('setSubmitError(', at))
    expect(changed).toContain('setChangedSince(true)')
    expect(changed).toContain('onInvoiceChanged?.()')
    expect(DIALOG.slice(DIALOG.indexOf('onClick={handleConfirm}'))).toMatch(/disabled=\{[^}]*\bchangedSince \|\|/)
    // A new dialog reads everything anew and can send.
    expect(DIALOG.slice(DIALOG.indexOf('if (!open) {'), DIALOG.indexOf('// Reference data still loading'))).toContain('setChangedSince(false)')
  })

  it('sends edited rows with what they were made from, also when the page has read the invoice again since', () => {
    expect(confirm).toContain('...(apiLines ? { lines: apiLines, made_from: editLinesMadeFrom.current } : {})')
    const seed = DIALOG.slice(DIALOG.indexOf('if (isInitialized && editable && !hasEdited) {'))
    expect(seed.slice(0, seed.indexOf('}, ['))).toContain('editLinesMadeFrom.current = bookingRowsMadeFrom(invoice)')
    expect(DIALOG.match(/bookingRowsMadeFrom\(/g)).toHaveLength(1)
  })

  it('reads the invoice again after the VIES check, which can move its VAT treatment and so the rows', () => {
    const check = DIALOG.slice(DIALOG.indexOf('onValidated={(result) => {'))
    expect(check.slice(0, check.indexOf('editHref='))).toContain('onInvoiceChanged?.()')
  })

  it('shows a refused send as it was worded for the reader, never mapped a second time', () => {
    const changed = { error: { code: 'INVOICE_CHANGED_DURING_ISSUE' } }
    const inEnglish = getErrorMessage(changed, { context: 'invoice', statusCode: 409, locale: 'en' })
    expect(inEnglish).toContain('Reload, check the invoice and try again.')
    // Why it is not thrown to the catch below: read once more, the reason is gone.
    expect(getErrorMessage(new Error(inEnglish), { locale: 'en' })).not.toContain('Reload')

    const refused = confirm.slice(confirm.indexOf('if (!response.ok) {'), confirm.indexOf('const data = await response.json()'))
    expect(refused).toContain("setSubmitError(await getResponseErrorMessage(response, 'invoice', locale))")
    expect(refused).not.toContain('throw ')
    // What does reach the catch (no connection) is told in the reader's language.
    expect(confirm).toContain('getUserErrorMessage(error, { locale })')
  })

  it('says what stops the send before what the send does, and promises no send meanwhile', () => {
    const recipients = DIALOG.indexOf("t('recipient_to_label')")
    for (const notice of ['<InvoicePartiesNotice', '<VatTreatmentNotice', 'id="send-swedish-vat-acknowledged"']) {
      expect(DIALOG.indexOf(notice), notice).toBeGreaterThan(-1)
      expect(DIALOG.indexOf(notice), notice).toBeLessThan(recipients)
    }
    expect(DIALOG).toContain('consequence && !waitsForDetails && (')
    expect(DIALOG.slice(DIALOG.indexOf('onClick={handleConfirm}'))).toMatch(/disabled=\{[^}]*\bwaitsForDetails \|\|/)
  })

  it('reads the editor checks through the shared code and the issue step', () => {
    const refusal = DIALOG.slice(DIALOG.indexOf('const createRefusal ='), DIALOG.indexOf('useEffect(() => {\n    if (!open) {'))
    expect(refusal).toContain('savedDraftPreIssueRefusal({ invoice, settings: companySettings, periods: fiscalPeriods })')
    expect(DIALOG).toMatch(/preIssueRefusalText\(\s*createRefusal,/)
    expect(EDITOR).toContain('preIssueRefusal({')
    expect(EDITOR).toContain('sellerAndPartiesRefusal(!sellerVatMissing, partiesVerdict)')
  })

  it('offers the fix beside a date lock or a missing VAT number, as the editor status line does', () => {
    expect(DIALOG).toContain("{ label: tShell('status_date_fix'), href: `/invoices/${invoice.id}/edit` }")
    expect(DIALOG).toContain("{ label: tShell('status_seller_vat_add'), href: '/settings/tax' }")
    expect(DIALOG).toContain("tShell('status_seller_vat_ask_admin')")
    expect(DIALOG).toContain('{ withFix: true }')
  })

  it('says a send that failed after the create in the editor words, in the footer', () => {
    expect(DIALOG).toContain("confirmFailure(createFailed ? 'create' : 'send', issuedAnyway || changedSince ? null : createdNumber)")
    expect(DIALOG).toContain("failure === 'saved_not_sent'\n        ? { title: tShell('toast_saved_not_sent_title'), message: tShell('toast_saved_not_sent', { error: submitError }) }")
    expect(DIALOG).toContain("tDetail('finalize_failed_title')")
  })

  it('states the create in its consequence, before where it goes and what books', () => {
    expect(DIALOG).toContain("t('consequence_create', { number: createNumber })")
    expect(DIALOG).toContain("'confirm_voucher_cash' : 'confirm_voucher_deferred'")
    expect(DIALOG).toContain("tShell('confirm_row_number')")
  })

  it.each(['sv', 'en'] as const)('has its sentences in %s', (locale) => {
    const dialog = MESSAGES[locale].invoice_send_dialog
    expect(dialog.consequence_create).toContain('{number}')
    expect(typeof dialog.consequence_create_next).toBe('string')
    const shell = MESSAGES[locale].invoice_editor_shell
    for (const key of ['toast_saved_not_sent', 'toast_saved_not_sent_title', 'action_create_without_sending', 'confirm_row_number']) {
      expect(typeof shell[key], key).toBe('string')
    }
  })
})
