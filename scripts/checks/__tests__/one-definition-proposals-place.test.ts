/**
 * The proposals-place guard catches a menu path to the proposals written by
 * hand, under any name the queue has had, and leaves the shared text, a
 * comment and the other rows of Att göra alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/proposals-place.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('proposals-place', () => {
  it.each([
    "message: 'A person approves it under Att göra › Att godkänna.',",
    "'the user approves in the web app at /pending (Att göra > Att godkänna)'",
    'the proposals wait under Att göra › Rutin (`/pending`).',
    "'G\\\\u00f6r det under Att g\\\\u00f6ra \\\\u203a Att godk\\\\u00e4nna.'",
    "'Approve it under Att göra › Inkorg › Godkänn.'",
    "'Approve it under Att göra › Inkorg › Att godkänna.'",
    'you approve under **To do › Inbox › To approve**',
    'som du godkänner under Att göra &rsaquo; Att godkänna. Enklare saker',
    'you approve under **To do › To approve**',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'description: `The user approves it under ${PROPOSALS_PLACE}.`,',
    ' * approves under Att göra › Att godkänna, where the approval checks it again.',
    "'Källor opens under Att göra › Källor'",
    "'Öppna i Att godkänna'",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
