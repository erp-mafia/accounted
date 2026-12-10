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
    expect(text).toContain('Du ser bara det du själv rapporterar, inget annat i företaget.')
    expect(text).toContain('e-postadressen anna@example.se')
    expect(text).toContain(`Öppna inbjudan: ${data.inviteUrl}`)
    expect(text).toContain(`giltig i ${INVITE_TTL_HOURS} timmar`)
  })

  it('escapes the company name in the HTML and shows the URL beside the button', () => {
    const html = generateEmployeeLoginInviteEmailHtml({ ...data, companyName: '<b>Bolaget</b>' })
    expect(html).not.toContain('<b>Bolaget</b>')
    expect(html).toContain('&lt;b&gt;Bolaget&lt;/b&gt;')
    expect(html).toContain(`href="${data.inviteUrl}"`)
    expect(html).toContain(`Länken går till: <a href="${data.inviteUrl}"`)
  })
})
