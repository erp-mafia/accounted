import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { openingField, submitOnEnter, type EnterKeyEvent } from '../dialog-keyboard'

const read = (path: string) => readFileSync(join(__dirname, path), 'utf8')

/**
 * Eleven dialogs (the verifikat rättelse dialogs, Koppla bank, ...) opened
 * with the keyboard focus on the help "?" after the title: Radix focuses the
 * first tabbable, and convention 7 puts the "?" there. When a field follows
 * the "?", the focus now starts in it. When an action follows it (the
 * skattekonto double-booking guard's "Bokför ändå"), the "?" keeps the
 * focus, so a stray Enter or Space never presses the action.
 */
describe('openingField', () => {
  type Fake = { name: string; tagName: string; type?: string; disabled?: boolean; shown: boolean } & {
    hasAttribute(name: string): boolean
    getAttribute(name: string): string | null
  }
  function element(
    name: string,
    tagName: string,
    { attributes = {}, type, disabled, shown = true }: { attributes?: Record<string, string>; type?: string; disabled?: boolean; shown?: boolean } = {},
  ): Fake {
    return {
      name,
      tagName,
      type,
      disabled,
      shown,
      hasAttribute: (attribute) => attribute in attributes,
      getAttribute: (attribute) => attributes[attribute] ?? null,
    }
  }
  const help = () => element('help', 'BUTTON', { attributes: { 'data-help-trigger': '' } })
  const text = (name: string, options: { disabled?: boolean; shown?: boolean } = {}) =>
    element(name, 'INPUT', { type: 'text', ...options })
  const button = (name: string) => element(name, 'BUTTON')
  const close = () => button('close')
  const pick = (tabbables: Fake[], coarsePointer = false) =>
    openingField(tabbables, { shown: (e) => e.shown, coarsePointer })?.name ?? null

  it('moves past the "?" onto the field that follows it', () => {
    expect(pick([help(), text('description'), text('date'), button('cancel'), button('save'), close()])).toBe('description')
    expect(pick([help(), element('notes', 'TEXTAREA'), close()])).toBe('notes')
    expect(pick([help(), element('type', 'BUTTON', { attributes: { role: 'combobox' } }), close()])).toBe('type')
    expect(pick([help(), element('account', 'INPUT', { type: 'text', attributes: { 'data-combobox': '' } })])).toBe('account')
  })

  it('leaves the focus on the "?" when an action follows it', () => {
    // SkattekontoTaxDoubleDialog: the "?", a link (not a candidate), Bokför ändå, Avbryt, the X.
    expect(pick([help(), button('book-anyway'), button('cancel'), close()])).toBeNull()
  })

  it('leaves a dialog with nothing but the "?" on the "?", not on the corner X', () => {
    expect(pick([help(), close()])).toBeNull()
  })

  it('never moves onto a tab, a checkbox, a switch or a radio', () => {
    expect(pick([help(), element('tab', 'BUTTON', { attributes: { role: 'tab' } }), text('date'), close()])).toBeNull()
    expect(pick([help(), element('tick', 'BUTTON', { attributes: { role: 'checkbox' } }), text('date')])).toBeNull()
    expect(pick([help(), element('toggle', 'BUTTON', { attributes: { role: 'switch' } }), text('date')])).toBeNull()
    expect(pick([help(), element('choice', 'INPUT', { type: 'radio' }), text('date')])).toBeNull()
    expect(pick([help(), element('tick', 'INPUT', { type: 'checkbox' }), text('date')])).toBeNull()
  })

  it('looks past a field that is disabled or not shown to what comes next', () => {
    expect(pick([help(), text('locked', { disabled: true }), text('date'), close()])).toBe('date')
    expect(pick([help(), text('hidden', { shown: false }), text('date'), close()])).toBe('date')
    expect(pick([help(), text('locked', { disabled: true }), button('save'), close()])).toBeNull()
  })

  it('moves nothing on a touch device, where a focused field raises the keyboard', () => {
    expect(pick([help(), text('description'), close()], true)).toBeNull()
    expect(pick([help(), text('description'), close()], false)).toBe('description')
  })

  it('leaves a dialog to Radix when its first tabbable is not the "?"', () => {
    expect(pick([text('search'), help(), text('date')])).toBeNull()
    expect(pick([element('tab', 'BUTTON', { attributes: { role: 'tab' } }), help(), text('date')])).toBeNull()
    expect(pick([text('date'), close()])).toBeNull()
    expect(pick([help(), text('date')].map((e) => (e.name === 'help' ? { ...e, shown: false } : e)))).toBeNull()
  })
})

describe('the dialog wiring', () => {
  const dialog = read('../dialog.tsx')

  it('runs a dialog\'s own onOpenAutoFocus first and skips the "?" only when it did not choose', () => {
    expect(dialog).toContain('onOpenAutoFocus?.(event)')
    expect(dialog).toContain('if (!event.defaultPrevented && !radixOpeningFocus) focusPastHelpTrigger(event)')
  })

  it('keeps Koppla bank on the opening focus it always had: it is also an onboarding step', () => {
    expect(dialog).toContain('radixOpeningFocus = false,')
    expect(read('../../bank-feed/BankConnectDialog.tsx')).toContain('<DialogContent size="form" radixOpeningFocus>')
  })

  it('marks the help "?" so the dialog can tell it apart', () => {
    expect(read('../help-popover.tsx')).toContain('data-help-trigger=""')
  })
})

/**
 * Enter did nothing in the small dialogs people confirm all day ("Ändra text
 * eller datum", "Markera som betald", a payslip row, a supplier payment,
 * "Rätta datum"): they are not forms, so the keyboard path ended in the
 * field. Enter in a field now presses the primary, under the condition that
 * enables it.
 */
describe('submitOnEnter', () => {
  type Props = { type?: string; value?: string; form?: unknown; isContentEditable?: boolean }
  function element(tagName: string, attributes: Record<string, string> = {}, props: Props = {}, inKonteringRows = false) {
    return {
      tagName,
      ...props,
      getAttribute: (name: string) => attributes[name] ?? null,
      hasAttribute: (name: string) => name in attributes,
      closest: (selector: string) => (inKonteringRows && selector === '[data-kontering-lines]' ? {} : null),
    }
  }
  const textField = (value = '') => element('INPUT', {}, { type: 'text', value })
  const dateField = (value: string) => element('INPUT', { 'data-date-field': '' }, { type: 'text', value })

  function press(
    target: ReturnType<typeof element>,
    keys: Partial<Pick<EnterKeyEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'defaultPrevented' | 'nativeEvent'>> = {},
    { enabled = true, insideDialog = true } = {},
  ) {
    const event = {
      key: 'Enter',
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      nativeEvent: { isComposing: false, keyCode: 13 },
      target: target as unknown as EventTarget,
      currentTarget: { contains: () => insideDialog },
      preventDefault: vi.fn(),
      ...keys,
    }
    const submit = vi.fn()
    submitOnEnter(event, submit, enabled)
    return { submitted: submit.mock.calls.length > 0, prevented: event.preventDefault.mock.calls.length > 0 }
  }

  it('presses the primary on Enter in a text or number field', () => {
    expect(press(textField('Hyra december'))).toEqual({ submitted: true, prevented: true })
    expect(press(element('INPUT', {}, { type: 'number', value: '12' }))).toEqual({ submitted: true, prevented: true })
  })

  it('keeps a disabled or running primary inert, and the Enter goes no further', () => {
    expect(press(textField(), {}, { enabled: false })).toEqual({ submitted: false, prevented: true })
  })

  it('leaves other keys, Shift or Alt with Enter, and a handled Enter alone', () => {
    expect(press(textField(), { key: 'a' }).submitted).toBe(false)
    expect(press(textField(), { shiftKey: true }).submitted).toBe(false)
    expect(press(textField(), { altKey: true }).submitted).toBe(false)
    expect(press(textField(), { defaultPrevented: true })).toEqual({ submitted: false, prevented: false })
  })

  it('never submits during IME composition', () => {
    expect(press(textField(), { nativeEvent: { isComposing: true, keyCode: 13 } }).submitted).toBe(false)
    expect(press(textField(), { nativeEvent: { isComposing: false, keyCode: 229 } }).submitted).toBe(false)
  })

  it('never submits from a textarea, a select or a combobox, not even with Cmd or Ctrl', () => {
    const owners = [
      element('TEXTAREA'),
      element('SELECT'),
      element('BUTTON', { role: 'combobox' }),
      element('INPUT', { role: 'combobox', 'aria-autocomplete': 'list' }, { type: 'text' }),
      element('INPUT', { 'data-combobox': '' }, { type: 'text' }),
      element('INPUT', { 'aria-autocomplete': 'list' }, { type: 'text' }),
      element('BUTTON', { 'aria-haspopup': 'menu' }),
      element('DIV', {}, { isContentEditable: true }),
    ]
    for (const owner of owners) {
      expect(press(owner)).toEqual({ submitted: false, prevented: false })
      expect(press(owner, { metaKey: true })).toEqual({ submitted: false, prevented: false })
      expect(press(owner, { ctrlKey: true })).toEqual({ submitted: false, prevented: false })
    }
  })

  it('waits while the date field holds text that is not a settled date', () => {
    // Its own Enter settles 20261023 to 2026-10-23; the caller holds the old date until the next render.
    expect(press(dateField('20261023')).submitted).toBe(false)
    expect(press(dateField('23/10')).submitted).toBe(false)
    expect(press(dateField('2026-10')).submitted).toBe(false)
    expect(press(dateField('2026-10-23')).submitted).toBe(true)
    expect(press(dateField('')).submitted).toBe(true)
    expect(press(element('INPUT', {}, { type: 'date', value: '2026-10-23' }), { metaKey: true }).submitted).toBe(false)
  })

  it('leaves a field of a form inside the dialog to that form', () => {
    expect(press(element('INPUT', {}, { type: 'text', form: {} })).submitted).toBe(false)
  })

  it('takes Cmd or Ctrl with Enter from a tab, a checkbox or a button, plain Enter only from a field', () => {
    const tab = element('BUTTON', { role: 'tab' })
    expect(press(tab)).toEqual({ submitted: false, prevented: false })
    expect(press(tab, { metaKey: true }).submitted).toBe(true)
    expect(press(element('INPUT', {}, { type: 'checkbox' }), { ctrlKey: true }).submitted).toBe(true)
    expect(press(element('INPUT', {}, { type: 'checkbox' })).submitted).toBe(false)
    // The app's Checkbox (Radix) prevents Enter itself, so Ctrl or Cmd with Enter does nothing there.
    expect(press(element('BUTTON', { role: 'checkbox' }), { metaKey: true, defaultPrevented: true }).submitted).toBe(false)
    expect(press(element('A'), { metaKey: true }).submitted).toBe(false)
  })

  it('leaves plain Enter in the kontering rows to the editor, and books from there on Ctrl or Cmd', () => {
    // An amount or a description in a row of Markera som betald, or of the edit grid of Registrera betalning.
    const amount = element('INPUT', {}, { type: 'text', value: '-500' }, true)
    expect(press(amount)).toEqual({ submitted: false, prevented: false })
    expect(press(amount, { metaKey: true })).toEqual({ submitted: true, prevented: true })
    expect(press(amount, { ctrlKey: true })).toEqual({ submitted: true, prevented: true })
    // The payment date above the rows still books on Enter.
    expect(press(dateField('2026-10-23')).submitted).toBe(true)
  })

  it('ignores a key from outside the dialog that reached it through React (a nested dialog, a portaled list)', () => {
    expect(press(textField(), {}, { insideDialog: false })).toEqual({ submitted: false, prevented: false })
    expect(press(textField(), { metaKey: true }, { insideDialog: false }).submitted).toBe(false)
  })
})

describe('the five everyday dialogs take Enter', () => {
  it.each([
    ['CorrectMetadataDialog', '../../bookkeeping/CorrectMetadataDialog.tsx', 'onKeyDown={(e) => submitOnEnter(e, () => void handleSubmit(), hasChange && !isSubmitting)}', '<Button onClick={() => handleSubmit()} disabled={!hasChange || isSubmitting} loading={isSubmitting}>'],
    ['PaymentBookingDialog', '../../invoices/PaymentBookingDialog.tsx', 'onKeyDown={(e) => submitOnEnter(e, handleSubmit, canSubmit)}', 'disabled={!isBalanced || !isInitialized}'],
    ['AddPayslipLineDialog', '../../salary/AddPayslipLineDialog.tsx', 'onKeyDown={(e) => submitOnEnter(e, handleAdd, !submitting)}', '<Button type="button" onClick={handleAdd} loading={submitting}>'],
    ['SupplierPaymentDialog', '../../supplier-invoices/SupplierPaymentDialog.tsx', "submitOnEnter(e, () => void handleMarkPaid(false), payTab === 'new' && !isProcessing && editor.validation.isValid)", 'disabled={isProcessing || !editor.validation.isValid}'],
    ['RecordateEntryDialog', '../../bookkeeping/RecordateEntryDialog.tsx', 'onKeyDown={(e) => submitOnEnter(e, () => void handleSubmit(), canSubmit)}', 'disabled={!canSubmit}'],
  ])('%s presses its primary on Enter, under the primary\'s own condition', (_name, path, wiring, primary) => {
    const source = read(path)
    expect(source).toContain(wiring)
    expect(source).toContain(primary)
  })

  it('the payment dialog never books past its duplicate warning on Enter', () => {
    const source = read('../../invoices/PaymentBookingDialog.tsx')
    expect(source).toContain("const canSubmit = !showsDuplicates && tab === 'new' && isBalanced && isInitialized && !isSubmitting")
  })

  it('marks the rows of both kontering editors', () => {
    expect(read('../../bookkeeping/KonteringLinesEditor.tsx')).toContain('data-kontering-lines=""')
    expect(read('../../bookkeeping/PaymentPreviewLinesCard.tsx')).toContain('<div data-kontering-lines="" className="space-y-2">')
  })

  it('the date field and the comboboxes without a combobox role are marked', () => {
    expect(read('../input.tsx')).toContain('data-date-field=""')
    expect(read('../../bookkeeping/AccountCombobox.tsx')).toContain("'data-combobox': ''")
    expect(read('../../dimensions/DimensionCombobox.tsx')).toContain('data-combobox=""')
  })
})
