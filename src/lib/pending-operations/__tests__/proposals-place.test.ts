/**
 * Every text that sends a person to approve a proposal names a row their menu
 * has. The queue was renamed (Rutin, Att godkänna) and then moved into the
 * Inkorg for the companies with the decision inbox, and the texts kept the old
 * row: the user looked for one that is not in their menu. The place is checked
 * against the menu itself and its own labels, so the next move fails here.
 */
import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import { NAV_V3_AREAS, areaItems } from '@/components/dashboard/nav-v3'
import { passesNavGates, type NavGateContext } from '@/lib/navigation/nav-gates'
import { getStructuredError } from '@/lib/errors/get-structured-error'
import { codedRefusal } from '@/lib/errors/refusal'
import { ANSLUT_CLAUDE_MD } from '@/lib/docs/content/anslut-claude'
import { CONNECT_CLAUDE_MD } from '@/lib/docs/content/connect-claude'
import { PROPOSALS_PLACE, PROPOSALS_PLACE_EN, PROPOSALS_PLACE_SV } from '../proposals-place'

type Messages = { nav: Record<string, string>; att_gora_list: Record<string, string> }

const todo = NAV_V3_AREAS.find((area) => area.id === 'todo')!

/** The menu path to the proposals, read from the menu as the company has it. */
function menuPath(messages: Messages, decisionInboxEnabled: boolean): string {
  const ctx = {
    entityType: 'aktiebolag',
    surface: { hidden: [], notForLegalForm: [] },
    bookingScreenEnabled: true,
    companyQuestionsEnabled: true,
    decisionInboxEnabled,
    capabilities: ['ai'],
    hiddenNavHrefs: new Set<string>(),
  } as unknown as NavGateContext
  const rows = areaItems(todo).filter((row) => passesNavGates(row, ctx))
  const inbox = rows.find((row) => row.requiresDecisionInbox)
  const queue = rows.find((row) => row.href === '/pending')
  // One of the two, never both: the texts name each for the menu that has it.
  expect([!!inbox, !!queue]).toEqual([decisionInboxEnabled, !decisionInboxEnabled])
  const area = messages.nav[todo.labelKey]
  return inbox
    ? `${area} › ${messages.nav[inbox.labelKey]} › ${messages.att_gora_list.group_godkann}`
    : `${area} › ${messages.nav[queue!.labelKey]}`
}

describe('where a person approves proposals, as texts name it', () => {
  it.each([
    ['agents', PROPOSALS_PLACE, sv],
    ['Swedish', PROPOSALS_PLACE_SV, sv],
    ['English', PROPOSALS_PLACE_EN, en],
  ])('%s: names the row of the menu with the Inkorg and of the menu without it', (_who, place, messages) => {
    expect(place.startsWith(`${menuPath(messages as unknown as Messages, true)} (`)).toBe(true)
    expect(place).toContain(`(${menuPath(messages as unknown as Messages, false)} `)
  })

  it('is what a connection without approve is told', () => {
    const refused = getStructuredError(codedRefusal('INSUFFICIENT_SCOPE', 'Insufficient scope'), { attemptedScope: 'pending_operations:approve' })
    expect(refused.remediation?.description).toContain(PROPOSALS_PLACE)
  })

  it('is what the guides to connecting Claude say', () => {
    expect(ANSLUT_CLAUDE_MD).toContain(PROPOSALS_PLACE_SV)
    expect(CONNECT_CLAUDE_MD).toContain(PROPOSALS_PLACE_EN)
  })

  // The plugin is plain markdown and cannot import the constant.
  it.each(['README.md', 'CONNECTORS.md', 'skills/bookkeep/SKILL.md', 'skills/payroll/SKILL.md'])('is what the Claude plugin says: %s', (file) => {
    const text = fs.readFileSync(path.resolve(process.cwd(), 'packages/claude-plugin', file), 'utf8')
    expect(text).toContain(PROPOSALS_PLACE)
    expect(text).not.toContain('Rutin')
  })
})
