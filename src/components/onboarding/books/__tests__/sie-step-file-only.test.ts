import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTranslator } from 'next-intl'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { SIE_FIRST_PROVIDERS } from '@/lib/onboarding-books/reducer'

/**
 * The SIE step of a system that takes no new connections. It is no SIE-first
 * system either (Visma, Bokio): nothing is fetched from it after the file, so
 * the step neither says so nor offers a login there.
 */

const uploadSv = createTranslator({ locale: 'sv', messages: sv, namespace: 'import.sie_upload' })
const uploadEn = createTranslator({ locale: 'en', messages: en, namespace: 'import.sie_upload' })
const stepSource = readFileSync(join(__dirname, '..', 'steps', 'SieStep.tsx'), 'utf8')

describe('SIE step, a system that takes no new connections', () => {
  it('says why it is a file, and promises nothing after it, in both locales', () => {
    expect(uploadSv('file_only', { provider: 'Björn Lundén' })).toBe(
      'Det går inte att ansluta Björn Lundén direkt just nu. Ta ut bokföringen därifrån som SIE 4-fil, en per räkenskapsår, och ladda upp filerna här.',
    )
    expect(uploadEn('file_only', { provider: 'Björn Lundén' })).toBe(
      'Björn Lundén cannot be connected directly right now. Export the bookkeeping from there as SIE 4 files, one per fiscal year, and upload the files here.',
    )
    expect(stepSource).toContain("tExport('file_only', { provider: provName ?? '' })")
  })

  it('says where the file is, in each of the two programs Björn Lundén has', () => {
    expect(uploadSv('help_bl_administration')).toBe('BL Administration: Arkiv → Export → SIE (bokföring)')
    expect(uploadSv('help_lundify')).toBe('Lundify: Inställningar → Export')
    expect(stepSource).toMatch(/state\.provider === 'bjornlunden' \? \([\s\S]{0,120}tExport\('help_bl_administration'\)[\s\S]{0,60}tExport\('help_lundify'\)/)
  })

  it('offers no login after the file: that is for the SIE-first systems alone', () => {
    expect(stepSource).toMatch(/const sieFirst = SIE_FIRST_PROVIDERS\.has\(state\.provider \?\? ''\)\n/)
    expect(stepSource).toContain("setReg(sieFirst ? 'card' : 'skipped')")
    expect(SIE_FIRST_PROVIDERS.has('bjornlunden')).toBe(false)
  })
})
