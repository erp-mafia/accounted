/**
 * 20261228113000_counterparty_templates_keep_the_whole_name.sql on real
 * Postgres: a template saved under a name that lost a legal form's letters
 * next to å, ä, ö or é gets the key normalize_counterparty_key computes, and
 * is still found under the old one. Every other template is left as it was.
 *
 * The migration runs as it stands, in a transaction that is rolled back.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { normalizeCounterpartyName } from '@/lib/bookkeeping/counterparty-templates'
import { seedCompany } from './fixtures'
import { getClient } from './setup'

const REPAIR = readFileSync(resolve(__dirname, '../../supabase/migrations/20261228113000_counterparty_templates_keep_the_whole_name.sql'), 'utf8')

type Template = { name: string; aliases: string[]; occurrences?: number }

/** The company's templates after the repair, run `times` times. */
async function repaired(templates: Template[], times = 1): Promise<Array<Required<Template>>> {
  const { companyId, userId } = await seedCompany()
  const client = await getClient()
  try {
    await client.query('BEGIN')
    for (const t of templates) {
      await client.query(
        `INSERT INTO public.categorization_templates
           (company_id, user_id, counterparty_name, counterparty_aliases, debit_account, credit_account, occurrence_count, source)
         VALUES ($1, $2, $3, $4, '4010', '1930', $5, 'sie_import')`,
        [companyId, userId, t.name, t.aliases, t.occurrences ?? 1],
      )
    }
    for (let i = 0; i < times; i++) await client.query(REPAIR)
    const { rows } = await client.query<Required<Template>>(
      `SELECT counterparty_name AS name, counterparty_aliases AS aliases, occurrence_count AS occurrences
         FROM public.categorization_templates WHERE company_id = $1 ORDER BY counterparty_name COLLATE "C"`,
      [companyId],
    )
    return rows
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
}

describe('templates saved under a cut name', () => {
  it('get the key both sides compute now, and keep the cut one as an alias', async () => {
    const after = await repaired([
      { name: 'ängens gård', aliases: ['Ekängens Gård AB', 'EKÄNGENS GÅRD'], occurrences: 160 },
      { name: 'äldraföreningen', aliases: ['Föräldraföreningen'] },
    ])
    expect(after).toEqual([
      { name: 'ekängens gård', aliases: ['Ekängens Gård AB', 'EKÄNGENS GÅRD', 'ängens gård'], occurrences: 160 },
      { name: 'föräldraföreningen', aliases: ['Föräldraföreningen', 'äldraföreningen'], occurrences: 1 },
    ])
    for (const template of after) expect(normalizeCounterpartyName(template.aliases[0]!)).toBe(template.name)
  })

  it('are changed once: a second run finds nothing', async () => {
    const templates = [{ name: 'ängens gård', aliases: ['Ekängens Gård AB', 'ängens gård'] }]
    const once = await repaired(templates)
    expect(once).toEqual([{ name: 'ekängens gård', aliases: ['Ekängens Gård AB', 'ängens gård'], occurrences: 1 }])
    expect(await repaired(templates, 2)).toEqual(once)
  })
})

describe('left as they were', () => {
  it.each<[string, Template[]]>([
    ['a name a person gave', [{ name: 'gården', aliases: ['Ekängens Gård AB', 'ängens gård'] }]],
    ['a whole name', [{ name: 'ekängens gård', aliases: ['Ekängens Gård AB'] }]],
    ['a legal form that is a word of its own', [{ name: 'telia', aliases: ['Telia AB'] }]],
    [
      'a cut name whose company has the whole one too',
      [
        { name: 'ekängens gård', aliases: ['Ekängens Gård'] },
        { name: 'ängens gård', aliases: ['Ekängens Gård AB'] },
      ],
    ],
  ])('%s', async (_name, templates) => {
    expect(await repaired(templates)).toEqual(templates.map((t) => ({ ...t, occurrences: 1 })))
  })
})
