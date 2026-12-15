/**
 * A refused Kivra connect is answered under the row, with BankID there when
 * that is what is missing, in "Lägg till brevlåda" and on Kopplingar. The
 * onboarding step draws the same row without it. Components are not rendered
 * in this suite (vitest runs in `node`), so the wiring is pinned on the
 * component source.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (file: string) => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8')
const dialog = read('inkorg/AddMailboxDialog.tsx')

describe('a refused Kivra connect', () => {
  it('stays under the row in the dialog and on Kopplingar', () => {
    expect(dialog).toContain('<MailboxList refusalInRow />')
    expect(read('settings/sections/ConnectionsSettingsContent.tsx')).toMatch(/<KivraRow [^\n]*\brefusalInRow \/>/)
  })

  it('is left as it was in the onboarding step', () => {
    expect(read('onboarding/books/steps/DocsStep.tsx')).not.toContain('refusalInRow')
    expect(dialog.match(/refusalInRow = false/g)).toHaveLength(2)
  })

  it('links BankID to the signed-in account, and repeats the connect without opening a tab of its own', () => {
    expect(dialog).toContain('<BankIdAuth mode="link"')
    expect(dialog).toContain('void connect({ afterBankId: true })')
    expect(dialog).toContain("afterBankId ? null : window.open('', '_blank')")
  })
})
