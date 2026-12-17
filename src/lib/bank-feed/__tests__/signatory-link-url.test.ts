import { describe, expect, it } from 'vitest'
import { bankChosenOnLink, SIGNATORY_LINK_BANK_CHOSEN_PARAM, withBankChosen } from '../signatory-link-url'

describe('the chosen-bank flag on a signatory link', () => {
  it('is added to the link and read back from it', () => {
    const url = withBankChosen('https://app.accounted.se/koppla/abc')
    expect(url).toBe(`https://app.accounted.se/koppla/abc?${SIGNATORY_LINK_BANK_CHOSEN_PARAM}=1`)
    expect(bankChosenOnLink(new URL(url).searchParams)).toBe(true)
  })

  it('keeps what the link already carries', () => {
    const url = new URL(withBankChosen('https://app.accounted.se/koppla/abc?x=1'))
    expect(url.searchParams.get('x')).toBe('1')
    expect(bankChosenOnLink(url.searchParams)).toBe(true)
  })

  it('reads as not chosen on a plain link, another value, or no parameters', () => {
    expect(bankChosenOnLink(new URLSearchParams(''))).toBe(false)
    expect(bankChosenOnLink(new URLSearchParams(`${SIGNATORY_LINK_BANK_CHOSEN_PARAM}=yes`))).toBe(false)
    expect(bankChosenOnLink(null)).toBe(false)
  })
})
