/**
 * The mail-name guard catches every line that sends a mail, whatever the
 * service is called there, and leaves the providers and the flags that only
 * carry the word. A sender listed as going through mailName does so.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule, { THROUGH_MAIL_NAME } from '../one-definition/mail-name.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('mail-name', () => {
  it.each([
    '    const result = await emailService.sendEmail({',
    '  return (await getCompanyEmailService(companyId)).sendEmail(mail)',
    '      .sendEmail({ to, subject, html, text })',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    '  async sendEmail(options: SendEmailOptions): Promise<SendEmailResult> {',
    '        sendEmail: input.send_email,',
    "    let sent: Awaited<ReturnType<EmailService['sendEmail']>>",
    '// every mail leaves through service.sendEmail({ to })',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })

  const senders = Object.entries(rule.allowed).filter(([, reader]) => reader === THROUGH_MAIL_NAME)

  it.each(senders)('%s does what its line says', (file) => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../src', file), 'utf8')
    expect(source).toMatch(/\b(mailName|unlinkable)\(/)
  })
})
