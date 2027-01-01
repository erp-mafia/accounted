/**
 * An approval in the assistant's card that went through with something left to
 * look at (UnfinishedInChat): said on the card, as Att godkänna says it in a
 * toast. The card showed only "Godkänt".
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import { DUPLICATE_CHECK_FAILED_WARNING } from '@/lib/transactions/duplicate-check-warning'
import { UnfinishedInChat } from '../unfinished-in-chat'

const said = (data: unknown, locale: 'sv' | 'en' = 'sv') =>
  visibleText(renderInLocale(createElement(UnfinishedInChat, { data }), locale)).join(' ')

describe('an approval in the chat that left something to look at', () => {
  it("says that the duplicate check could not be made, once and in the reader's language", () => {
    const data = { journal_entry_id: 'je-1', warnings: [DUPLICATE_CHECK_FAILED_WARNING, DUPLICATE_CHECK_FAILED_WARNING] }
    expect(said(data)).toBe(DUPLICATE_CHECK_FAILED_WARNING.message_sv)
    expect(said(data, 'en')).toBe(DUPLICATE_CHECK_FAILED_WARNING.message_en)
  })

  it('is silent when nothing is left, and for a warning the card showed before the approval', () => {
    expect(said(null)).toBe('')
    expect(said({ journal_entry_id: 'je-1' })).toBe('')
    expect(said({ warnings: [{ code: 'SI_BANK_PAYMENT_CHECK_FAILED', message_sv: 'sv', message_en: 'en' }] })).toBe('')
  })

  it('stands in the approved card, fed with the answer of the approval', () => {
    const card = fs.readFileSync(path.resolve(__dirname, '../ApprovalCard.tsx'), 'utf8')
    const approved = card.slice(card.indexOf("if (state === 'committed')"), card.indexOf("if (state === 'rejected')"))
    expect(approved).toContain('<UnfinishedInChat data={commitResult} />')
  })
})
