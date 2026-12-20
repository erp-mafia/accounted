/**
 * Connecting a new Gmail mailbox can turn on automatic reading of it, so the
 * press that opens Google's consent screen first opens a dialog that says what
 * is read (use-gmail-connect.tsx, GmailConnectDialog.tsx). Components are not
 * rendered in this suite (vitest runs in `node`), so the wiring is pinned on
 * the source.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const SRC = path.resolve(__dirname, '../../../..')
const read = (file: string) => fs.readFileSync(path.join(SRC, file), 'utf8')

function sources(dir: string): string[] {
  return fs.readdirSync(path.join(SRC, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(rel)
    return /\.tsx?$/.test(entry.name) ? [rel] : []
  })
}

const hook = read('components/extensions/general/use-gmail-connect.tsx')
const dialog = read('components/extensions/general/GmailConnectDialog.tsx')
const tiles = read('components/kallor/MailboxTiles.tsx')
const firstRun = read('components/kallor/KallorFirstRun.tsx')
const line = read('components/inkorg/GmailConnectLine.tsx')

describe('starting a Gmail connection', () => {
  it('asks Google for its screen in one place only', () => {
    const callers = [...sources('components'), ...sources('app')].filter((file) => read(file).includes('requestMailConnect('))
    expect(callers.sort()).toEqual(
      ['components/extensions/general/mail-connections.ts', 'components/extensions/general/use-gmail-connect.tsx'].sort(),
    )
  })

  it('opens the dialog before Google for every press that may connect a new mailbox', () => {
    // Koppla Gmail and Lägg till brevlåda on Källor, the callback notice's try again, the Inkorg's two offers.
    expect(tiles).toContain('onClick={gmail.ask}')
    expect(tiles).toContain('onClick: gmail.ask')
    expect(firstRun).toContain('onClick={gmail.ask}')
    expect(line).toContain('onClick={gmail.ask}')
    // A mailbox that stopped keeps its reading choice: straight back to Google, on its tile and in its dialog.
    expect(tiles).toContain('onClick={gmail.reconnect}')
    expect(tiles.match(/gmail\.reconnect/g)).toHaveLength(1)
  })

  it('goes to Google only from the dialog, and keeps it open while the URL is on its way', () => {
    expect(hook).toContain('onContinue={() => void proceed()}')
    // Drawn by the shared connect dialog, which holds itself open while busy.
    expect(dialog).toContain('<ConnectDialog')
    expect(dialog).toContain('busy={connecting}')
    expect(read('components/connect/ConnectDialog.tsx')).toContain('if (!busy) onOpenChange(next)')
  })

  it('claims automatic reading only where connecting turns it on', () => {
    const auto = dialog.slice(dialog.indexOf('automatic\n    ? ['), dialog.indexOf('    : ['))
    expect(auto).toContain("t('connect_line_auto')")
    expect(auto).toContain("t('connect_dialog_auto_looks')")
    const search = dialog.slice(dialog.indexOf('    : ['), dialog.indexOf('  // Trying again'))
    expect(search).not.toMatch(/_auto/)
    expect(tiles).toContain("line={automatic ? tMail('connect_line_auto') :")
  })

  it('stills the picture under reduced motion', () => {
    const css = read('components/connect/ConnectPicture.module.css')
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.traveler,\s*\.landing \{\s*animation: none;/)
    // Gmail's picture: its mark, a receipt, Inkommande.
    expect(dialog).toContain("traveler: 'receipt'")
    expect(dialog).toContain("place: t('connect_dialog_to')")
  })

  it('has every text of the dialog in Swedish and English', () => {
    const keys = [...dialog.matchAll(/\bt\('([a-z_]+)'/g)].map((m) => m[1]!)
    expect(keys.length).toBeGreaterThan(8)
    for (const key of keys) {
      expect((sv.mail as Record<string, string>)[key], key).toBeTruthy()
      expect((en.mail as Record<string, string>)[key], key).toBeTruthy()
    }
  })
})
