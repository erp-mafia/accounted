import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

const extensions = vi.hoisted(() => new Set<string>())
vi.mock('@/lib/extensions/_generated/enabled-extensions', () => ({ ENABLED_EXTENSION_IDS: extensions }))

import { digitalFilingLines } from '../digital-filing'

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
  vi.stubEnv('BOLAGSVERKET_FILING_ENABLED', 'true')
  extensions.clear()
  extensions.add('bolagsverket')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('digitalFilingLines', () => {
  it('says the digital filing is open for an aktiebolag, and which page texts not to repeat', () => {
    const lines = digitalFilingLines('aktiebolag')
    expect(lines).toContain('är öppen i Accounted')
    expect(lines).toContain('enligt K2')
    // K3 has flags of its own: the assistant does not claim either way.
    expect(lines).toContain('Gäller frågan K3: säg att du inte kan se')
    expect(lines).toContain('Säg aldrig att den inte är aktiverad')
    // A filing that fails is a fault for a person, not a sign that filing is closed.
    expect(lines).toContain('offer_human_support')
  })

  it('says nothing while the release gate is closed: the page texts are right then', () => {
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'false')
    expect(digitalFilingLines('aktiebolag')).toBeNull()
  })

  it('says nothing while the server refuses filings, though the page shows the section', () => {
    vi.stubEnv('BOLAGSVERKET_FILING_ENABLED', 'false')
    expect(digitalFilingLines('aktiebolag')).toBeNull()
  })

  it('says nothing in an installation without the bolagsverket extension', () => {
    extensions.clear()
    expect(digitalFilingLines('aktiebolag')).toBeNull()
  })

  it('says nothing for a form that Accounted does not file digitally', () => {
    expect(digitalFilingLines('enskild_firma')).toBeNull()
    expect(digitalFilingLines('ekonomisk_forening')).toBeNull()
  })

  it('names the button as the filing page labels it', () => {
    expect(digitalFilingLines('aktiebolag')).toContain(`"${sv.digital_filing.submit_check_and_send}"`)
    expect(digitalFilingLines('aktiebolag')).toContain(`"${en.digital_filing.submit_check_and_send}"`)
  })
})

describe('the one-page årsredovisning', () => {
  // It said that Accounted's own filing stays closed right above the open
  // filing, and the assistant read it as how things stand.
  it('has no text of its own that says the digital filing is closed', () => {
    const texts = [...Object.values(sv.annualReportStudio), ...Object.values(en.annualReportStudio)].filter(
      (text): text is string => typeof text === 'string',
    )
    expect(texts.filter((text) => /direktinlämning förblir stängd|direct filing stays closed/i.test(text))).toEqual([])
  })
})
