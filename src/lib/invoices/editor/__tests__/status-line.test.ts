import { describe, it, expect } from 'vitest'
import {
  pageSplitCause,
  resolveEditorStatusLine,
  type StatusLineInput,
} from '@/lib/invoices/editor/status-line'

type Step = { kind: 'ready' } | { kind: 'customer' } | { kind: 'rows_empty' }

function input(overrides: Partial<StatusLineInput<Step>> = {}): StatusLineInput<Step> {
  return {
    nextStep: { kind: 'ready' },
    missing: [],
    documentType: 'invoice',
    pageCount: 1,
    previewFailed: false,
    notes: '',
    productRowCount: 3,
    hasDeduction: false,
    ...overrides,
  }
}

describe('resolveEditorStatusLine', () => {
  it('shows nothing for a complete one-page invoice', () => {
    expect(resolveEditorStatusLine(input())).toEqual({ kind: 'none' })
  })

  it('says when the register calls the company momsregistrerad and the setting does not', () => {
    expect(resolveEditorStatusLine(input({ registryVatRegistered: true }))).toEqual({ kind: 'registry_vat_registered' })
  })

  it('puts what blocks the send and a failed preview before the register disagreement, and the disagreement before a page split', () => {
    expect(
      resolveEditorStatusLine(input({ registryVatRegistered: true, missing: ['payee'] })),
    ).toEqual({ kind: 'payee_missing' })
    expect(
      resolveEditorStatusLine(input({ registryVatRegistered: true, nextStep: { kind: 'customer' } })),
    ).toEqual({ kind: 'step', step: { kind: 'customer' } })
    // A failed refresh keeps the previous PDF on screen: that says so first.
    expect(resolveEditorStatusLine(input({ registryVatRegistered: true, previewFailed: true }))).toEqual({
      kind: 'preview_failed',
    })
    expect(resolveEditorStatusLine(input({ registryVatRegistered: true, pageCount: 2 }))).toEqual({
      kind: 'registry_vat_registered',
    })
  })

  it('names the first missing field before anything else', () => {
    expect(
      resolveEditorStatusLine(input({ nextStep: { kind: 'customer' }, missing: ['customer', 'payee'], pageCount: 2 })),
    ).toEqual({ kind: 'step', step: { kind: 'customer' } })
  })

  it('then an invoice date that would book into a locked period', () => {
    expect(
      resolveEditorStatusLine(input({ dateLock: 'closed_period', missing: ['payee'], pageCount: 2 })),
    ).toEqual({ kind: 'date_locked', lock: 'closed_period' })
    expect(
      resolveEditorStatusLine(input({ nextStep: { kind: 'customer' }, dateLock: 'company_lock' })),
    ).toEqual({ kind: 'step', step: { kind: 'customer' } })
  })

  it('then a VAT-registered seller without a VAT number', () => {
    expect(resolveEditorStatusLine(input({ sellerVatMissing: true, missing: ['payee'], pageCount: 2 }))).toEqual({
      kind: 'seller_vat_missing',
    })
    // A locked date is fixed first: it is the one the user can change here.
    expect(resolveEditorStatusLine(input({ sellerVatMissing: true, dateLock: 'company_lock' }))).toEqual({
      kind: 'date_locked',
      lock: 'company_lock',
    })
    expect(resolveEditorStatusLine(input({ sellerVatMissing: false }))).toEqual({ kind: 'none' })
  })

  it('then a missing name or address the send refuses', () => {
    const partiesMissing = { verdict: 'buyer_missing' as const, customerId: 'cust-1' }
    expect(resolveEditorStatusLine(input({ partiesMissing, missing: ['payee'], pageCount: 2 }))).toEqual({
      kind: 'parties_missing',
      verdict: 'buyer_missing',
      customerId: 'cust-1',
    })
    expect(resolveEditorStatusLine(input({ partiesMissing, sellerVatMissing: true }))).toEqual({ kind: 'seller_vat_missing' })
    expect(resolveEditorStatusLine(input({ partiesMissing: null }))).toEqual({ kind: 'none' })
  })

  it('then a faktura without payment details', () => {
    expect(resolveEditorStatusLine(input({ missing: ['payee'] }))).toEqual({ kind: 'payee_missing' })
  })

  it('does not ask a quote, proforma or följesedel for payment details', () => {
    for (const documentType of ['quote', 'proforma', 'delivery_note'] as const) {
      expect(resolveEditorStatusLine(input({ documentType, missing: ['payee'] }))).toEqual({ kind: 'none' })
    }
  })

  it('reports a failed preview refresh', () => {
    expect(resolveEditorStatusLine(input({ previewFailed: true }))).toEqual({ kind: 'preview_failed' })
  })

  it('explains a page split', () => {
    expect(resolveEditorStatusLine(input({ pageCount: 2, notes: 'x'.repeat(800) }))).toEqual({
      kind: 'split',
      pages: 2,
      cause: 'note',
    })
    expect(resolveEditorStatusLine(input({ pageCount: 3, productRowCount: 40 }))).toEqual({
      kind: 'split',
      pages: 3,
      cause: 'rows',
    })
  })

  it('is the only place the page count shows, so a split always says so', () => {
    // The pane's "1 sida" chip is gone: one page says nothing, more pages
    // say the count here even when no cause is visible, on every type.
    expect(resolveEditorStatusLine(input({ pageCount: 1 }))).toEqual({ kind: 'none' })
    expect(resolveEditorStatusLine(input({ pageCount: 2 }))).toEqual({ kind: 'split', pages: 2, cause: null })
    for (const documentType of ['quote', 'proforma', 'delivery_note'] as const) {
      expect(resolveEditorStatusLine(input({ documentType, pageCount: 2 }))).toEqual({
        kind: 'split',
        pages: 2,
        cause: null,
      })
    }
  })

  it('is quiet before the first render', () => {
    expect(resolveEditorStatusLine(input({ pageCount: null }))).toEqual({ kind: 'none' })
  })
})

describe('pageSplitCause', () => {
  it('blames a long note first (by length or by line count)', () => {
    expect(pageSplitCause({ notes: 'x'.repeat(501), productRowCount: 30, hasDeduction: true })).toBe('note')
    expect(pageSplitCause({ notes: 'a\nb\nc\nd\ne\nf\ng', productRowCount: 1, hasDeduction: false })).toBe('note')
  })

  it('then many rows, then the deduction box', () => {
    expect(pageSplitCause({ notes: 'Tack!', productRowCount: 13, hasDeduction: true })).toBe('rows')
    expect(pageSplitCause({ notes: '', productRowCount: 4, hasDeduction: true })).toBe('deduction')
  })

  it('names no cause it cannot see', () => {
    expect(pageSplitCause({ notes: '', productRowCount: 4, hasDeduction: false })).toBeNull()
  })
})
