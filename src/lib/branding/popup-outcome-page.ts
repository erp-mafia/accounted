import { STANDALONE_FRAME_CSS, STANDALONE_HEADING_CSS } from '@/lib/branding/standalone-page-css'

/**
 * The page a sign-in popup lands on when the provider sends it back: one
 * heading, the sentence that says what happened, and a quiet line under it.
 * It is plain HTML outside the Next.js app, in the look of the other
 * standalone pages (the bank-connection finish page).
 *
 * `script` is the caller's own: the message to the opener and the navigation
 * a page without an opener makes. It carries the request's nonce, the only
 * inline script the proxy's CSP lets run. The page never closes itself:
 * whether the window closes is the caller's script's call.
 */
export interface PopupOutcomePage {
  title: string
  /** What happened, in one or two sentences. Left out when the title says it all. */
  message?: string
  /** The quiet line under it. */
  note: string
  script: string
  cspNonce: string
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function renderPopupOutcomePage(page: PopupOutcomePage): string {
  const nonce = escapeText(page.cspNonce).replace(/"/g, '&quot;')
  const message = page.message ? `\n    <p class="lede">${escapeText(page.message)}</p>` : ''
  return `<!DOCTYPE html>
<html lang="sv">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <meta name="color-scheme" content="light">
  <title>${escapeText(page.title)}</title>
  <style>
    :root {
      --bg: hsl(43 26% 95%);
      --fg: hsl(38 21% 7%);
      --fg-muted: hsl(40 3% 44%);
      --warm-accent: hsl(38 45% 52%);
    }
    ${STANDALONE_FRAME_CSS}
    ${STANDALONE_HEADING_CSS}
    .lede { font-size: 0.875rem; line-height: 1.55; }
    .note { margin-top: 0.75rem; font-size: 0.8125rem; color: var(--fg-muted); line-height: 1.55; }
  </style>
</head>
<body>
  <script nonce="${nonce}">${page.script}</script>
  <main role="main">
    <h1>${escapeText(page.title)}</h1>${message}
    <p class="note">${escapeText(page.note)}</p>
  </main>
</body>
</html>
`
}
