import { describe, expect, it } from 'vitest'
import coupling from '../bas-ink3r-coupling.json'
import {
  INK3_ACCOUNT_EXTENSIONS,
  INK3R_COMPANY_COUPLED_INCOME_CODES,
  INK3R_GIFTS_AND_GRANTS,
  INK3R_SERVICE_FEES,
  ink3AccountExtension,
  ink3AccountTarget,
  ink3BasAccountTarget,
  parseAccountSpec,
} from '../account-mapping'
import { INK3_FIELD_TABLES } from '../field-table'

/**
 * Pins the INK3R account mapping to BAS's kopplingstabell
 * (bas-ink3r-coupling.json, INK3_P1_Intervall-241119.xlsx) and to
 * Skatteverket's 2026P4 field codes. When BAS publishes a new table:
 * replace the JSON, run this, fix what it names.
 */

const table = INK3_FIELD_TABLES['2026P4']

function accountsIn(spec: string): string[] {
  const { start, end } = parseAccountSpec(spec)
  const out: string[] = []
  for (let n = Number(start); n <= Number(end); n++) out.push(String(n))
  return out
}

describe('INK3R mapping follows the BAS kopplingstabell', () => {
  it('parses every account spec in the file', () => {
    expect(coupling.posts.length).toBe(44)
    for (const post of coupling.posts) for (const spec of post.accounts) expect(() => parseAccountSpec(spec)).not.toThrow()
    expect(parseAccountSpec('121x-128x')).toEqual({ start: '1210', end: '1289' })
    expect(parseAccountSpec('10xx')).toEqual({ start: '1000', end: '1099' })
    expect(parseAccountSpec('8865-8869')).toEqual({ start: '8865', end: '8869' })
  })

  it('uses only codes that are on the 2026P4 blankett, except the superseded 8665', () => {
    for (const post of coupling.posts) {
      if ('supersededBy' in post) {
        expect(post.code).toBe('8665')
        expect(table.byCode.has('8665')).toBe(false)
        for (const c of post.supersededBy as string[]) expect(table.byCode.get(c)?.ruta).toBe('6.20')
        continue
      }
      const field = table.byCode.get(post.code)
      expect(field, post.code).toBeDefined()
      expect(field!.blankett).toBe('INK3R')
      expect(field!.column === 'bokforing' || field!.ruta!.startsWith('5.'), post.code).toBe(true)
    }
  })

  it('sends every account BAS lists to that row, or nets it with the twin row BAS also lists', () => {
    const drift: string[] = []
    for (const post of coupling.posts) {
      if ('supersededBy' in post) continue
      for (const spec of post.accounts) {
        for (const account of accountsIn(spec)) {
          if (ink3AccountExtension(account)) continue
          const target = ink3AccountTarget(account)
          const ok =
            (target?.kind === 'field' && target.code === post.code)
            || (target?.kind === 'net' && (target.plusCode === post.code || target.minusCode === post.code))
          if (!ok) drift.push(`${account}: BAS ${post.code}, ours ${JSON.stringify(target)}`)
        }
      }
    }
    expect(drift).toEqual([])
  })

  it('leaves 899x to the computed result (6.20)', () => {
    for (const account of accountsIn('899x')) expect(ink3AccountTarget(account)).toEqual({ kind: 'result' })
  })
})

describe('INK3R mapping: named accounts', () => {
  it.each([
    ['1930', { kind: 'field', code: '8730' }],
    ['1630', { kind: 'field', code: '8728' }],
    ['1510', { kind: 'field', code: '8727' }],
    ['2069', { kind: 'field', code: '8735' }],
    ['2068', { kind: 'field', code: '8735' }],
    ['2440', { kind: 'field', code: '8742' }],
    ['2510', { kind: 'field', code: '8741' }],
    ['2611', { kind: 'field', code: '8743' }],
    ['2990', { kind: 'field', code: '8744' }],
    ['3010', { kind: 'field', code: '8653' }],
    ['3985', { kind: 'field', code: '8652' }],
    ['3990', { kind: 'field', code: '8654' }],
    ['4010', { kind: 'field', code: '8750' }],
    ['6991', { kind: 'field', code: '8751' }],
    ['7010', { kind: 'field', code: '8752' }],
    ['7832', { kind: 'field', code: '8753' }],
    ['7740', { kind: 'field', code: '8754' }],
    ['8012', { kind: 'net', plusCode: '8655', minusCode: '8755' }],
    ['8250', { kind: 'net', plusCode: '8656', minusCode: '8756' }],
    ['8310', { kind: 'field', code: '8657' }],
    ['8370', { kind: 'field', code: '8757' }],
    ['8410', { kind: 'field', code: '8758' }],
    ['8810', { kind: 'net', plusCode: '8659', minusCode: '8760' }],
    ['8811', { kind: 'field', code: '8760' }],
    ['8819', { kind: 'field', code: '8659' }],
    ['8820', { kind: 'field', code: '8660' }],
    ['8830', { kind: 'field', code: '8761' }],
    ['8850', { kind: 'net', plusCode: '8660', minusCode: '8761' }],
    ['8862', { kind: 'field', code: '8761' }],
    ['8866', { kind: 'field', code: '8660' }],
    ['8910', { kind: 'field', code: '8762' }],
  ])('%s', (account, target) => {
    expect(ink3AccountTarget(account)).toEqual(target)
  })

  it('maps 3901 Medlemsavgifter to 6.1 (BAS note 1), not BAS\'s 39xx row', () => {
    expect(INK3_ACCOUNT_EXTENSIONS).toEqual({ '3901': '8650' })
    expect(ink3AccountTarget('3901')).toEqual({ kind: 'field', code: '8650' })
    expect(table.byCode.get('8650')?.ruta).toBe('6.1')
    const basRow = coupling.posts.find((p) => p.accounts.some((spec) => accountsIn(spec).includes('3901')))
    expect(basRow?.code).toBe('8654')
  })

  it('maps the förening\'s gåvor och bidrag (3980-3989, 3993) to 6.3, the rest of 39xx stays on 6.5', () => {
    for (const account of [...accountsIn('3980-3989'), '3993'].filter((a) => a !== '3988')) {
      expect(ink3AccountTarget(account), account).toEqual({ kind: 'field', code: INK3R_GIFTS_AND_GRANTS })
    }
    for (const account of ['3970', '3990', '3992', '3994', '3996', '3999']) {
      expect(ink3AccountTarget(account), account).toEqual({ kind: 'field', code: '8654' })
    }
    for (const t of Object.values(INK3_FIELD_TABLES)) expect(t.byCode.get(INK3R_GIFTS_AND_GRANTS)?.ruta).toBe('6.3')
  })

  it('keeps 3988 (bidrag för personal) on BAS\'s 6.5 until it is settled whether it is a bidrag for 6.3', () => {
    expect(ink3AccountTarget('3988')).toEqual({ kind: 'field', code: '8654' })
    expect(ink3AccountExtension('3988')).toBeNull()
    // The förening that counts it as a bidrag couples it to 8652 itself.
    expect(ink3AccountTarget('3988', '8652')).toEqual({ kind: 'field', code: INK3R_GIFTS_AND_GRANTS })
  })

  it('gives BAS\'s own row apart from Accounted\'s extensions', () => {
    expect(ink3BasAccountTarget('3987')).toEqual({ kind: 'field', code: '8654' })
    expect(ink3BasAccountTarget('3901')).toEqual({ kind: 'field', code: '8654' })
    expect(ink3BasAccountTarget('3010')).toEqual({ kind: 'field', code: '8653' })
    expect(ink3BasAccountTarget('8999')).toEqual({ kind: 'result' })
    expect(ink3BasAccountTarget('123')).toBeNull()
  })

  it.each(['7700', '1200', '9999', '123'])('has no INK3R box for %s', (account) => {
    expect(ink3AccountTarget(account)).toBeNull()
  })

  it('puts every account of eget kapital on 5.12, also those BAS couples for other forms only', () => {
    for (const account of ['2000', '2010', '2013', '2019', '2050', '2081', '2083', '2088', '2091', '2097', '2098', '2099']) {
      expect(ink3AccountTarget(account), account).toEqual({ kind: 'field', code: '8735' })
      expect(ink3BasAccountTarget(account), account).toBeNull()
    }
    // BAS's own förening accounts stay BAS's.
    for (const account of ['2061', '2067', '2069', '2070', '2079']) {
      expect(ink3AccountExtension(account), account).toBeNull()
      expect(ink3BasAccountTarget(account), account).toEqual({ kind: 'field', code: '8735' })
    }
    for (const t of Object.values(INK3_FIELD_TABLES)) expect(t.byCode.get('8735')?.ruta).toBe('5.12')
  })
})

describe('INK3R mapping: the company\'s own coupling of income accounts (BAS note 1)', () => {
  it('names the bookkeeping column of 6.1-6.5 in every edition, 8651 being 6.2', () => {
    for (const t of Object.values(INK3_FIELD_TABLES)) {
      expect(INK3R_COMPANY_COUPLED_INCOME_CODES.map((c) => t.byCode.get(c)?.ruta)).toEqual(['6.1', '6.2', '6.3', '6.4', '6.5'])
      for (const c of INK3R_COMPANY_COUPLED_INCOME_CODES) expect(t.byCode.get(c)?.column).toBe('bokforing')
      expect(t.byCode.get(INK3R_SERVICE_FEES)?.ruta).toBe('6.2')
    }
  })

  it.each([
    ['3902', '8651', '8651'],
    ['3010', '8651', '8651'],
    ['3988', '8654', '8654'],
    ['3988', '8652', '8652'],
    ['3910', ' 8652 ', '8652'],
    ['3901', '8653', '8653'],
  ])('sends income account %s with SRU code %s to %s', (account, sru, code) => {
    expect(ink3AccountTarget(account, sru)).toEqual({ kind: 'field', code })
  })

  it.each([
    ['3010', '7410', '8653'],
    ['3010', '8655', '8653'],
    ['3010', '', '8653'],
    ['3010', null, '8653'],
    ['3987', '7413', '8652'],
  ])('ignores SRU code %s on %s that names no income row', (account, sru, code) => {
    expect(ink3AccountTarget(account, sru)).toEqual({ kind: 'field', code })
  })

  it('never moves an account that is not on an income row', () => {
    expect(ink3AccountTarget('5010', '8651')).toEqual(ink3AccountTarget('5010'))
    expect(ink3AccountTarget('1930', '8651')).toEqual({ kind: 'field', code: '8730' })
    expect(ink3AccountTarget('8250', '8651')).toEqual({ kind: 'net', plusCode: '8656', minusCode: '8756' })
    expect(ink3AccountTarget('8999', '8651')).toEqual({ kind: 'result' })
  })
})
