/**
 * A refused Kivra connect is answered under the row, with BankID there when
 * that is what is missing, on Källor's Kivra tile (Inställningar and Att
 * göra, and the Inkorg's first-visit card, which draw the same tile). The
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
  it('stays under the tile on Källor, the one place Kivra is connected from settings', () => {
    expect(read('kallor/source-tiles.tsx')).toMatch(/<KivraRow [^\n]*\brefusalInRow\b[^\n]*\/>/)
    // Kopplingar names Källor in one row instead of repeating its rows.
    expect(read('settings/sections/ConnectionsSettingsContent.tsx')).not.toContain('<KivraRow')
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

  it('says whose BankID it has to be before the button that starts it', () => {
    const said = dialog.indexOf("t('kivra_bankid_own_account')")
    expect(said).toBeGreaterThan(-1)
    expect(dialog.indexOf('<BankIdAuth mode="link"')).toBeGreaterThan(said)
  })

  it('keeps "Kontrollera igen" on a waiting row: only the button that connects gives way to BankID', () => {
    const waiting = dialog.slice(dialog.indexOf("if (view.receive === 'pending') {\n    return (\n      <Row door=\"kivra\""))
    const given = waiting.slice(waiting.indexOf('{bankIdFirst ? null : ('), waiting.indexOf('        )}\n'))
    expect(given).toContain("t('kivra_open')")
    expect(given).not.toContain("t('kivra_check')")
    expect(waiting).toContain("t('kivra_check')")
  })
})
