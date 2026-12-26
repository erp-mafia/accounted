/**
 * The Peppol send dialog checks the send before Send is pressed: as it opens,
 * and again once a Bilaga has uploaded into it, the send runs as a dry run.
 * A refusal (a BIS rule such as BUYER_REFERENCE_REQUIRED, or a gate) is said
 * in the dialog's footer, where peppol-refusal-in-dialog.test.ts pins it, and
 * Send stays off. Pinned on the source, as this suite runs in `node`.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const page = fs.readFileSync(path.resolve(__dirname, '../page.tsx'), 'utf8')

const between = (source: string, from: string, to: string) => {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start + from.length)
  expect(start, from).toBeGreaterThan(-1)
  expect(end, to).toBeGreaterThan(start)
  return source.slice(start, end)
}

describe('the Peppol send dialog says a refusal before Send is pressed', () => {
  const send = between(page, 'async function sendViaPeppol() {', 'async function runInvoicePreview(')
  const check = between(page, 'const peppolCheckInvoiceId', '}, [showPeppolSendDialog, peppolAttachmentsBusy')

  it('runs the send as a dry run as the dialog opens, and again once a Bilaga has uploaded', () => {
    expect(check).toContain('if (!showPeppolSendDialog || peppolAttachmentsBusy || !peppolCheckInvoiceId) return')
    expect(check).toContain('/peppol/send`')
    expect(check).toContain('JSON.stringify({ dry_run: true })')
    expect(page).toContain('}, [showPeppolSendDialog, peppolAttachmentsBusy, peppolCheckInvoiceId, locale, t])')
  })

  it('runs after the opening has cleared the last reason, so its own reason is not wiped', () => {
    expect(page.indexOf('if (showPeppolSendDialog) setPeppolRefusal(null)')).toBeGreaterThan(-1)
    expect(page.indexOf('if (showPeppolSendDialog) setPeppolRefusal(null)')).toBeLessThan(page.indexOf('const peppolCheckInvoiceId'))
  })

  it('a refusal puts its reason in the footer, read as a send refusal is, and keeps Send off', () => {
    const refused = check.slice(check.indexOf('if (response.ok || '))
    // The route's envelope through the shared reader: the BIS rules broken, each in the page language.
    expect(refused).toContain('const reason = getUserErrorMessage(body, {')
    expect(refused).toContain('setPeppolRefusal(current => checkedPeppolRefusal(current, peppolCheckInvoiceId, reason))')
    expect(refused.indexOf('setPeppolRefusal(')).toBeLessThan(refused.indexOf("setPeppolCheck('refused')"))
  })

  it('a clean check clears a dry-run refusal: the preview gates now pass', () => {
    expect(check).toContain('checkedPeppolRefusal')
    const clean = between(check, 'if (response.ok || ', 'return')
    expect(clean).toContain('setPeppolRefusal(current => checkedPeppolRefusal(current, peppolCheckInvoiceId, null))')
    expect(clean).toContain("setPeppolCheck('clear')")
  })

  it('a refused real send keeps Send off with the dialog open, by the same rule as the check', () => {
    const refused = between(send, 'if (!response.ok) {', 'throw body?.error')
    expect(refused).toContain("if (peppolSendRefused(response.status, body?.error?.code)) setPeppolCheck('refused')")
    expect(check).toContain('if (response.ok || !peppolSendRefused(response.status, body?.error?.code)) {')
  })

  it('a stalled check is bounded and lets Send go', () => {
    expect(page).toMatch(/const PEPPOL_CHECK_TIMEOUT_MS = 15_000\n/)
    const request = between(check, 'await fetch(', 'await response.json()')
    expect(request).toContain('signal: AbortSignal.timeout(PEPPOL_CHECK_TIMEOUT_MS)')
    // The abort lands in the catch, which lets Send go unless the check is stale.
    expect(check).toMatch(/catch \{[^}]*if \(!stale\(\)\) \{\s*setPeppolRefusal\(current => checkedPeppolRefusal\(current, peppolCheckInvoiceId, null\)\)\s*setPeppolCheck\('clear'\)/)
  })

  it('a usage cap, a sign-in, a rate limit or a server error do not hold Send', () => {
    const rule = between(page, 'function peppolSendRefused(', '\n}\n')
    expect(rule).toContain("code !== 'USAGE_LIMIT_REACHED'")
    expect(rule).toContain('status >= 400 && status < 500')
    expect(rule).toContain('status !== 401 && status !== 429')
  })

  it('a late check never overrides a real send: skipped while one runs, dropped once one has started or the dialog closed', () => {
    // The send bumps the generation and marks itself running before its first await.
    const start = send.slice(0, send.indexOf('await fetch('))
    expect(start).toContain('peppolSendGeneration.current += 1')
    expect(start).toContain('peppolSendInFlight.current = true')
    expect(start).toContain("setPeppolCheck('idle')")
    expect(send).toMatch(/finally \{\s*peppolSendInFlight\.current = false/)
    // The send after a usage charge opens the dialog and sends at once: no check then.
    expect(check.indexOf('if (peppolSendInFlight.current) return')).toBeGreaterThan(-1)
    expect(check.indexOf('if (peppolSendInFlight.current) return')).toBeLessThan(check.indexOf("setPeppolCheck('checking')"))
    expect(check).toContain('const generation = peppolSendGeneration.current')
    expect(check).toContain('const stale = () => cancelled || peppolSendInFlight.current || generation !== peppolSendGeneration.current')
    expect(page).toMatch(/return \(\) => \{\s*cancelled = true\s*\}\s*\}, \[showPeppolSendDialog, peppolAttachmentsBusy/)
    // Checked before any write to the reason or the check state.
    const bodyCatch = between(check, '} catch {', 'return')
    expect(bodyCatch.indexOf('if (!stale()) {')).toBeLessThan(bodyCatch.indexOf('setPeppolRefusal('))
    expect(bodyCatch.indexOf('if (!stale()) {')).toBeLessThan(bodyCatch.indexOf('setPeppolCheck('))
    const afterBody = check.slice(check.indexOf('if (stale()) return'))
    expect(afterBody.indexOf('if (stale()) return')).toBeLessThan(afterBody.indexOf('setPeppolRefusal('))
    expect(afterBody.indexOf('if (stale()) return')).toBeLessThan(afterBody.indexOf('setPeppolCheck('))
  })

  it('Send waits for the check and stays off while the invoice would be refused', () => {
    const dialog = between(page, '<Dialog open={showPeppolSendDialog}', '</Dialog>')
    expect(dialog).toContain("loading={isSendingPeppol || peppolCheck === 'checking'}")
    expect(dialog).toContain("disabled={peppolAttachmentsBusy || peppolCheck === 'checking' || peppolCheck === 'refused'}")
  })
})
