import { describe, expect, it } from 'vitest'
import { ownAccountRefusal } from '../lib/account-refusal'

const refused = (error_message: string | null) => ({ delivery_status: 'failed', error_message })
const arrived = { delivery_status: 'delivered', error_message: null }
const PAYMENT = '131042: Business eligibility payment issue'

describe('ownAccountRefusal', () => {
  it('names the code when the newest reply was refused because of the payment method', () => {
    expect(ownAccountRefusal([refused(PAYMENT), arrived])).toBe(131042)
  })

  it('clears with the first reply that arrives after the account is put right', () => {
    expect(ownAccountRefusal([arrived, refused(PAYMENT), refused(PAYMENT)])).toBeNull()
  })

  it('reads the code from the error a send was answered with, an expired token included', () => {
    const expired = 'Send failed (HTTP 401): {"error":{"message":"Error validating access token","type":"OAuthException","code":190,"fbtrace_id":"A"}}'
    expect(ownAccountRefusal([refused(expired)])).toBe(190)
    expect(ownAccountRefusal([refused('Send failed (HTTP 403): {"error":{"message":"(#200) Permission')])).toBe(200)
  })

  it('passes over a refusal about one recipient, and one without a code: neither says anything about the account', () => {
    const pair = 'Send failed (HTTP 400): {"error":{"message":"(#131056) pair rate limit hit","code":131056}}'
    expect(ownAccountRefusal([refused('131047: Re-engagement message'), refused(pair), refused(null)])).toBeNull()
    expect(ownAccountRefusal([refused('131047: Re-engagement message'), refused(PAYMENT)])).toBe(131042)
  })

  it('says nothing without a settled reply', () => {
    expect(ownAccountRefusal([])).toBeNull()
  })
})
