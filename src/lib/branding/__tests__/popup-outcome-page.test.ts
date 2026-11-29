import { describe, expect, it } from 'vitest'
import { renderPopupOutcomePage } from '../popup-outcome-page'

const base = {
  title: 'Anslutningen misslyckades',
  note: 'Du kan stänga det här fönstret.',
  script: 'window.opener.postMessage({ type: "x" }, "https://app.example")',
  cspNonce: 'nonce-123',
}

describe('renderPopupOutcomePage', () => {
  it('is a whole document with the heading, the sentence and the quiet line', () => {
    const html = renderPopupOutcomePage({ ...base, message: 'Anslutningen gäller ett annat företag.' })

    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).toContain('<html lang="sv">')
    expect(html).toContain('<meta charset="utf-8">')
    expect(html).toContain('<title>Anslutningen misslyckades</title>')
    expect(html).toContain('<h1>Anslutningen misslyckades</h1>')
    expect(html).toContain('<p class="lede">Anslutningen gäller ett annat företag.</p>')
    expect(html).toContain('<p class="note">Du kan stänga det här fönstret.</p>')
  })

  it('leaves the sentence out when there is none', () => {
    expect(renderPopupOutcomePage(base)).not.toContain('class="lede"')
  })

  it("runs the caller's script, and only that one, under the request's nonce", () => {
    const html = renderPopupOutcomePage(base)

    expect(html).toContain(`<script nonce="nonce-123">${base.script}</script>`)
    expect(html.match(/<script/g)).toHaveLength(1)
    expect(html).not.toContain('window.close')
  })

  it('writes the texts as text, never as markup', () => {
    const html = renderPopupOutcomePage({
      ...base,
      title: 'A <b>title</b>',
      message: '</script><img src=x onerror=alert(1)> & more',
      note: '<i>note</i>',
    })

    expect(html).not.toContain('<img')
    expect(html).not.toContain('<b>')
    expect(html).not.toContain('<i>')
    expect(html).toContain('&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt; &amp; more')
  })

  it('cannot leave the nonce attribute', () => {
    const html = renderPopupOutcomePage({ ...base, cspNonce: 'a"><script>alert(1)</script>' })

    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('nonce="a&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"')
  })
})
