/**
 * An INK2 uploaded through Skatteverket's filöverföring is an utkast: it
 * counts as filed only once it is signed on Mina sidor ("Utkast till INK2
 * som sedan måste signeras på Mina Sidor", Nyheter från beskattningsperiod
 * 2026P4; "En inkomstdeklaration ska vara underskriven för att räknas som
 * inlämnad", Teknisk information om filöverföring). The help says so as a
 * step of its own, with who may sign, and the year-end filing step asks
 * whether the return is signed before it ticks the deadline off.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderInLocale, visibleText } from '@/tests/i18n-render'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { Ink2FilingHelp } from '../Ink2FilingHelp'

const helpText = (locale: 'sv' | 'en') => visibleText(renderInLocale(createElement(Ink2FilingHelp), locale)).join(' ')

describe('INK2 filing help', () => {
  it('signs on Mina sidor as a step of its own, naming who may sign', () => {
    const text = helpText('sv')
    expect(text).toContain('Det du laddar upp är ett utkast till deklarationen.')
    expect(text).toContain('Logga in på Mina sidor hos Skatteverket och skriv under deklarationen.')
    expect(text).toContain('Först när den är underskriven är den inlämnad')
    // Så här lämnar du in ... inkomstdeklarationen: firmatecknare hos
    // Bolagsverket who signs alone, vd hos Bolagsverket, deklarationsombud.
    expect(text).toContain('firmatecknare och tecknar firman själv eller som vd, eller den som är deklarationsombud hos Skatteverket')
  })

  it('sends a return the file cannot hold to the e-tjänst instead of the upload, never to add to it afterwards', () => {
    const text = helpText('sv')
    expect(text).toContain('Vid filöverföring ska hela deklarationen finnas i filen.')
    expect(text).toContain('lämnar du den i stället i Skatteverkets e-tjänst Inkomstdeklaration 2, 3 och 4')
    expect(text).toContain('laddar du upp nya filer och skriver under igen')
  })

  it('says the same in English', () => {
    const text = helpText('en')
    expect(text).toContain('What you upload is a draft of the return.')
    expect(text).toContain('Log in to Mina sidor at Skatteverket and sign the return.')
    expect(text).toContain('declaration agent (deklarationsombud)')
    expect(text).toContain("Skatteverket's e-service for Inkomstdeklaration 2, 3 and 4 instead")
  })
})

describe('INK2 help: what the SRU file does not contain', () => {
  // Skatteverket, "Så här lämnar du in och fyller i inkomstdeklarationen",
  // "Du kan behöva lämna bilagor", and SKV 294 for the page-1 underlag.
  it('lists the page-1 underlag, every bilaga and the fritextbrev with when each is needed', () => {
    const text = helpText('sv')
    expect(text).toContain('Det här finns inte i SRU-filen')
    expect(text).toContain('Skatteverket förifyller underlaget för alla fastigheter som företaget äger den 1 januari')
    expect(text).toContain('avsättning enligt tryggandelagen')
    for (const bilaga of ['N3B', 'N4', 'N7', 'N8', 'N9', 'N12']) expect(text).toContain(`Bilaga ${bilaga}:`)
    expect(text).toContain('delägare i ett handelsbolag eller kommanditbolag')
    expect(text).toContain('Övriga upplysningar (fritextbrev)')
    expect(text).toContain('i stället för att ladda upp filen')
  })

  it('says the same in English', () => {
    const text = helpText('en')
    expect(text).toContain('Not in the SRU file')
    for (const bilaga of ['N3B', 'N4', 'N7', 'N8', 'N9', 'N12']) expect(text).toContain(`Appendix ${bilaga}:`)
  })
})

describe('INK2 help where the page can send the return to Skatteverket', () => {
  const helpWhenSending = (locale: 'sv' | 'en') =>
    visibleText(renderInLocale(createElement(Ink2FilingHelp, { sendsReturn: true }), locale)).join(' ')

  it('names the send step before the SRU files, and says sending is not filing', () => {
    const text = helpWhenSending('sv')
    expect(text).toContain('Skicka deklarationen till Skatteverket direkt från sidan')
    expect(text).toContain('inlämnad först när en behörig företrädare har skrivit under den på Mina sidor')
    expect(text.indexOf('Skicka deklarationen')).toBeLessThan(text.indexOf('Ladda ner SRU-filerna'))
    expect(helpWhenSending('en')).toContain('Send the return to Skatteverket straight from the page')
  })

  it('says what is sent lacks what the file lacks', () => {
    const text = helpWhenSending('sv')
    expect(text).toContain('Det här finns varken i SRU-filen eller i underlaget som skickas härifrån')
    expect(text).toContain('i stället för att skicka den härifrån eller ladda upp filen')
  })

  it('says nothing about sending where the page cannot', () => {
    for (const locale of ['sv', 'en'] as const) {
      expect(helpText(locale)).not.toContain(sv.reports.ink2_help_send)
      expect(helpText(locale)).not.toContain(en.reports.ink2_help_send)
      expect(helpText(locale)).not.toContain('skickas härifrån')
    }
  })
})

describe('the INK3 page on how the return is filed', () => {
  it('says nothing is sent from there only in the sentence shown where the page cannot send', () => {
    expect(sv.ink3_underlag.filing_note).not.toContain('skickas härifrån')
    expect(en.ink3_underlag.filing_note).not.toContain('sent from here')
    expect(sv.ink3_underlag.filing_note_nothing_sent).toContain('Inget skickas härifrån')
    expect(sv.ink3_underlag.filing_note_send).toContain('skicka deklarationen till Skatteverket')
  })
})

describe('INK2 in the year-end filing step', () => {
  it('says the upload is an utkast until it is signed on Mina sidor', () => {
    expect(sv.annualReportFlow.filing.ink2_body).toContain('Det som laddas upp är ett utkast')
    expect(sv.annualReportFlow.filing.ink2_body).toContain('underskriven på Mina sidor hos Skatteverket')
    expect(en.annualReportFlow.filing.ink2_body).toContain('signed on Mina sidor at Skatteverket')
  })

  it('names both ways where the return can be sent, each an utkast until signed', () => {
    const { ink2_body_send: body, ink2_body: withoutSending } = sv.annualReportFlow.filing
    expect(body).toContain('Skicka den till Skatteverket på sidan Inkomstdeklaration')
    expect(body).toContain('ladda ner SRU-filerna')
    expect(body).toContain('underskriven på Mina sidor hos Skatteverket')
    expect(en.annualReportFlow.filing.ink2_body_send).toContain('signed on Mina sidor at Skatteverket')
    expect(withoutSending).not.toContain('Skicka den')
  })

  it('has the question whether the return is signed, in both languages', () => {
    for (const catalogue of [sv, en]) {
      const filing = catalogue.annualReportFlow.filing
      expect(filing.ink2_confirm_title.length).toBeGreaterThan(0)
      expect(filing.ink2_confirm_body).toContain('Mina sidor')
      expect(filing.ink2_confirm_yes.length).toBeGreaterThan(0)
    }
    expect(sv.annualReportFlow.filing.ink2_confirm_title).toBe('Är deklarationen underskriven?')
  })
})
