/**
 * SIE sets no length for a dimension's or an object's name. The registry holds
 * 80 and 120 characters (the CHECKs on dimensions.name and
 * dimension_values.name), and one longer name stopped the whole import when
 * the registry rows were written. The name is cut, and the preview says so.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseSIEFile, validateSIEFile } from '../sie-parser'
import { collectSIEDimensionUsage } from '../sie-dimensions'
import { REGISTRY_NAME_MAX } from '../sie-object-balances'

const file = (...rows: string[]) => [
  '#FLAGGA 0', '#SIETYP 4', '#FNAMN "Testbolaget"', '#RAR 0 20260101 20261231',
  '#KONTO 1930 "Bank"', '#KONTO 3001 "Försäljning"', ...rows,
  '#VER A 1 20260201 "Försäljning"', '{', '#TRANS 1930 {} 100.00', '#TRANS 3001 {6 "P1"} -100.00', '}',
].join('\n')
/** What the import writes to the registry, and what the preview says. */
const read = (...rows: string[]) => {
  const parsed = parseSIEFile(file(...rows))
  const { dims, values } = collectSIEDimensionUsage(parsed)
  return { dims, values, warnings: validateSIEFile(parsed).warnings.filter((w) => w.includes('Namnet på')), valid: validateSIEFile(parsed).valid }
}

describe('a dimension or object name longer than the registry holds', () => {
  it('cuts an object name at 120 characters and says which one', () => {
    const { values, warnings, valid } = read('#DIM 6 "Projekt"', `#OBJEKT 6 "P1" "${'å'.repeat(121)}"`)
    expect(values.get('6 P1')).toEqual({ sieDimNo: 6, code: 'P1', name: 'å'.repeat(120) })
    expect(valid).toBe(true)
    expect(warnings).toEqual([expect.stringContaining(
      `Namnet på objekt P1 i dimension 6 är 121 tecken långt, och högst 120 får plats. Det kortas till "${'å'.repeat(120)}". Koden och beloppen påverkas inte.`,
    )])
  })

  it.each([['#DIM 20', ''], ['#UNDERDIM 20', ' 6']])('cuts the name of a %s row at 80 characters', (start, end) => {
    const { dims, warnings } = read('#DIM 6 "Projekt"', `${start} "${'b'.repeat(81)}"${end}`)
    expect(dims.get(20)?.name).toBe('b'.repeat(80))
    expect(warnings).toEqual([expect.stringContaining('Namnet på dimension 20 är 81 tecken långt, och högst 80 får plats.')])
  })

  it('leaves a name of exactly the longest length alone', () => {
    const { dims, values, warnings } = read(`#DIM 20 "${'b'.repeat(80)}"`, `#OBJEKT 6 "P1" "${'c'.repeat(120)}"`)
    expect([dims.get(20)?.name.length, values.get('6 P1')?.name.length, warnings]).toEqual([80, 120, []])
  })

  it('counts characters as the database does, and never splits one', () => {
    expect(read(`#OBJEKT 6 "P1" "${'😀'.repeat(120)}"`).warnings).toEqual([])
    expect(read(`#OBJEKT 6 "P1" "${'😀'.repeat(121)}"`).values.get('6 P1')?.name).toBe('😀'.repeat(120))
  })

  it('holds the limits the database has', () => {
    const dir = path.resolve(process.cwd(), 'supabase/migrations')
    const sql = readFileSync(path.join(dir, readdirSync(dir).find((name) => name.endsWith('_dimensions_substrate.sql'))!), 'utf8')
    expect([...sql.matchAll(/char_length\(name\) BETWEEN 1 AND (\d+)/g)].map((m) => Number(m[1])))
      .toEqual([REGISTRY_NAME_MAX.dimension, REGISTRY_NAME_MAX.value])
  })
})
