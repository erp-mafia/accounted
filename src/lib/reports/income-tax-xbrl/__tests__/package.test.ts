import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { IncomeTaxXbrlRefusedError } from '../ink2-xbrl'
import { buildIncomeTaxPackage, INCOME_TAX_PACKAGE_MAX_CHARACTERS } from '../package'

const XBRL = '<?xml version="1.0" encoding="UTF-8"?>\n<xbrli:xbrl xmlns:xbrli="http://www.xbrl.org/2003/instance"><!-- Räkenskapsår, överskott --></xbrli:xbrl>\n'

async function entries(base64: string): Promise<JSZip> {
  return JSZip.loadAsync(Buffer.from(base64, 'base64'))
}

describe('buildIncomeTaxPackage', () => {
  it('zips an INK2 as ink2/reports/ink2.xbrl: "reports" in lower case inside a main folder', async () => {
    const zip = await entries((await buildIncomeTaxPackage({ form: 'INK2', xbrl: XBRL })).base64)
    expect(Object.keys(zip.files)).toEqual(['ink2/', 'ink2/reports/', 'ink2/reports/ink2.xbrl'])
    expect(zip.files['ink2/'].dir).toBe(true)
    expect(zip.files['ink2/reports/'].dir).toBe(true)
  })

  it('zips an INK3 the same way, as ink3/reports/ink3.xbrl', async () => {
    const zip = await entries((await buildIncomeTaxPackage({ form: 'INK3', xbrl: XBRL })).base64)
    expect(Object.keys(zip.files)).toEqual(['ink3/', 'ink3/reports/', 'ink3/reports/ink3.xbrl'])
  })

  it('keeps the instance as its UTF-8 bytes', async () => {
    const zip = await entries((await buildIncomeTaxPackage({ form: 'INK2', xbrl: XBRL })).base64)
    const bytes = await zip.files['ink2/reports/ink2.xbrl'].async('uint8array')
    expect(Buffer.from(bytes)).toEqual(Buffer.from(XBRL, 'utf8'))
    expect(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).toBe(XBRL)
  })

  it('answers the zip as base64 and its size in bytes', async () => {
    const { base64, byteLength } = await buildIncomeTaxPackage({ form: 'INK2', xbrl: XBRL })
    expect(base64).toMatch(/^[A-Za-z0-9+/]+=*$/)
    const zip = Buffer.from(base64, 'base64')
    expect(zip.byteLength).toBe(byteLength)
    expect(zip.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
  })

  it('gives the same bytes for the same instance, so a hash of the package says whether it is still today\'s', async () => {
    const first = await buildIncomeTaxPackage({ form: 'INK2', xbrl: XBRL })
    const second = await buildIncomeTaxPackage({ form: 'INK2', xbrl: XBRL })
    expect(second.base64).toBe(first.base64)
    const other = await buildIncomeTaxPackage({ form: 'INK2', xbrl: XBRL.replace('överskott', 'underskott') })
    expect(other.base64).not.toBe(first.base64)
  })

  it("packages Skatteverket's own INK2 example unchanged, far below the limit", async () => {
    const example = readFileSync(
      join(process.cwd(), 'docs', 'reference', 'inkomstdeklaration', 'exempel', 'exempel-1-ink2-2024-09-12_rev20251119.xbrl'),
      'utf8',
    )
    const { base64 } = await buildIncomeTaxPackage({ form: 'INK2', xbrl: example })
    expect(await (await entries(base64)).files['ink2/reports/ink2.xbrl'].async('string')).toBe(example)
    expect(base64.length).toBeLessThan(INCOME_TAX_PACKAGE_MAX_CHARACTERS / 100)
  })

  it("refuses a package above Skatteverket's 1 048 546 characters, and takes one below", async () => {
    // Random text barely compresses, so its zip outgrows the limit.
    const large = randomBytes(800_000).toString('base64')
    const refusal = buildIncomeTaxPackage({ form: 'INK2', xbrl: large })
    await expect(refusal).rejects.toThrow(IncomeTaxXbrlRefusedError)
    await expect(refusal).rejects.toThrow(/och Skatteverket tar emot högst 1048546 tecken \(1 MB\) i eget utrymme\.$/)
    const small = await buildIncomeTaxPackage({ form: 'INK2', xbrl: randomBytes(300_000).toString('base64') })
    expect(small.base64.length).toBeLessThanOrEqual(INCOME_TAX_PACKAGE_MAX_CHARACTERS)
  })

  it('refuses an empty instance and a form the API does not take from Accounted', async () => {
    await expect(buildIncomeTaxPackage({ form: 'INK2', xbrl: '  ' })).rejects.toThrow('No XBRL instance to package')
    await expect(buildIncomeTaxPackage({ form: 'INK4' as 'INK2', xbrl: XBRL })).rejects.toThrow('No deklarationspaket for the form INK4')
  })
})
