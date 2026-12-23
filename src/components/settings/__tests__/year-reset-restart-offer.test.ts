/**
 * The year reset dialog of a year with retained import history. Such a year is
 * never reset, and the dialog said, whatever the company, that its owner can
 * archive the company and start in a new workspace, with a button there. Past
 * the self-service window that restart is closed, so the dialog sent the owner
 * to a refusal. What applies is MigrationRestartOffer's to say, as at every
 * other door that redoes an import; the node environment cannot open a dialog,
 * so its wiring is read here.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const dialog = readFileSync(join(process.cwd(), 'src/components/settings/FiscalYearResetDialog.tsx'), 'utf8')

describe('the year reset dialog, when imported records keep the year', () => {
  it('leaves whether the company can start over to the shared offer', () => {
    expect(dialog).toContain("import { MigrationRestartOffer } from '@/components/import/MigrationRestartOffer'")
    expect(dialog).toContain('{retainedHistory && <MigrationRestartOffer />}')
  })

  it('has no way of its own to the restart', () => {
    expect(dialog).not.toContain('/settings/company')
  })

  it.each([
    ['sv', sv, /arkivera|börja om|omstart|nytt arbetsutrymme/i],
    ['en', en, /archive|start over|restart|new workspace/i],
  ] as const)('promises no restart in its own texts (%s)', (_locale, messages, promise) => {
    const texts = messages.settings_bookkeeping
    expect(texts.fy_reset_blocker_retained_import).not.toMatch(promise)
    expect(texts.fy_reset_retained_description).not.toMatch(promise)
  })
})
