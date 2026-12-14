import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const PAGE = read('../page.tsx')
const MESSAGES = {
  sv: JSON.parse(read('../../../../../messages/sv.json')).invoice_detail,
  en: JSON.parse(read('../../../../../messages/en.json')).invoice_detail,
}

/**
 * "Granska & skapa" on a draft opens the dialog that shows the number and
 * creates the invoice. Its button carried the same words as the page's, so
 * it read as the same step again; it says what it does instead.
 */
describe('the finalize dialog names the create', () => {
  it('opens from the page button and confirms with its own button', () => {
    expect(PAGE).toContain("{t('finalize_action')}")
    expect(PAGE).toContain(": t('finalize_dialog_confirm')}")
  })

  it.each(['sv', 'en'] as const)('says what it does, not the words of the button that opened it (%s)', (locale) => {
    const m = MESSAGES[locale]
    expect(m.finalize_dialog_confirm).not.toBe(m.finalize_action)
    expect(m.finalize_dialog_confirm).toBe(locale === 'sv' ? 'Skapa faktura' : 'Create invoice')
  })
})
