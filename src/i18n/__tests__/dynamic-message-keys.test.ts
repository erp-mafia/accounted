import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import path from 'path'

vi.mock('server-only', () => ({}))

import { JournalEntrySourceTypeSchema } from '@/lib/api/schemas'
import { SOURCE_TYPES } from '@/components/bookkeeping/JournalEntryStatusBadge'

/**
 * message-keys.test.ts checks literal t('key') calls. Keys built at runtime
 * (`source_label_${type}`, `origin_${source}`, `${bank}_${suffix}`) escape it:
 * a voucher of type expense_claim showed the raw "expense_claim" because its
 * label never existed. These enumerate the dynamic families and require every
 * member in both locales.
 */

const ROOT = path.resolve(__dirname, '../..')
const load = (locale: string) => JSON.parse(fs.readFileSync(path.join(ROOT, 'messages', `${locale}.json`), 'utf8')) as Record<string, Record<string, unknown>>
const LOCALES = ['sv', 'en'] as const

function missingIn(namespace: string, keys: string[]) {
  return LOCALES.flatMap((locale) => {
    const ns = load(locale)[namespace] ?? {}
    return keys.filter((key) => typeof ns[key] !== 'string').map((key) => `${locale}: ${namespace}.${key}`)
  })
}

describe('dynamic message keys', () => {
  it('every voucher source type is listed and labelled', () => {
    const types = JournalEntrySourceTypeSchema.options as readonly string[]
    expect(types.filter((type) => !(SOURCE_TYPES as readonly string[]).includes(type))).toEqual([])
    expect(missingIn('journal_status', types.map((type) => `source_label_${type}`))).toEqual([])
  })
})
