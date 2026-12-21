import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Every reminder and collection setting has one home: Försäljning →
 * Påminnelser och inkasso. The reminder schedule (the turn-on sheet and the
 * three reminder days) moved there from Utskick, still only while reminder
 * sending exists (REMINDERS_SENDING_ENABLED), and it renders whatever the
 * collections provider answers, so a company without inkasso still has it.
 */

const SECTIONS = join(__dirname, '..', 'sections')
const read = (file: string) => readFileSync(join(SECTIONS, file), 'utf8')

describe('the reminder settings have one home', () => {
  it('render under Påminnelser och inkasso, once', () => {
    const page = read('CollectionsSettingsContent.tsx')
    expect(page.match(/<InvoiceReminderSettingsForm\b/g)).toHaveLength(1)
    expect(page.match(/<TurnOnRemindersSheet\b/g)).toHaveLength(1)
  })

  it('no longer render under Utskick', () => {
    const page = read('SendingSettingsContent.tsx')
    expect(page).not.toMatch(/InvoiceReminderSettingsForm|TurnOnRemindersSheet|reminder_days_level/)
  })

  it('stay behind the reminder-sending switch and outside the collections answer', () => {
    const page = read('CollectionsSettingsContent.tsx')
    const main = page.slice(page.indexOf('export function CollectionsSettingsContent'), page.indexOf('function ReminderScheduleSettings'))
    // Rendered by the page itself, after the loading, failed and body branches: not inside CollectionsSettingsBody.
    expect(main).toContain('{REMINDERS_SENDING_ENABLED && <ReminderScheduleSettings />}')
    expect(main.indexOf('<CollectionsSettingsBody')).toBeLessThan(main.indexOf('<ReminderScheduleSettings />'))
    const body = page.slice(page.indexOf('function CollectionsSettingsBody'))
    expect(body).not.toContain('ReminderScheduleSettings')
  })
})
