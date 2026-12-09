/**
 * The mails to the person who sent a document for signing
 * (../signing-progress-templates.ts): one signer signed with others still to
 * sign, or a signer declined. Who, where everyone stands, the reason, the way
 * back to the app; everything from people escaped.
 */
import { describe, expect, it } from 'vitest'
import {
  generateSignerDeclinedEmailHtml,
  generateSignerDeclinedEmailSubject,
  generateSignerDeclinedEmailText,
  generateSignerSignedEmailHtml,
  generateSignerSignedEmailSubject,
  generateSignerSignedEmailText,
  type SigningProgressEmailData,
} from '../signing-progress-templates'

function data(overrides: Partial<SigningProgressEmailData> = {}): SigningProgressEmailData {
  return {
    companyName: 'Bolaget AB',
    title: 'Hyresavtal kontor',
    signerName: 'Anna Andersson',
    signers: [
      { name: 'Anna Andersson', role: 'VD', status: 'signed', signedAt: '2026-12-09T09:14:00.000Z' },
      { name: 'Bo Berg', role: null, status: 'pending', signedAt: null },
      { name: 'Cecilia Ceder', role: 'Hyresvärd', status: 'pending', signedAt: null },
    ],
    expiresAt: '2026-12-23T09:00:00.000Z',
    requestsUrl: 'https://app.accounted.se/arkiv/signeringar',
    platformName: 'Accounted',
    ...overrides,
  }
}

describe('the mail when one signer signed', () => {
  it('says who signed in the subject and the heading', () => {
    expect(generateSignerSignedEmailSubject(data())).toBe('Anna Andersson har signerat: Hyresavtal kontor')
    expect(generateSignerSignedEmailHtml(data())).toContain('Anna Andersson har signerat</h1>')
  })

  it('names everyone still to sign, until when, and how many have signed', () => {
    const text = generateSignerSignedEmailText(data())
    expect(text).toContain('1 av 3 har signerat')
    expect(text).toContain('Väntar på Bo Berg och Cecilia Ceder. Länkarna gäller till 23 december kl. 10:00.')
    expect(text).toContain('- Anna Andersson, VD: 9 dec 2026, 10:14')
    expect(text).toContain('- Bo Berg: Väntar')
  })

  it('leads back to the Signeringar page with one button', () => {
    const html = generateSignerSignedEmailHtml(data())
    expect(html).toContain('href="https://app.accounted.se/arkiv/signeringar"')
    expect(html).toContain('Visa signeringen')
    expect(generateSignerSignedEmailText(data())).toContain('Visa signeringen: https://app.accounted.se/arkiv/signeringar')
  })

  it('escapes names and titles, and keeps the subject on one line', () => {
    const hostile = data({ signerName: '<b>Eve</b>', title: 'Avtal\n<script>' })
    expect(generateSignerSignedEmailSubject(hostile)).toBe('<b>Eve</b> har signerat: Avtal <script>')
    const html = generateSignerSignedEmailHtml(hostile)
    expect(html).not.toContain('<b>Eve</b>')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;b&gt;Eve&lt;/b&gt;')
  })

  it('says the sender gets it because they sent the document', () => {
    expect(generateSignerSignedEmailText(data())).toContain('Du får mejlet för att du skickade dokumentet för signering.')
  })
})

describe('the mail when a signer declined', () => {
  const declined = (reason: string | null) =>
    data({
      signerName: 'Bo Berg',
      reason,
      signers: [
        { name: 'Anna Andersson', role: 'VD', status: 'signed', signedAt: '2026-12-09T09:14:00.000Z' },
        { name: 'Bo Berg', role: null, status: 'declined', signedAt: null },
      ],
    })

  it('says who declined, their reason, and that the signing is closed for everyone', () => {
    expect(generateSignerDeclinedEmailSubject(declined('Fel belopp'))).toBe('Bo Berg avböjde att signera: Hyresavtal kontor')
    const text = generateSignerDeclinedEmailText(declined('Fel belopp'))
    expect(text).toContain('Bo Berg skrev: ”Fel belopp”')
    expect(text).toContain('Signeringen är stängd för alla, så ingen kan signera längre.')
    expect(generateSignerDeclinedEmailHtml(declined('Fel belopp'))).toContain('Bo Berg avböjde att signera</h1>')
  })

  it('says "Inte signerat" for whoever had not signed yet: the signing is closed, nobody is waiting', () => {
    const closed = data({ signerName: 'Bo Berg', signers: [
      { name: 'Anna Andersson', role: 'VD', status: 'pending', signedAt: null },
      { name: 'Bo Berg', role: null, status: 'declined', signedAt: null },
    ] })
    const text = generateSignerDeclinedEmailText(closed)
    expect(text).toContain('- Anna Andersson, VD: Inte signerat')
    expect(text).toContain('- Bo Berg: Avböjde')
    expect(text).not.toContain('Väntar')
    expect(generateSignerDeclinedEmailHtml(closed)).toContain('Inte signerat')
  })

  it('leaves the reason out when none was given, and escapes one that was', () => {
    expect(generateSignerDeclinedEmailText(declined(null))).not.toContain('skrev')
    expect(generateSignerDeclinedEmailText(declined('   '))).not.toContain('skrev')
    const html = generateSignerDeclinedEmailHtml(declined('<img src=x onerror=alert(1)>\nrad två'))
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;<br>rad två')
  })
})
