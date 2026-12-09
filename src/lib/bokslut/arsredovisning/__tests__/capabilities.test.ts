import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { getAnnualReportCapabilities } from '../capabilities'

afterEach(() => {
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

const SWITCHED = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

const eligible = {
  k2_eligible: true,
  digital_filing_eligible: true,
  digital_issues: [],
  size_classification: 'smaller' as const,
  k2_relief_rule: 'eligible' as const,
  issues: [],
}

describe('getAnnualReportCapabilities', () => {
  it('keeps direct filing closed unless the release gate is explicit', () => {
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', '')
    const result = getAnnualReportCapabilities('aktiebolag', 'k2', eligible)
    expect(result.paper.enabled).toBe(true)
    expect(result.ixbrl_preview.enabled).toBe(true)
    expect(result.connected_filing.enabled).toBe(false)
  })

  it('opens connected filing only when release and eligibility gates pass', () => {
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    const result = getAnnualReportCapabilities('aktiebolag', 'k2', eligible)
    expect(result.connected_filing.enabled).toBe(true)
  })

  it('offers no K3 iXBRL document or filing while the K3 flag is off', () => {
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
    const result = getAnnualReportCapabilities('aktiebolag', 'k3', eligible)
    expect(result.ixbrl_preview.enabled).toBe(false)
    expect(result.ixbrl_preview.reason).toMatch(/K3/)
    expect(result.connected_filing.enabled).toBe(false)
    expect(result.connected_filing.reason).toMatch(/K3/)
  })

  it('keeps the K3 iXBRL preview closed when only the iXBRL flag is on: the K3 report is still a granskningsutkast', () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    const result = getAnnualReportCapabilities('aktiebolag', 'k3', eligible)
    expect(result.ixbrl_preview.enabled).toBe(false)
    expect(result.connected_filing.enabled).toBe(false)
  })

  it('opens the K3 iXBRL preview behind the K3 flag, filing still behind the release gate', () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', '')
    const closed = getAnnualReportCapabilities('aktiebolag', 'k3', eligible)
    expect(closed.ixbrl_preview.enabled).toBe(true)
    expect(closed.connected_filing.enabled).toBe(false)
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    expect(getAnnualReportCapabilities('aktiebolag', 'k3', eligible).connected_filing.enabled).toBe(true)
  })

  it('does not present the current K3 draft as paper-filing ready', () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
    const result = getAnnualReportCapabilities('aktiebolag', 'k3')
    expect(result.paper.enabled).toBe(false)
    expect(result.paper.reason).toMatch(/granskningsutkast/i)
  })

  it('offers K3 on paper once K3 is released, but not iXBRL', () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    const result = getAnnualReportCapabilities('aktiebolag', 'k3', eligible)
    expect(result.paper.enabled).toBe(true)
    expect(result.paper.reason).toBeNull()
    expect(result.ixbrl_preview.enabled).toBe(false)
  })

  it.each(['ekonomisk_forening', 'bostadsrattsforening'] as const)(
    'keeps K3 off paper for %s, whose K3 document is not finished, flag or not',
    (entityType) => {
      vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
      const result = getAnnualReportCapabilities(entityType, 'k3', eligible)
      expect(result.paper.enabled).toBe(false)
      expect(result.paper.reason).toMatch(/företagsformen/)
    },
  )

  // The form gate: the document model is AB-shaped, so a form whose profile
  // does not prepare an årsredovisning gets no PDF and no iXBRL, whatever
  // the framework or eligibility says.
  it.each(['ideell_forening', 'enskild_firma'] as const)(
    'offers neither paper nor iXBRL for %s',
    (entityType) => {
      vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
      const result = getAnnualReportCapabilities(entityType, 'k2', eligible)
      expect(result.paper.enabled).toBe(false)
      expect(result.paper.reason).toMatch(/företagsformen/)
      expect(result.ixbrl_preview.enabled).toBe(false)
      expect(result.ixbrl_preview.reason).toMatch(/företagsformen/)
      expect(result.connected_filing.enabled).toBe(false)
      expect(result.connected_filing.reason).toMatch(/företagsformen/)
    },
  )

  it('treats an unknown form as not prepared, never as an aktiebolag', () => {
    const result = getAnnualReportCapabilities('handelsbolag', 'k2', eligible)
    expect(result.paper.enabled).toBe(false)
    expect(result.ixbrl_preview.enabled).toBe(false)
  })
})

describe('getAnnualReportCapabilities with the company K3 switch', () => {
  function flagsOff() {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
  }

  it('offers the switched-on company its K3 report on paper and its K3 iXBRL document, with both K3 flags off', () => {
    flagsOff()
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', SWITCHED)
    const result = getAnnualReportCapabilities('aktiebolag', 'k3', eligible, SWITCHED)
    expect(result.paper).toEqual({ enabled: true, delivery: 'post', reason: null })
    expect(result.ixbrl_preview).toEqual({ enabled: true, reason: null })
  })

  it('does the same for a company switched on in company_features', () => {
    flagsOff()
    setCompanyFeatureRows([{ company_id: SWITCHED, feature_key: 'k3_arsredovisning' }])
    const result = getAnnualReportCapabilities('aktiebolag', 'k3', eligible, SWITCHED)
    expect(result.paper.enabled).toBe(true)
    expect(result.ixbrl_preview.enabled).toBe(true)
  })

  it('never opens direct filing of K3 for the switched-on company while the K3 flags are off, release gate or not', () => {
    flagsOff()
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', SWITCHED)
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    const result = getAnnualReportCapabilities('aktiebolag', 'k3', eligible, SWITCHED)
    expect(result.ixbrl_preview.enabled).toBe(true)
    expect(result.connected_filing.enabled).toBe(false)
    expect(result.connected_filing.release_gate_open).toBe(true)
    expect(result.connected_filing.reason).toBe('Direktinlämning av K3-årsredovisningar är ännu inte öppnad.')
  })

  it('opens direct filing of K3 for it only once the K3 flags and the release gate are on, as for every company', () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', SWITCHED)
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    expect(getAnnualReportCapabilities('aktiebolag', 'k3', eligible, SWITCHED).connected_filing.enabled).toBe(true)
    expect(getAnnualReportCapabilities('aktiebolag', 'k3', eligible, OTHER).connected_filing.enabled).toBe(true)
  })

  it('leaves every other company as it is today', () => {
    flagsOff()
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', SWITCHED)
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    for (const companyId of [OTHER, null]) {
      expect(getAnnualReportCapabilities('aktiebolag', 'k3', eligible, companyId)).toEqual(
        getAnnualReportCapabilities('aktiebolag', 'k3', eligible),
      )
      const result = getAnnualReportCapabilities('aktiebolag', 'k3', eligible, companyId)
      expect(result.paper.enabled).toBe(false)
      expect(result.ixbrl_preview.enabled).toBe(false)
    }
  })

  it('keeps a switched-on förening\'s K3 document off paper and without iXBRL: the switch opens only what the K3 document covers', () => {
    flagsOff()
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', SWITCHED)
    for (const entityType of ['ekonomisk_forening', 'bostadsrattsforening'] as const) {
      const result = getAnnualReportCapabilities(entityType, 'k3', eligible, SWITCHED)
      expect(result.paper.enabled).toBe(false)
      expect(result.paper.reason).toMatch(/företagsformen/)
      expect(result.ixbrl_preview.enabled).toBe(false)
    }
  })

  it('changes nothing for K2, switched on or not', () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', SWITCHED)
    for (const gate of ['', 'true']) {
      vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', gate)
      expect(getAnnualReportCapabilities('aktiebolag', 'k2', eligible, SWITCHED)).toEqual(
        getAnnualReportCapabilities('aktiebolag', 'k2', eligible),
      )
    }
  })
})
