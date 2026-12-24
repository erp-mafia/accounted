import { describe, it, expect } from 'vitest'
import { confirmFormAction, confirmPagePath } from '../confirm-link'

describe('confirmPagePath', () => {
  it('carries the link query, never its token', () => {
    expect(
      confirmPagePath(new URLSearchParams('next=%2Freset-password&token_hash=abc&type=recovery')),
    ).toBe('/auth/confirm?next=%2Freset-password&type=recovery')
  })

  it('says that a click was not checked only of the click just made', () => {
    const query = new URLSearchParams('type=signup&unchecked=1')
    expect(confirmPagePath(query)).toBe('/auth/confirm?type=signup')
    expect(confirmPagePath(query, true)).toBe('/auth/confirm?type=signup&unchecked=1')
    expect(confirmFormAction(query)).toBe('/auth/callback?type=signup')
  })
})

describe('confirmFormAction', () => {
  it('posts to the callback with the link query, in order', () => {
    expect(
      confirmFormAction(new URLSearchParams('next=%2Freset-password&type=recovery')),
    ).toBe('/auth/callback?next=%2Freset-password&type=recovery')
  })

  it('keeps the email-change markers the middleware lets through', () => {
    expect(
      confirmFormAction(new URLSearchParams('flow=email_change&type=email_change')),
    ).toBe('/auth/callback?flow=email_change&type=email_change')
  })

  it('never carries a token_hash, even when the page URL was handed one', () => {
    expect(
      confirmFormAction(new URLSearchParams('token_hash=abc&type=signup')),
    ).toBe('/auth/callback?type=signup')
  })

  it('posts to the bare callback when there is no query', () => {
    expect(confirmFormAction(new URLSearchParams())).toBe('/auth/callback')
  })
})
