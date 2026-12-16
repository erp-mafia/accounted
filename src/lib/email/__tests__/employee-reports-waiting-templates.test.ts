import { describe, expect, it } from 'vitest'
import {
  generateEmployeeReportsWaitingEmailHtml,
  generateEmployeeReportsWaitingEmailSubject,
  generateEmployeeReportsWaitingEmailText,
} from '../employee-reports-waiting-templates'

const data = {
  companyName: 'Bolaget & Co AB',
  waiting: { expenses: 2, absence: 1, workedHours: 4, payInputs: 0 },
  newCount: 3,
  baseUrl: 'https://app.accounted.se',
  appName: 'Accounted',
}

describe('employee reports waiting mail', () => {
  it('says how much waits, what came in, each kind that has any, and where each is approved', () => {
    expect(generateEmployeeReportsWaitingEmailSubject(data)).toBe('Bolaget & Co AB: 7 att godkänna från anställda')
    const text = generateEmployeeReportsWaitingEmailText(data)
    expect(text).toContain('Anställda i Bolaget & Co AB har skickat in 3 nya saker sedan förra mejlet.')
    expect(text).toContain('- 2 utlägg med kvitto')
    expect(text).toContain('- 1 frånvaroanmälan')
    expect(text).toContain('- 4 dagar med rapporterad tid')
    // A kind with nothing waiting is not listed.
    expect(text).not.toContain('tillägg')
    expect(text).toContain('Utlägg godkänner du under Utlägg, resten under Löner.')
    expect(text).toContain('Öppna Löner: https://app.accounted.se/salary')
    expect(text).toContain('högst en gång per arbetsdag')
    expect(text).toContain('byt till Bolaget & Co AB först')
  })

  it('opens Utlägg when only expenses wait, and counts one thing as one', () => {
    const one = { ...data, waiting: { expenses: 1, absence: 0, workedHours: 0, payInputs: 0 }, newCount: 1 }
    const text = generateEmployeeReportsWaitingEmailText(one)
    expect(text).toContain('har skickat in en ny sak sedan förra mejlet')
    expect(text).toContain('Du godkänner dem under Utlägg.')
    expect(text).toContain('Öppna Utlägg: https://app.accounted.se/expenses')
    const payroll = { ...data, waiting: { expenses: 0, absence: 2, workedHours: 1, payInputs: 3 } }
    const payrollText = generateEmployeeReportsWaitingEmailText(payroll)
    expect(payrollText).toContain('- 2 frånvaroanmälningar')
    expect(payrollText).toContain('- 1 dag med rapporterad tid')
    expect(payrollText).toContain('- 3 tillägg')
    expect(payrollText).toContain('Du godkänner dem under Löner.')
  })

  it('escapes the company name in the HTML and links to the brand address it was given', () => {
    const html = generateEmployeeReportsWaitingEmailHtml({ ...data, companyName: '<b>Bolaget</b>', baseUrl: 'https://bok.example.se' })
    expect(html).not.toContain('<b>Bolaget</b>')
    expect(html).toContain('&lt;b&gt;Bolaget&lt;/b&gt;')
    expect(html).toContain('href="https://bok.example.se/salary"')
  })
})
