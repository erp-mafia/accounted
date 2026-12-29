import { describe, expect, it } from 'vitest'
import { hemPageUrl, storedHemPages, withHemPage, withHemPageChange } from '../pages'

const URL_A = 'https://claude.ai/artifact/FJMSKtcEoBmGrkGQdT35gD'
const COMPANY = '11111111-1111-4111-8111-111111111111'

describe('hemPageUrl', () => {
  it('takes a page in Claude and keeps its address only', () => {
    expect(hemPageUrl(URL_A)).toBe(URL_A)
    expect(hemPageUrl(`  ${URL_A}/?utm=x#top `)).toBe(URL_A)
    expect(hemPageUrl('https://claude.ai/public/artifacts/73cc2e0b-7c3a-4969-971d-76692f4dbe22')).toBe('https://claude.ai/public/artifacts/73cc2e0b-7c3a-4969-971d-76692f4dbe22')
    expect(hemPageUrl('https://claude.ai/code/artifact/73cc2e0b')).toBe('https://claude.ai/code/artifact/73cc2e0b')
  })

  it.each([
    '',
    'min sida',
    'javascript:alert(1)',
    'http://claude.ai/artifact/abc',
    'https://claude.ai.example.com/artifact/abc',
    'https://claude.ai@example.com/artifact/abc',
    'https://user:pass@claude.ai/artifact/abc',
    'https://claude.ai:8443/artifact/abc',
    'https://claude.ai/new?q=hej',
    'https://claude.ai/artifact/',
    'https://example.com/artifact/abc',
    `https://claude.ai/artifact/${'a'.repeat(600)}`,
  ])('refuses %s', (input) => {
    expect(hemPageUrl(input)).toBeNull()
  })
})

describe('the stored pages', () => {
  it('are the company\'s own, without a link that is no longer accepted', () => {
    const kept = { title: 'Kassan', url: URL_A }
    const uiState = { hem_pages: { [COMPANY]: [kept, { title: 'Annat', url: 'https://example.com/artifact/a' }], other: [{ title: 'Deras', url: `${URL_A}x` }] } }
    expect(storedHemPages(uiState, COMPANY)).toEqual([kept])
    expect(storedHemPages(null, COMPANY)).toEqual([])
  })

  it('takes one change at a time', () => {
    const [first, second] = [{ title: 'Kassan', url: URL_A }, { title: 'Kunder', url: `${URL_A}b` }]
    expect(withHemPageChange([first], { add: second })).toEqual([first, second])
    expect(withHemPageChange([first, second], { remove: first.url })).toEqual([second])
    expect(withHemPageChange([second], { remove: first.url })).toEqual([second])
  })

  it('takes a new page last, and renames one linked before in place', () => {
    const first = { title: 'Kassan', url: URL_A }
    const second = { title: 'Kunder', url: `${URL_A}b` }
    expect(withHemPage([first], second)).toEqual([first, second])
    expect(withHemPage([first, second], { title: 'Kassan 2027', url: URL_A })).toEqual([{ title: 'Kassan 2027', url: URL_A }, second])
  })
})
