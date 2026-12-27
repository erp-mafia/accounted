import { describe, expect, it } from 'vitest'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { parseOpeningBalanceFile } from '../parser'

/**
 * The opening balances wizard starts with a file: rows are added by hand only
 * in the step after it. The texts that send people there promised entry by
 * hand, and the support assistant, which reads the app's own texts, repeated
 * the promise.
 */
describe.each([
  ['sv', sv],
  ['en', en],
])('texts about the opening balances wizard (%s)', (_locale, messages) => {
  it('no text that sends people to the wizard promises entry without a file', () => {
    const texts = [
      messages.import.preview_step.imbalance_fix,
      messages.import.preview_step.manual_opening_balances,
      messages.settings_bookkeeping.ib_review_file_unbalanced,
      messages.settings_bookkeeping.ib_review_file_missing,
    ]
    for (const text of texts) expect(text).not.toMatch(/för hand|manuellt|by hand|manually/i)
  })

  it('the sheet the upload step says is enough is read into a row to go on from', async () => {
    const headings = ['Konto', 'Saldo']
    for (const heading of headings) expect(messages.import.ob_upload_description).toContain(heading)

    const file = new TextEncoder().encode(`${headings.join(';')}\n1930;1000\n`)
    const result = await parseOpeningBalanceFile(file.buffer as ArrayBuffer, 'start.csv')

    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({ account_number: '1930', debit_amount: 1000, is_valid: true })
    // Below 0.8 the wizard asks which column is which instead of opening the rows.
    expect(result.detected_columns.confidence).toBeGreaterThanOrEqual(0.8)
  })

  it('says that the balance must not be 0, since such a row is not read', async () => {
    expect(messages.import.ob_upload_description).toMatch(/\((inte|not) 0\)/)

    for (const row of ['1930;', '1930;0']) {
      const file = new TextEncoder().encode(`Konto;Saldo\n${row}\n`)
      const result = await parseOpeningBalanceFile(file.buffer as ArrayBuffer, 'start.csv')
      expect(result.rows).toHaveLength(0)
    }
  })
})
