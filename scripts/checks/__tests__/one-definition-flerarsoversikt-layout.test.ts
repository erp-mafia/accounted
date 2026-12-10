/**
 * The guard for the flerårsöversikt's layout catches a renderer that walks
 * the report's years itself or writes a figure heading again, and leaves the
 * renderers that take the table from flerarsoversiktTable alone.
 */
import { describe, expect, it } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/flerarsoversikt-layout.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('one-definition: flerarsoversikt-layout', () => {
  it.each([
    // The PDF templates and the one-page screen, before the table had a home.
    '        {data.forvaltningsberattelse.flerarsoversikt.map((row) => (',
    '  {fb.flerarsoversikt.map((row) => <tr key={row.year} />)}',
    "          <Text style={styles.colAmount}>Resultat e.fin.poster</Text>",
    "          <Text style={styles.colAmount}>Soliditet (%)</Text>",
    "        'Soliditet (%)',",
  ])('flags a table laid out by hand: %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    // The table from its home, and the data model's own transforms.
    '  const table = flerarsoversiktTable(rows)',
    '      {table.rows.map((row) => (',
    '  for (const row of [...pdfData.forvaltningsberattelse.flerarsoversikt].reverse()) {',
    '  const currentOverview = report.forvaltningsberattelse.flerarsoversikt.find(',
    "  // Soliditet as the flerårsöversikt states it (build-data.ts), not worked out again here.",
    "    { key: 'solidity', label: t('overview.solidity') },",
  ])('leaves alone: %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
