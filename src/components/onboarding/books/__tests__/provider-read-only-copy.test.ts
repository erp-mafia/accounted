import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

/**
 * The books act's provider step, before the login at the provider. Its one
 * sentence said the data would be moved, and nothing on the step said that
 * the old system is only read: someone about to log in at their bookkeeping
 * program could take it as their data leaving it. The sentence now says
 * copied, and that nothing is changed or deleted there; until now that was
 * said only afterwards, in Settings, beside the provider key.
 */

const stepSource = readFileSync(join(__dirname, '..', 'steps', 'ProviderStep.tsx'), 'utf8')

describe('provider step, before the login', () => {
  it('says the data is copied and the provider only read, in both locales', () => {
    expect(sv.books.provider_sub).toBe(
      'Logga in hos leverantören så kopierar vi verifikat, kunder, leverantörer och fakturor hit. Vi läser bara: inget ändras eller tas bort där.',
    )
    expect(en.books.provider_sub).toBe(
      'Log in at the provider and we copy vouchers, customers, suppliers and invoices here. We only read: nothing is changed or deleted there.',
    )
  })

  it('shows the sentence on every phase that leads to the login', () => {
    expect(stepSource).toContain(
      "{phase === 'connect' || phase === 'connecting' || phase === 'token' ? <p className=\"jny-qsub\">{t('provider_sub')}</p> : null}",
    )
  })

  it('no sentence of the step says the data is moved', () => {
    // "Flytten" stays the name of the feature (bank_back_to_move); what the
    // step says happens to the data at the provider is read, fetch and copy.
    for (const [key, text] of Object.entries(sv.books)) {
      if (!key.startsWith('provider_') || typeof text !== 'string') continue
      expect(text, key).not.toMatch(/flytta/i)
    }
    for (const [key, text] of Object.entries(en.books)) {
      if (!key.startsWith('provider_') || typeof text !== 'string') continue
      expect(text, key).not.toMatch(/\bmov(e|es|ed|ing)\b/i)
    }
  })

  it('agrees with what Settings says beside the provider key', () => {
    expect(sv.extensions.ext_arcim_key_idle).toContain('läser bara från {provider} och ändrar aldrig något där')
    expect(en.extensions.ext_arcim_key_idle).toContain('only reads from {provider} and never changes anything there')
  })
})
