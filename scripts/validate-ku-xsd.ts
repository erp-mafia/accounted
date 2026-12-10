/**
 * Validate the KU31 and KU20 files the product writes against Skatteverket's
 * own schema: Kontrolluppgifter, the version KU31_SCHEMA_LOCATION names.
 *
 * Usage:
 *   npm run validate:ku-xsd                          # sample files from the product's builders
 *   npm run validate:ku-xsd -- path/to/ku31.xml ...  # files downloaded from Kapital or Ägarskatt
 *
 * The schema is fetched from xmls.skatteverket.se on every run, with the
 * files it imports, into a temporary folder: the files are Skatteverket's
 * and are not kept in the repository. xmllint does the validation; it ships
 * with macOS, and on Debian or Ubuntu it is in libxml2-utils.
 *
 * Two broken copies must fail, so a schema that accepts everything cannot
 * pass for a valid file: the first sample with öre in an amount (the
 * whole-krona type refuses it) and a borttag whose field 205 is no yes/no.
 *
 * Run it when the schema version changes (KU31_SCHEMA_VERSION) or when the
 * builders in src/lib/bolaget/capital/ku31-xml.ts or
 * src/lib/bolaget/owner-tax/ku20-xml.ts change. Skatteverket's test service
 * for kontrolluppgifter files is the check after this one.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  buildKu31Xml,
  KU31_INCOME_YEAR,
  KU31_SCHEMA_LOCATION,
  luhnValid,
  type Ku31FileInput,
} from '@/lib/bolaget/capital/ku31-xml'
import { buildKu20Xml, type Ku20FileInput } from '@/lib/bolaget/owner-tax/ku20-xml'

/** The schema file is the second half of xsi:schemaLocation; fetched over https. */
function schemaUrl(): URL {
  const location = KU31_SCHEMA_LOCATION.trim().split(/\s+/)[1]
  if (!location) throw new Error('KU31_SCHEMA_LOCATION names no schema file')
  const url = new URL(location)
  url.protocol = 'https:'
  return url
}

/**
 * Fetch a schema and every file it imports or includes, mirrored under
 * `root` by host and path so the relative schemaLocations resolve. Returns
 * the local path of `url`.
 */
async function fetchSchema(url: URL, root: string, seen = new Set<string>()): Promise<string> {
  const local = path.join(root, url.host, url.pathname)
  if (seen.has(url.href)) return local
  seen.add(url.href)
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url.href}: HTTP ${res.status}`)
  const text = await res.text()
  mkdirSync(path.dirname(local), { recursive: true })
  writeFileSync(local, text)
  for (const m of text.matchAll(/<xs:(?:import|include)\b[^>]*\bschemaLocation="([^"]+)"/g)) {
    await fetchSchema(new URL(m[1]!, url), root, seen)
  }
  return local
}

/** xmllint exits 0 and prints "<file> validates" when the file holds; the errors otherwise. */
function validate(schema: string, file: string): { ok: boolean; errors: string[] } {
  try {
    execFileSync('xmllint', ['--noout', '--schema', schema, file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { ok: true, errors: [] }
  } catch (err) {
    const e = err as { code?: string; stderr?: string }
    if (e.code === 'ENOENT') throw new Error('xmllint was not found: it ships with macOS; on Debian or Ubuntu install libxml2-utils')
    const lines = (e.stderr ?? String(err)).split('\n').filter((line) => /validity error|fails to validate|parser error/.test(line))
    return { ok: false, errors: lines }
  }
}

/** Append the Luhn check digit to nine digits (fictional numbers, as in the unit tests). */
function withCheck(nine: string): string {
  for (let d = 0; d <= 9; d += 1) if (luhnValid(`${nine}${d}`)) return `${nine}${d}`
  throw new Error('no check digit')
}

const ORG = withCheck('556000000')
const PERSON_1 = `19${withCheck('800101123')}`
const PERSON_2 = `19${withCheck('750615234')}`
const SAMORDNING = `19${withCheck('900171456')}` // day 11 + 60

const COMMON = {
  income_year: KU31_INCOME_YEAR,
  payer_org_number: ORG,
  payer_name: 'Exempel AB',
  contact: { name: 'Anna Ek', phone: '+46701234567', email: 'anna@exempel.se' },
  created_at: `${KU31_INCOME_YEAR + 1}-01-10T09:30:00`,
  program_name: 'Accounted',
}

const KU31_SAMPLES: Record<string, Ku31FileInput> = {
  'ku31-famansforetag': {
    ...COMMON,
    share_name: 'Aktier i Exempel AB',
    famansforetag: true,
    recipients: [
      { specification_number: 1, identity: PERSON_1, first_name: 'Anna', last_name: 'Ek', street: null, postal_code: null, city: null, amount: 200_000 },
      { specification_number: 2, identity: PERSON_2, first_name: null, last_name: null, street: null, postal_code: null, city: null, amount: 0 },
    ],
  },
  'ku31-samordningsnummer': {
    ...COMMON,
    payer_name: 'Ek & Söner <AB>',
    share_name: "Aktier i Ek & Söner 'B'",
    famansforetag: false,
    recipients: [
      {
        specification_number: 9_999_999_999,
        identity: SAMORDNING,
        first_name: 'Åsa',
        last_name: 'Öberg',
        street: 'Storgatan 1 lgh 1102',
        postal_code: '123 45',
        city: 'Göteborg',
        amount: 9_999_999_999,
      },
    ],
  },
  // A kontrolluppgift filed earlier and no longer valid is withdrawn first (field 205), then the file reports the rest.
  'ku31-borttag': {
    ...COMMON,
    share_name: 'Aktier i Exempel AB',
    famansforetag: true,
    recipients: [{ specification_number: 2, identity: PERSON_2, first_name: 'Bo', last_name: 'Ek', street: null, postal_code: null, city: null, amount: 50_000 }],
    withdrawals: [{ identity: PERSON_1, specification_number: 1 }],
  },
  // Every dividend of the year cancelled after a file: borttag only.
  'ku31-borttag-only': {
    ...COMMON,
    share_name: 'Aktier i Exempel AB',
    famansforetag: true,
    recipients: [],
    withdrawals: [
      { identity: PERSON_1, specification_number: 1 },
      { identity: SAMORDNING, specification_number: 3 },
    ],
  },
}

const KU20_SAMPLES: Record<string, Ku20FileInput> = {
  'ku20-ranta': {
    ...COMMON,
    recipients: [
      { specification_number: 1, identity: PERSON_1, first_name: 'Anna', last_name: 'Ek', street: null, postal_code: null, city: null, interest: 12_345, tax_withheld: 3_704, delagare: true },
      { specification_number: 2, identity: SAMORDNING, first_name: 'Åsa', last_name: 'Öberg', street: 'Storgatan 1', postal_code: '12345', city: 'Göteborg', interest: 500, tax_withheld: 0, delagare: false },
    ],
  },
  'ku20-borttag': {
    ...COMMON,
    recipients: [{ specification_number: 2, identity: PERSON_2, first_name: 'Bo', last_name: 'Ek', street: null, postal_code: null, city: null, interest: 1_000, tax_withheld: 300, delagare: true }],
    withdrawals: [{ identity: PERSON_1, specification_number: 1 }],
  },
}

function writeSamples(dir: string): string[] {
  const files: string[] = []
  for (const [name, input] of Object.entries(KU31_SAMPLES)) {
    files.push(path.join(dir, `${name}.xml`))
    writeFileSync(files.at(-1)!, buildKu31Xml(input))
  }
  for (const [name, input] of Object.entries(KU20_SAMPLES)) {
    files.push(path.join(dir, `${name}.xml`))
    writeFileSync(files.at(-1)!, buildKu20Xml(input))
  }
  return files
}

async function main(): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'ku-xsd-'))
  const url = schemaUrl()
  const schema = await fetchSchema(url, path.join(dir, 'schema'))
  console.log(`Schema: ${url.href}`)

  const args = process.argv.slice(2)
  const files = args.length > 0 ? args.map((arg) => path.resolve(arg)) : writeSamples(dir)
  let failed = 0
  for (const file of files) {
    const result = validate(schema, file)
    console.log(`${result.ok ? 'valid  ' : 'INVALID'} ${args.length > 0 ? file : path.basename(file)}`)
    if (!result.ok) {
      failed += 1
      for (const line of result.errors) console.log(`  ${line.replace(`${file}:`, 'line ')}`)
    }
  }

  const brokenCopies: Array<{ name: string; sample: string; pattern: RegExp; replacement: string; what: string }> = [
    { name: 'broken-amount.xml', sample: buildKu31Xml(KU31_SAMPLES['ku31-famansforetag']!), pattern: /(faltkod="574">)(\d+)/, replacement: '$1$2.50', what: 'a copy with öre in the amount' },
    { name: 'broken-borttag.xml', sample: buildKu31Xml(KU31_SAMPLES['ku31-borttag']!), pattern: /(faltkod="205">)1/, replacement: '$12', what: 'a borttag whose field 205 is no yes/no' },
  ]
  for (const copy of brokenCopies) {
    const brokenXml = copy.sample.replace(copy.pattern, copy.replacement)
    if (brokenXml === copy.sample) throw new Error(`the broken copy ${copy.name} did not change: its field was not found`)
    const broken = path.join(dir, copy.name)
    writeFileSync(broken, brokenXml)
    if (validate(schema, broken).ok) {
      console.log(`INVALID check: the schema accepted ${copy.what}, so it is not being enforced`)
      failed += 1
    } else {
      console.log(`refused as expected: ${copy.what}`)
    }
  }

  process.exit(failed > 0 ? 1 : 0)
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
