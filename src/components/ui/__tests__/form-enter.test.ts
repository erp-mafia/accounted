import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { holdImplicitSubmit, type FormKeyEvent } from '../form-enter'

/**
 * Enter in a field of Registrera leverantörsfaktura submitted the form: the
 * browser presses the submit button for Enter in any one-line field, so an
 * invoice still being filled in went on to its registration.
 */
function press(over: Partial<FormKeyEvent> & { tag?: string; inside?: boolean } = {}) {
  const { tag = 'INPUT', inside = true, ...rest } = over
  const requestSubmit = vi.fn()
  const preventDefault = vi.fn()
  const event: FormKeyEvent = {
    key: 'Enter',
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    defaultPrevented: false,
    target: { tagName: tag } as unknown as EventTarget,
    currentTarget: { contains: () => inside, requestSubmit },
    preventDefault,
    ...rest,
  }
  return { event, requestSubmit, preventDefault }
}

describe('holdImplicitSubmit', () => {
  it('keeps plain Enter in a field from submitting the form', () => {
    for (const shiftKey of [false, true]) {
      const { event, requestSubmit, preventDefault } = press({ shiftKey })
      holdImplicitSubmit(event, true)
      expect(preventDefault).toHaveBeenCalledOnce()
      expect(requestSubmit).not.toHaveBeenCalled()
    }
  })

  it('submits on Ctrl or Cmd with Enter, from a textarea too', () => {
    for (const over of [{ ctrlKey: true }, { metaKey: true }, { ctrlKey: true, tag: 'TEXTAREA' }]) {
      const { event, requestSubmit, preventDefault } = press(over)
      holdImplicitSubmit(event, true)
      expect(preventDefault).toHaveBeenCalledOnce()
      expect(requestSubmit).toHaveBeenCalledOnce()
    }
  })

  it('submits nothing while the primary is off', () => {
    const { event, requestSubmit, preventDefault } = press({ ctrlKey: true })
    holdImplicitSubmit(event, false)
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(requestSubmit).not.toHaveBeenCalled()
  })

  it('leaves a button, a link and a textarea their own Enter', () => {
    for (const tag of ['BUTTON', 'A', 'TEXTAREA']) {
      const { event, preventDefault } = press({ tag })
      holdImplicitSubmit(event, true)
      expect(preventDefault).not.toHaveBeenCalled()
    }
  })

  it('leaves other keys, handled keys and keys from outside the form alone', () => {
    for (const over of [{ key: 'a' }, { defaultPrevented: true, ctrlKey: true }, { inside: false }, { inside: false, ctrlKey: true }]) {
      const { event, requestSubmit, preventDefault } = press(over)
      holdImplicitSubmit(event, true)
      expect(preventDefault).not.toHaveBeenCalled()
      expect(requestSubmit).not.toHaveBeenCalled()
    }
  })

  it('is wired to the supplier invoice form', () => {
    const form = readFileSync(join(__dirname, '../../supplier-invoices/NewSupplierInvoiceForm.tsx'), 'utf8')
    expect(form).toContain('onKeyDown={(event) => holdImplicitSubmit(event, canWrite && !isSubmitting)}')
  })
})
