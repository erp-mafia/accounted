/**
 * Proof that the identity-in-tests guard finds a personnummer,
 * samordningsnummer or IBAN that passes its check digits, leaves numbers that
 * fail them and the published test identities alone, and scans only test,
 * fixture and seed files. Every valid number here is built at runtime, so this
 * file writes none out. Fixture repositories live in an OS temp directory the
 * test creates and deletes.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { luhnCheckDigit } from '@/lib/bankgiro/luhn'
import {
  findIdentitiesInTests,
  findIdentitiesInText,
  isScannedPath,
  loadIdentityChecks,
  TEST_IDENTITIES,
} from '../identity-in-tests.mjs'

type Checks = Awaited<ReturnType<typeof loadIdentityChecks>>
let checks: Checks
beforeAll(async () => {
  checks = await loadIdentityChecks()
})

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

function repoWith(files: Record<string, string | Buffer>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-in-tests-'))
  tempDirs.push(root)
  for (const [rel, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), source)
  }
  return root
}

/** YYMMDD plus a three-digit serial, then its Luhn check digit (or a wrong one). */
function personnummer10(yymmdd: string, serial: string, wrong = false): string {
  const digit = luhnCheckDigit(yymmdd + serial)
  return `${yymmdd}${serial}${wrong ? (digit + 1) % 10 : digit}`
}

/** A Swedish IBAN for a BBAN, with the check digits that make it pass (or fail) mod 97. */
function iban(bban: string, wrong = false): string {
  for (let cd = 2; cd <= 98; cd++) {
    const candidate = `SE${String(cd).padStart(2, '0')}${bban}`
    if (checks.isIban(candidate)) return wrong ? `SE${String(cd === 98 ? 2 : cd + 1).padStart(2, '0')}${bban}` : candidate
  }
  throw new Error('no check digits found')
}

const grouped = (compact: string) => compact.replace(/(.{4})(?=.)/g, '$1 ')
const officialPersonnummer = [...TEST_IDENTITIES.keys()].find((k) => /^\d{12}$/.test(k))!
const officialIban = [...TEST_IDENTITIES.keys()].find((k) => /^[A-Z]{2}/.test(k))!

describe('identity-in-tests: personnummer', () => {
  it('finds a valid personnummer in every written form', () => {
    const ten = personnummer10('900101', '123')
    // A plus marks a person over 100: 25 reads as 1925, a year the validator accepts.
    const centenarian = personnummer10('250101', '123')
    const text = [
      `personnummer: '19${ten}',`,
      `personnummer: '19${ten.slice(0, 6)}-${ten.slice(6)}',`,
      `personnummer: '${ten.slice(0, 6)}-${ten.slice(6)}',`,
      `personnummer: '${ten}',`,
      `personnummer: '${centenarian.slice(0, 6)}+${centenarian.slice(6)}',`,
    ].join('\n')
    expect(findIdentitiesInText(text, checks)).toEqual([1, 2, 3, 4, 5].map((line) => expect.objectContaining({ kind: 'personnummer', line })))
  })

  it('finds a valid samordningsnummer (day + 60)', () => {
    const ten = personnummer10('900161', '123')
    expect(findIdentitiesInText(`id: '19${ten}'`, checks)).toEqual([expect.objectContaining({ kind: 'personnummer', line: 1 })])
  })

  it('ignores a number whose check digit is wrong', () => {
    const ten = personnummer10('900101', '123', true)
    expect(findIdentitiesInText(`'19${ten}' '${ten.slice(0, 6)}-${ten.slice(6)}'`, checks)).toEqual([])
  })

  it('ignores a Luhn-valid number with no calendar date: an org number, month 13, day 32', () => {
    const text = [personnummer10('556036', '079'), personnummer10('901301', '123'), personnummer10('900132', '123')]
      .map((n) => `'${n}'`)
      .join(' ')
    expect(findIdentitiesInText(text, checks)).toEqual([])
  })

  it('ignores digits that run on into a longer number', () => {
    const ten = personnummer10('900101', '123')
    expect(findIdentitiesInText(`'1${ten}' '${ten}12345'`, checks)).toEqual([])
  })

  it('ignores a published test identity in its 12- and 10-digit forms', () => {
    const ten = officialPersonnummer.slice(2)
    const text = `'${officialPersonnummer}' '${ten.slice(0, 6)}-${ten.slice(6)}'`
    expect(findIdentitiesInText(text, checks)).toEqual([])
    expect(findIdentitiesInText(text, checks, new Map())).toHaveLength(2)
  })
})

describe('identity-in-tests: IBAN', () => {
  const bban = '12345678901234567890'

  it('finds a valid IBAN, compact and in groups of four', () => {
    const valid = iban(bban)
    const text = `iban: '${valid}',\nshown: '${grouped(valid)} SEK',`
    expect(findIdentitiesInText(text, checks)).toEqual([
      expect.objectContaining({ kind: 'IBAN', line: 1, value: valid }),
      expect.objectContaining({ kind: 'IBAN', line: 2, value: grouped(valid) }),
    ])
  })

  it('ignores an IBAN that fails mod 97', () => {
    const invalid = iban(bban, true)
    expect(findIdentitiesInText(`'${invalid}' '${grouped(invalid)}'`, checks)).toEqual([])
  })

  it('ignores a registry example IBAN', () => {
    expect(findIdentitiesInText(`'${officialIban}' '${grouped(officialIban)}'`, checks)).toEqual([])
  })
})

describe('identity-in-tests: TEST_IDENTITIES', () => {
  it('holds only numbers the checks accept, each with its source', () => {
    for (const [value, source] of TEST_IDENTITIES) {
      const valid = /^\d{12}$/.test(value) ? checks.personnummer12(value) === value : checks.isIban(value)
      expect(valid, value).toBe(true)
      expect(source.length, value).toBeGreaterThan(0)
    }
  })
})

describe('identity-in-tests: scope', () => {
  it('scans tests, fixtures and seeds, nothing else', () => {
    for (const rel of [
      'tests/sim/answer-key.json',
      'src/lib/x/__tests__/helpers.ts',
      'src/lib/x/y.test.ts',
      'src/components/x/y.test.tsx',
      'src/lib/import/__tests__/fixtures/file.se',
      'packages/p/fixtures/data.csv',
      'supabase/seed.sql',
      'supabase/seed-demo.sql',
    ]) {
      expect(isScannedPath(rel), rel).toBe(true)
    }
    for (const rel of ['src/lib/x/y.ts', 'supabase/migrations/001_seed.sql', 'scripts/checks/identity-in-tests.mjs', 'docs/x.md']) {
      expect(isScannedPath(rel), rel).toBe(false)
    }
  })

  it('reports file and line in scanned files only, and skips binary files', () => {
    const line = `const pnr = '19${personnummer10('900101', '123')}'\n`
    const root = repoWith({
      'src/lib/x/__tests__/y.test.ts': `// header\n${line}`,
      'supabase/seed.sql': `insert into x values ('${iban('12345678901234567890')}');\n`,
      'src/lib/x/y.ts': line,
      'tests/fixtures/scan.pdf': Buffer.concat([Buffer.from(line), Buffer.from([0])]),
    })
    expect(findIdentitiesInTests(root, checks)).toEqual([
      { file: 'src/lib/x/__tests__/y.test.ts', line: 2, kind: 'personnummer' },
      { file: 'supabase/seed.sql', line: 1, kind: 'IBAN' },
    ])
  })
})
