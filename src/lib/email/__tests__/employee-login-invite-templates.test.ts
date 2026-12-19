import { describe, expect, it } from 'vitest'
import {
  generateEmployeeLoginInviteEmailHtml,
  generateEmployeeLoginInviteEmailSubject,
  generateEmployeeLoginInviteEmailText,
} from '../employee-login-invite-templates'
import { INVITE_TTL_HOURS } from '@/lib/auth/invite-ttl'

const data = {
  companyName: 'Bolaget & Co AB',
  email: 'anna@example.se',
  inviteUrl: 'https://app.accounted.se/anstalld/inbjudan/gnubok_inv_abc',
  appName: 'Accounted',
}

describe('employee login invite mail', () => {
  it('names the employer, what the login is for, the email to use, the link and its lifetime', () => {
    expect(generateEmployeeLoginInviteEmailSubject(data)).toBe('Bolaget & Co AB bjuder in dig att rapportera tid och frånvaro')
    const text = generateEmployeeLoginInviteEmailText(data)
    expect(text).toContain('Bolaget & Co AB sköter lönen i Accounted')
    expect(text).toContain('Din arbetsgivare godkänner det du rapporterar innan det kommer med i lönen.')
    expect(text).toContain('Du ser också dina egna lönebesked när din arbetsgivare har skickat dem, och inget annat i företaget.')
    expect(text).toContain('e-postadressen anna@example.se')
    expect(text).toContain(`Öppna inbjudan: ${data.inviteUrl}`)
    expect(text).toContain(`giltig i ${INVITE_TTL_HOURS} timmar`)
  })

  it('names BankID beside the email only where BankID sign-in is offered', () => {
    const withBankId = { ...data, bankIdEnabled: true }
    expect(generateEmployeeLoginInviteEmailText(withBankId)).toContain(
      'Logga in med BankID, eller logga in eller skapa ett konto med e-postadressen anna@example.se.',
    )
    expect(generateEmployeeLoginInviteEmailHtml(withBankId)).toContain(
      'Logga in med BankID, eller logga in eller skapa ett konto med e-postadressen anna@example.se.',
    )
    // Whatever the sign-in, the mail still says it can be ignored.
    expect(generateEmployeeLoginInviteEmailText(withBankId)).toContain(
      'Om du inte väntade dig det här mejlet kan du bortse från det.',
    )
    for (const without of [data, { ...data, bankIdEnabled: false }]) {
      expect(generateEmployeeLoginInviteEmailText(without)).toContain(
        'Logga in eller skapa ett konto med e-postadressen anna@example.se.',
      )
      expect(generateEmployeeLoginInviteEmailText(without)).not.toContain('BankID')
      expect(generateEmployeeLoginInviteEmailHtml(without)).not.toContain('BankID')
    }
  })

  it('invites a person who is not employed to send in expenses, with the email as the one way in', () => {
    const member = { ...data, companyName: 'Byalaget', expensesOnly: true, bankIdEnabled: true }
    expect(generateEmployeeLoginInviteEmailSubject(member)).toBe('Byalaget bjuder in dig att skicka in utlägg')
    const html = generateEmployeeLoginInviteEmailHtml(member)
    expect(html).toContain('Skicka in dina utlägg')
    for (const mail of [generateEmployeeLoginInviteEmailText(member), html]) {
      expect(mail).toContain('Byalaget sköter bokföringen i Accounted.')
      expect(mail).toContain('Byalaget godkänner varje utlägg innan det betalas ut.')
      expect(mail).toContain('Logga in eller skapa ett konto med e-postadressen anna@example.se.')
      expect(mail).toContain(data.inviteUrl)
      // Nothing of an employment, and no BankID: the company holds no personnummer to prove it against.
      expect(mail).not.toMatch(/arbetsgivare|lönen|frånvaro|BankID/)
    }
  })

  it('escapes the company name in the HTML and shows the URL beside the button', () => {
    const html = generateEmployeeLoginInviteEmailHtml({ ...data, companyName: '<b>Bolaget</b>' })
    expect(html).not.toContain('<b>Bolaget</b>')
    expect(html).toContain('&lt;b&gt;Bolaget&lt;/b&gt;')
    expect(html).toContain(`href="${data.inviteUrl}"`)
    expect(html).toContain(`Länken går till: <a href="${data.inviteUrl}"`)
  })
})
