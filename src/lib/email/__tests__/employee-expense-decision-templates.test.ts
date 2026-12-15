import { describe, expect, it } from 'vitest'
import {
  generateEmployeeExpenseDecisionEmailHtml,
  generateEmployeeExpenseDecisionEmailSubject,
  generateEmployeeExpenseDecisionEmailText,
} from '../employee-expense-decision-templates'

const approved = {
  companyName: 'Bolaget & Co AB',
  decision: 'approved' as const,
  what: 'Taxi Stockholm',
  amount: 459,
  note: null,
  pageUrl: 'https://app.accounted.se/anstalld',
  appName: 'Accounted',
}
const rejected = { ...approved, decision: 'rejected' as const, note: 'Kvittot går inte att läsa.' }

describe('employee expense decision mail', () => {
  it('says the expense is approved, which one, and that the employer pays it out, with no day promised', () => {
    expect(generateEmployeeExpenseDecisionEmailSubject(approved)).toBe('Bolaget & Co AB har godkänt ditt utlägg')
    const text = generateEmployeeExpenseDecisionEmailText(approved)
    expect(text).toContain('Bolaget & Co AB har godkänt ditt utlägg: Taxi Stockholm, 459')
    expect(text).toContain('Det betalas ut av Bolaget & Co AB.')
    expect(text).toContain('Öppna din sida: https://app.accounted.se/anstalld')
    // How and when it is paid is chosen after the approval: nothing here names a day.
    expect(text).not.toMatch(/lönen|den \d+/)
  })

  it('says the expense is rejected, with the employer\'s own words and what to do', () => {
    expect(generateEmployeeExpenseDecisionEmailSubject(rejected)).toBe('Bolaget & Co AB har avslagit ditt utlägg')
    const text = generateEmployeeExpenseDecisionEmailText(rejected)
    expect(text).toContain('Bolaget & Co AB har avslagit ditt utlägg: Taxi Stockholm, 459')
    expect(text).toContain('Meddelande från Bolaget & Co AB: Kvittot går inte att läsa.')
    expect(text).toContain('Inget betalas ut för det.')
  })

  it("says the receipt is received and that no money comes when the company's own card paid, never that it was rejected", () => {
    const card = { ...approved, decision: 'company_card' as const }
    expect(generateEmployeeExpenseDecisionEmailSubject(card)).toBe('Bolaget & Co AB har tagit emot ditt kvitto')
    const text = generateEmployeeExpenseDecisionEmailText(card)
    expect(text).toContain('Köpet betalades med företagets kort, så det blir inget utlägg och inget betalas ut till dig.')
    expect(text).toContain('Hör av dig till din arbetsgivare om du betalade med egna pengar.')
    expect(text + generateEmployeeExpenseDecisionEmailHtml(card)).not.toMatch(/avslag|avslagit/i)
  })

  it('names the expense by what is known of it: the words, the amount, or neither', () => {
    expect(generateEmployeeExpenseDecisionEmailText({ ...approved, amount: null })).toContain('ditt utlägg: Taxi Stockholm.')
    expect(generateEmployeeExpenseDecisionEmailText({ ...approved, what: null })).toMatch(/ditt utlägg: 459[,.\d\s]*kr\./)
    expect(generateEmployeeExpenseDecisionEmailText({ ...approved, what: null, amount: null })).toContain('har godkänt ditt utlägg.')
    expect(generateEmployeeExpenseDecisionEmailText({ ...approved, companyName: '' })).toContain('Din arbetsgivare har godkänt ditt utlägg')
  })

  it('escapes what the employee, the receipt and the employer wrote, in the HTML', () => {
    const html = generateEmployeeExpenseDecisionEmailHtml({
      ...rejected,
      companyName: '<b>Bolaget</b>',
      what: '<img src=x onerror=alert(1)>',
      note: '"><script>alert(1)</script>',
    })
    expect(html).not.toContain('<b>Bolaget</b>')
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('href="https://app.accounted.se/anstalld"')
    expect(html).toContain('Ditt utlägg är avslaget')
  })
})
