import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * BankIdSigningFlow signs at Northmill only when every order it is given says
 * provider 'northmill'; an order without its provider falls to Open Payments,
 * which asks a Northmill-only company to verify itself with a provider it does
 * not use. Every dialog whose orders can be Northmill's passes the provider.
 */
describe('the signing flow is told which provider an order is at', () => {
  const root = process.cwd()
  const signingOrders = (path: string) => {
    const src = readFileSync(join(root, path), 'utf8')
    const at = src.indexOf('<BankIdSigningFlow')
    expect(at).toBeGreaterThan(-1)
    const start = src.indexOf('orders={', at)
    return src.slice(start, src.indexOf('\n', start))
  }

  it.each([
    'src/components/payments/PaySkattekontoViaBankDialog.tsx',
    'src/components/payments/PayViaBankDialog.tsx',
    'src/components/payments/SignPaymentOrdersDialog.tsx',
  ])('%s', (path) => {
    expect(signingOrders(path)).toMatch(/provider: o(rder)?\.provider/)
  })
})
