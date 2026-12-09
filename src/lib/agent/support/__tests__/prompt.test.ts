import { describe, expect, it } from 'vitest'
import { supportSystemPrompt } from '../prompt'

describe('supportSystemPrompt food rate', () => {
  // The assistant told a user who said livsmedel is 6 % that it is 12 %:
  // the window is stated whether or not the skill readers are attached.
  it.each([true, false])('states the 6 %% livsmedel window with skill tools %s', (hasSkillTools) => {
    const prompt = supportSystemPrompt({ locale: 'sv', hasLedgerTools: false, hasPageTexts: false, hasSkillTools })
    expect(prompt).toContain('har 6 % moms för försäljning från 2026-04-01 till och med 2027-12-31')
    expect(prompt).toContain('Restaurang- och cateringtjänster har 12 %')
  })
})
