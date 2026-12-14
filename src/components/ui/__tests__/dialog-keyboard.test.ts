import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { focusFirst, helpTriggersLast, submitOnEnter, type EnterKeyEvent } from '../dialog-keyboard'

const read = (path: string) => readFileSync(join(__dirname, path), 'utf8')

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * Eleven dialogs (the four verifikat rättelse dialogs, the match dialogs,
 * Koppla bank, ...) opened with the keyboard focus on the help "?" after the
 * title: Radix focuses the first tabbable, and convention 7 puts the "?"
 * there. The focus now starts on the first field.
 */
describe('helpTriggersLast', () => {
  const element = (name: string, help = false) => ({
    name,
    hasAttribute: (attribute: string) => help && attribute === 'data-help-trigger',
  })
  const names = (order: ReturnType<typeof element>[] | null) => order?.map((e) => e.name) ?? null

  it('moves the help "?" behind the first field', () => {
    const order = helpTriggersLast([element('help', true), element('description'), element('date'), element('close')])
    expect(names(order)).toEqual(['description', 'date', 'close', 'help'])
  })

  it('skips every help "?" in the dialog', () => {
    const order = helpTriggersLast([element('help', true), element('field-help', true), element('amount')])
    expect(names(order)).toEqual(['amount', 'help', 'field-help'])
  })

  it('leaves a dialog without a help "?" to Radix', () => {
    expect(helpTriggersLast([element('tab'), element('date')])).toBeNull()
  })

  it('still focuses the "?" when it is all there is', () => {
    expect(names(helpTriggersLast([element('help', true)]))).toEqual(['help'])
  })
})

describe('focusFirst', () => {
  type Fake = { tagName: string; focus: () => void; select: ReturnType<typeof vi.fn> }
  function setup() {
    const doc: { activeElement: unknown } = { activeElement: null }
    vi.stubGlobal('document', doc)
    const make = (tagName: string, shown = true): Fake => {
      const fake: Fake = {
        tagName,
        select: vi.fn(),
        focus: () => {
          // An element that is not shown refuses the focus.
          if (shown) doc.activeElement = fake
        },
      }
      return fake
    }
    return { doc, make }
  }

  it('focuses the first field and selects its text, as Radix does', () => {
    const { doc, make } = setup()
    const input = make('INPUT')
    const container = make('DIV')
    expect(focusFirst([input, make('BUTTON')], container)).toBe(input)
    expect(doc.activeElement).toBe(input)
    expect(input.select).toHaveBeenCalledOnce()
  })

  it('passes over a candidate that is not shown', () => {
    const { doc, make } = setup()
    const hidden = make('INPUT', false)
    const button = make('BUTTON')
    expect(focusFirst([hidden, button], make('DIV'))).toBe(button)
    expect(doc.activeElement).toBe(button)
    expect(button.select).not.toHaveBeenCalled()
  })

  it('focuses the dialog itself when nothing takes the focus', () => {
    const { doc, make } = setup()
    const container = make('DIV')
    expect(focusFirst([make('INPUT', false)], container)).toBe(container)
    expect(doc.activeElement).toBe(container)
  })
})

describe('the dialog wiring', () => {
  const dialog = read('../dialog.tsx')

  it('runs a dialog\'s own onOpenAutoFocus first and skips the "?" only when it did not choose', () => {
    expect(dialog).toContain('onOpenAutoFocus?.(event)')
    expect(dialog).toContain('if (!event.defaultPrevented) focusPastHelpTrigger(event)')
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
  function element(tagName: string, attributes: Record<string, string> = {}, props: Props = {}) {
    return {
      tagName,
      ...props,
      getAttribute: (name: string) => attributes[name] ?? null,
      hasAttribute: (name: string) => name in attributes,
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
    expect(press(element('A'), { metaKey: true }).submitted).toBe(false)
  })

  it('ignores a key from outside the dialog that reached it through React (a nested dialog, a portaled list)', () => {
    expect(press(textField(), {}, { insideDialog: false })).toEqual({ submitted: false, prevented: false })
    expect(press(textField(), { metaKey: true }, { insideDialog: false }).submitted).toBe(false)
  })
})

describe('the five everyday dialogs take Enter', () => {
  it.each([
    ['CorrectMetadataDialog', '../../bookkeeping/CorrectMetadataDialog.tsx', 'onKeyDown={(e) => submitOnEnter(e, handleSubmit, hasChange && !isSubmitting)}', '<Button onClick={handleSubmit} disabled={!hasChange || isSubmitting}>'],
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

  it('the date field and the comboboxes without a combobox role are marked', () => {
    expect(read('../input.tsx')).toContain('data-date-field=""')
    expect(read('../../bookkeeping/AccountCombobox.tsx')).toContain("'data-combobox': ''")
    expect(read('../../dimensions/DimensionCombobox.tsx')).toContain('data-combobox=""')
  })
})
