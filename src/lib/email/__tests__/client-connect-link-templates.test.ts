import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/branding/service', () => ({ getBranding: () => ({ appName: 'Accounted' }) }))

import {
  generateClientLinkDoneEmailHtml,
  generateClientLinkDoneEmailSubject,
  generateClientLinkDoneEmailText,
  generateClientLinkInviteEmailHtml,
  generateClientLinkInviteEmailSubject,
  generateClientLinkInviteEmailText,
  generateClientLinkReminderEmailText,
} from '../client-connect-link-templates'

const INVITE = {
  companyName: 'Ditt Bolag AB',
  requester: 'Byrå <X> & Co',
  steps: ['kyc', 'bank', 'skatteverket', 'kivra'] as const,
  url: 'https://app.example.se/anslut/abc',
  note: 'Hej Anna,\nhär är länken.',
  expiresOn: '15 jan. 2027',
}

describe('client connect link mails', () => {
  it('names who asks and the company in the subject', () => {
    expect(generateClientLinkInviteEmailSubject({ ...INVITE, steps: [...INVITE.steps] })).toBe('Byrå <X> & Co: koppla Ditt Bolag AB med BankID')
  })

  it('escapes the byrå name and the note, lists the connections and shows the URL in clear text', () => {
    const html = generateClientLinkInviteEmailHtml({ ...INVITE, steps: [...INVITE.steps] })
    expect(html).toContain('Byrå &lt;X&gt; &amp; Co')
    expect(html).not.toContain('<X>')
    expect(html).toContain('Koppla banken')
    expect(html).toContain('Godkänn ombud hos Skatteverket')
    expect(html).toContain('Ta emot företagets post från Kivra')
    // The PEP question is part of the start, never a step of its own in the mail.
    expect(html).not.toContain('Svara på en fråga')
    expect(html).toContain('Länken går till: <a href="https://app.example.se/anslut/abc"')
    expect(html).toContain('15 jan. 2027')
    expect(html).toContain('ungefär 6 minuter')
  })

  it('writes the same in the text part', () => {
    const text = generateClientLinkInviteEmailText({ ...INVITE, steps: [...INVITE.steps] })
    expect(text).toContain('1. Koppla banken\n2. Godkänn ombud hos Skatteverket\n3. Ta emot företagets post från Kivra')
    expect(text).toContain('Börja: https://app.example.se/anslut/abc')
    expect(text).toContain('Hej Anna,\nhär är länken.')
  })

  it('names only what is left in a reminder', () => {
    const text = generateClientLinkReminderEmailText({ ...INVITE, remaining: ['kivra'] })
    expect(text).toContain('1. Ta emot företagets post från Kivra')
    expect(text).not.toContain('Koppla banken')
  })

  it('tells the sender what was done, calmly when Skatteverket still registers it', () => {
    const data = { companyName: 'Ditt Bolag AB', person: { name: 'Anna Andersson', signatory: true }, steps: ['kyc', 'bank', 'skatteverket'] as const, skatteverketWaiting: true, assessmentLeft: false, clientsUrl: 'https://app.example.se/clients' }
    const html = generateClientLinkDoneEmailHtml({ ...data, steps: [...data.steps] })
    expect(html).toContain('Anna Andersson (firmatecknare) legitimerade sig med BankID')
    expect(html).toContain('Banken är kopplad')
    expect(html).toContain('Skatteverket bekräftar det strax')
    expect(generateClientLinkDoneEmailText({ ...data, steps: [...data.steps], skatteverketWaiting: false })).toContain('- Ombud hos Skatteverket är godkänt')
  })

  it("puts the byrå's own assessment last and opens it, when that is what is left", () => {
    const data = { companyName: 'Ditt Bolag AB', person: { name: 'Anna Andersson', signatory: true }, steps: ['kyc', 'bank'] as ['kyc', 'bank'], skatteverketWaiting: false, assessmentLeft: true, clientsUrl: 'https://app.example.se/clients?kyc=company-1' }
    expect(generateClientLinkDoneEmailSubject(data)).toBe('Ditt Bolag AB är klart, din bedömning är kvar')
    const text = generateClientLinkDoneEmailText(data)
    expect(text).toContain('- Banken är kopplad\n- Svaren till kundkännedomen finns, din riskbedömning är kvar')
    expect(text).not.toContain('Svarade på frågan')
    expect(text).toContain('Gör bedömningen: https://app.example.se/clients?kyc=company-1')
    expect(generateClientLinkDoneEmailHtml(data)).toContain('>Gör bedömningen</a>')
    expect(generateClientLinkDoneEmailSubject({ ...data, assessmentLeft: false })).toBe('Ditt Bolag AB är kopplat')
  })

  it('says when the person is not a firmatecknare, and words it without a person when nobody identified', () => {
    const base = { companyName: 'Ditt Bolag AB', steps: ['bank'] as ['bank'], skatteverketWaiting: false, assessmentLeft: false, clientsUrl: 'https://app.example.se/clients' }
    expect(generateClientLinkDoneEmailText({ ...base, person: { name: 'Bo Berg', signatory: false } })).toContain('Bo Berg (inte firmatecknare enligt Bolagsverket)')
    expect(generateClientLinkDoneEmailText({ ...base, person: null })).toContain('Allt som länken för Ditt Bolag AB bad om är klart:')
  })
})
