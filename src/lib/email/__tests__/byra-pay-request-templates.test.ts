import { describe, expect, it } from 'vitest'
import {
  generateByraPayRequestEmailHtml,
  generateByraPayRequestEmailSubject,
  generateByraPayRequestEmailText,
  type ByraPayRequestEmailData,
} from '../byra-pay-request-templates'

const DATA: ByraPayRequestEmailData = {
  companyName: 'Bageriet <AB>',
  byraName: 'Byrån AB',
  requester: 'Anna Andersson',
  testEndLabel: '31 dec. 2026',
  firstChargeLabel: '31 dec. 2026',
  billingUrl: 'https://byran.accounted.se/settings/billing',
  reminder: false,
  appName: 'Byråportalen',
}

describe('byrå pay request mail', () => {
  it('says who asks, until when the byrå covers the company, and where the plan is started', () => {
    const text = generateByraPayRequestEmailText(DATA)
    expect(text).toContain('Anna Andersson på Byrån AB ber Bageriet <AB> att betala sitt eget abonnemang i Byråportalen.')
    expect(text).toContain('Byråns testperiod slutar 31 dec. 2026.')
    expect(text).toContain('Startar ni före dess sker den första dragningen tidigast 31 dec. 2026.')
    expect(text).toContain('Inställningar > Abonnemang')
    expect(text).toContain('Starta abonnemanget: https://byran.accounted.se/settings/billing')
  })

  it('says the company is on the free plan when no test runs', () => {
    const text = generateByraPayRequestEmailText({ ...DATA, testEndLabel: null, firstChargeLabel: null })
    expect(text).toContain('Utan abonnemang ligger bolaget på gratisplanen')
    expect(text).not.toContain('testperiod')
  })

  it('names a second ask a reminder', () => {
    expect(generateByraPayRequestEmailSubject(DATA)).toBe('Starta abonnemanget för Bageriet <AB>')
    expect(generateByraPayRequestEmailSubject({ ...DATA, reminder: true })).toBe('Påminnelse: starta abonnemanget för Bageriet <AB>')
  })

  it('escapes the names in the HTML and carries the link in clear text', () => {
    const html = generateByraPayRequestEmailHtml(DATA)
    expect(html).toContain('Bageriet &lt;AB&gt;')
    expect(html).not.toContain('Bageriet <AB>')
    expect(html).toContain('href="https://byran.accounted.se/settings/billing"')
    expect(html).toContain('Länken går till:')
  })
})
