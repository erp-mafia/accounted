import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CURRENCY_REVALUATION_CORRECTION_OWN_FLOW } from '@/lib/bookkeeping/errors'
import { DATE_FIXED_SOURCE_TYPES } from '@/lib/core/bookkeeping/date-fixed-source-types'
import { CORRECTION_BEHIND_A_LOCK, VAT_OF_CORRECTION_BEHIND_A_LOCK } from '../correction-behind-a-lock'
import { workflowSkills } from '../workflows'

// gnubok_correct_entry books the correction of a verifikat behind a lock in
// the first open period (storno-target.ts), and its moms belongs to the
// original's VAT period (moved-correction-vat.ts). Four skills said the
// correction was refused until the user unlocked, one named the year's unlock
// tool for a month, and the Claude plugin put the moms in the current period.
const bodyOf = (slug: string) => {
  const skill = workflowSkills.find((candidate) => candidate.slug === slug)
  if (!skill) throw new Error(`no workflow skill ${slug}`)
  return skill.body
}
const pluginSkill = (name: string) =>
  readFileSync(join(__dirname, '../../../../packages/claude-plugin/skills', name, 'SKILL.md'), 'utf8')

describe('what an agent is told about a correction behind a lock', () => {
  it.each(['month-end-close', 'reconcile-month', 'kreditfaktura-process', 'quarterly-vat-review'])(
    '%s says where the correction lands and which declaration its moms belongs to',
    (slug) => {
      expect(bodyOf(slug)).toContain(CORRECTION_BEHIND_A_LOCK)
      expect(bodyOf(slug)).toContain(VAT_OF_CORRECTION_BEHIND_A_LOCK)
    },
  )

  it('no workflow says that the user must unlock before a correction', () => {
    for (const { slug, body } of workflowSkills) {
      expect(body, slug).not.toMatch(/only after the user moves the date back/)
      expect(body, slug).not.toMatch(/, a correction\) cannot be committed in a locked month/)
      expect(body, slug).not.toMatch(/If that period is locked or closed, the write is refused/)
      expect(body, slug).not.toMatch(/No MCP tool sets it/)
    }
  })

  it('a line on opening a locked month names the lock date tool, not only the unlock of a fiscal year', () => {
    for (const { slug, body } of workflowSkills) {
      for (const line of body.split('\n')) {
        if (!/locked month/i.test(line) || !line.includes('gnubok_unlock_period')) continue
        expect(line, slug).toContain('gnubok_update_bookkeeping_lock')
      }
    }
  })

  it('names every entry type whose date is fixed: a new one belongs in the text too', () => {
    expect([...DATE_FIXED_SOURCE_TYPES].sort()).toEqual(['opening_balance', 'vat_settlement', 'year_end'])
    expect(CORRECTION_BEHIND_A_LOCK).toMatch(/an opening balance, a year-end verifikat and a momsredovisning/)
  })

  // own-correction-flow.ts: the one verifikat whose date has to be opened first.
  it("names the year's currency revaluation, which is refused there until the year is closed", () => {
    expect(CORRECTION_BEHIND_A_LOCK).toContain(CURRENCY_REVALUATION_CORRECTION_OWN_FLOW)
  })

  it('the Claude plugin puts the moms in the original period, and never locks a fiscal year for a month', () => {
    const vat = pluginSkill('vat')
    expect(vat).not.toMatch(/the correction goes in the current one/)
    expect(vat).toMatch(/its moms still belongs to the original verifikat's VAT period/)
    expect(pluginSkill('month-close')).toMatch(
      /Never use `accounted_lock_period` or `accounted_close_period` for a month/,
    )
  })
})
