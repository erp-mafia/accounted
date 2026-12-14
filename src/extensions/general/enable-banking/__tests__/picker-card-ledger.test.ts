import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Vitest runs in node and never renders a component, so the source shape is
 * pinned: the account picker puts an account that already is a company card
 * on the card's liability account (withCardLedgers over
 * cardLedgerOfListedAccount, both unit-tested), and the accounts save holds
 * the account to the same answer. A session reused from another company lists
 * a card a disconnect released with no ledger, and the save refuses any other.
 * The cash rows feed an effect of their own: the reset effect, which the
 * history-window probe and the suggestions follow by `accounts` alone, must
 * not run again when they arrive.
 */
const EXTENSION_DIR = path.resolve(__dirname, '..')
const PICKER = fs.readFileSync(path.join(EXTENSION_DIR, 'components', 'AccountPickerDialog.tsx'), 'utf8')
const ROUTES = fs.readFileSync(path.join(EXTENSION_DIR, 'index.ts'), 'utf8')

describe('the Enable Banking account picker and save read a company card by one rule', () => {
  it('the picker puts an account that already is a card on its liability account', () => {
    expect(PICKER).toContain('useCashAccounts()')
    expect(PICKER).toContain('setLedgerByUid((prev) => withCardLedgers(prev, accounts, connectionId, cashAccounts))')
  })

  it('only that effect follows the cash rows, so their arrival never resets the picks', () => {
    expect(PICKER.match(/\[[^\]]*cashAccounts[^\]]*\]\)/g)).toEqual(['[open, accounts, connectionId, cashAccounts])'])
  })

  it('the save holds the account to the same card', () => {
    expect(ROUTES).toContain('cardLedgerOfListedAccount(account, connection.id, cashRows)')
  })
})
