/**
 * The årsredovisning workflow skill (lib/agent-skills/workflows/arsredovisning.ts):
 * loadable by its slug, every tool it names exists, its steps run from the
 * closed year to the filing, and the year-end skill hands over to it.
 */
import { describe, expect, it } from 'vitest'
import { tools } from '../server'
import { ALL_OPERATIONS } from '@/lib/operations/registry'
import { findSkill } from '../skills'
import { arsredovisningSkill } from '@/lib/agent-skills/workflows/arsredovisning'
import { yearEndCloseSkill } from '@/lib/agent-skills/workflows/year-end-close'

describe('arsredovisning skill', () => {
  it('loads by its slug, for an aktiebolag', async () => {
    expect((await findSkill('arsredovisning'))?.slug).toBe('arsredovisning')
    expect(arsredovisningSkill.applicability).toEqual({ entity_type: 'AB' })
  })

  it('names only tools that exist', () => {
    // The served tools, and the operations served once their rollout is on
    // (the stämma and dividend doors open with Bolaget, BOLAGET_COMPANY_IDS).
    const known = new Set([...tools.map((t) => t.name), ...ALL_OPERATIONS.flatMap((op) => (op.mcp ? [op.mcp.name] : []))])
    const named = new Set(arsredovisningSkill.body.match(/gnubok_[a-z0-9_]+/g) ?? [])
    expect(named.size).toBeGreaterThan(20)
    for (const name of named) expect(known.has(name), name).toBe(true)
  })

  it('runs its steps in order, from the closed year to the filing and INK2', () => {
    const body = arsredovisningSkill.body
    const headings = [...body.matchAll(/^## Step (\d+):/gm)].map((match) => Number(match[1]))
    expect(headings).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    const at = (heading: string) => body.indexOf(heading)
    expect(at('## Step 4: Lock the version')).toBeLessThan(at('## Step 5: The board signs'))
    expect(at('## Step 6: The årsstämma')).toBeLessThan(at('## Step 9: File with Bolagsverket'))
  })

  it('leaves the BankID acts to the people who own them', () => {
    const body = arsredovisningSkill.body
    expect(body).toContain('**Each signer signs with BankID through their own link.** No tool signs for anyone.')
    expect(body).toContain('a styrelseledamot or the VD signs the fastställelseintyg')
    expect(body).toContain('**They sign the fastställelseintyg there with BankID.**')
    expect(body).toContain('never ask for a personnummer')
  })

  it('is where the year-end skill sends everything after the close', () => {
    expect(yearEndCloseSkill.body).toContain('the `arsredovisning` skill')
  })
})
