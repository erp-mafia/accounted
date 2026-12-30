import { describe, it, expect } from 'vitest'
import {
  generateAccountMergeEmailHtml,
  generateAccountMergeEmailSubject,
  generateAccountMergeEmailText,
} from '../account-merge-templates'
import { ACCOUNT_MERGE_LINK_TTL_HOURS } from '@/lib/auth/account-merge'

const data = {
  intoEmail: 'kim@byra.example',
  fromEmail: 'kim<script>@ny.example',
  mergeUrl: 'https://app.example/account/merge/tok"en',
}

describe('account merge mail', () => {
  it('names both logins and the link, and states how long it works', () => {
    const text = generateAccountMergeEmailText(data)
    // The hair space keeps a mail client from making a link of the address.
    expect(text).toContain('kim@byra.\u200Aexample')
    expect(text).toContain('kim<script>@ny.example')
    expect(text).toContain(data.mergeUrl)
    expect(text).toContain(`${ACCOUNT_MERGE_LINK_TTL_HOURS} timmar`)
    expect(generateAccountMergeEmailSubject({ ...data, appName: 'Byråns App' })).toBe('Slå ihop ditt konto i Byråns App')
  })

  it('escapes what it puts in the HTML', () => {
    const html = generateAccountMergeEmailHtml(data)
    expect(html).not.toContain('<script>')
    expect(html).toContain('kim&lt;script&gt;@ny.example')
    expect(html).toContain('href="https://app.example/account/merge/tok&quot;en"')
  })
})
