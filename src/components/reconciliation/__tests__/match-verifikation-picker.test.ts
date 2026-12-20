/**
 * "Matcha mot befintlig verifikation" lists every verifikat near the bank row,
 * so one can be picked by hand. One that no match rule picked comes with
 * confidence 0, and was labelled "Svag träff": an outgoing 12 000 kr was
 * called a match for an incoming 500 kr.
 */
import { createElement } from 'react'
import { describe, expect, it } from 'vitest'
import { tryReconcileTransaction } from '@/lib/reconciliation/bank-reconciliation'
import { makeTransaction } from '@/tests/helpers'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { MatchVerifikationPicker, type UnlinkedGLLine } from '../MatchVerifikationPicker'

const bankRow = makeTransaction({ date: '2026-03-18', amount: 500, currency: 'SEK', reference: null })

function verifikat(number: number, entryDate: string, debit: number, credit: number): UnlinkedGLLine {
  return {
    line_id: `line-${number}`,
    journal_entry_id: `entry-${number}`,
    debit_amount: debit,
    credit_amount: credit,
    line_description: null,
    entry_date: entryDate,
    voucher_number: number,
    voucher_series: 'A',
    entry_description: `Verifikat ${number}`,
    source_type: 'import',
  }
}

/** What the list shows, with each verifikat scored as the candidates endpoint scores it. */
function listed(line: UnlinkedGLLine): string[] {
  const confidence = tryReconcileTransaction(bankRow, [line])?.confidence ?? 0
  return visibleText(
    renderInLocale(
      createElement(MatchVerifikationPicker, {
        glLines: [{ ...line, confidence }],
        selectedIds: [],
        onToggle: () => {},
      }),
      'sv',
    ),
  )
}

describe('MatchVerifikationPicker', () => {
  it('lists a verifikat no match rule picked without calling it a match', () => {
    const shown = listed(verifikat(9, '2026-04-04', 0, 12000))
    expect(shown).toContain('A9')
    expect(shown.filter((text) => /träff/i.test(text))).toEqual([])
  })

  it('names the strength of a verifikat a match rule picked', () => {
    // The exact amount two days off, and the exact amount five days off.
    expect(listed(verifikat(7, '2026-03-16', 500, 0))).toContain('Stark träff')
    expect(listed(verifikat(8, '2026-03-13', 500, 0))).toContain('Trolig träff')
  })

  it('cuts no description, in the list or on a picked verifikat', () => {
    const line = verifikat(7, '2026-03-16', 500, 0)
    const html = renderInLocale(
      createElement(MatchVerifikationPicker, {
        glLines: [line],
        selectedIds: [line.journal_entry_id],
        onToggle: () => {},
      }),
      'sv',
    )
    expect(visibleText(html).filter((text) => text === 'Verifikat 7')).toHaveLength(2)
    expect(html).not.toMatch(/truncate|line-clamp|text-ellipsis/)
  })
})
