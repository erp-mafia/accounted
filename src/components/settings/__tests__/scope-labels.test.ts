import { describe, expect, it } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { ALL_SCOPES, SCOPE_GROUPS } from '@/lib/auth/scope-catalog'
import { groupLabelKey, scopeLabelKey, scopeVerb } from '../scope-labels'

/**
 * The keys are built from the catalogue, so a scope added there without its
 * strings is shown to the person as the bare key, and nothing else says so.
 */
describe.each([
  ['sv', sv],
  ['en', en],
] as const)('scope names in settings (%s)', (_, messages) => {
  const names = messages.settings_api_keys as Record<string, unknown>

  it('names every scope and every group in the catalogue', () => {
    const keys = [...ALL_SCOPES.map(scopeLabelKey), ...SCOPE_GROUPS.map(groupLabelKey)]
    expect(keys.filter((key) => typeof names[key] !== 'string')).toEqual([])
  })

  it('begins every scope name with its verb, which the picker shows on its own', () => {
    const whole = ALL_SCOPES.map((scope) => String(names[scopeLabelKey(scope)]))
    expect(whole.filter((name) => scopeVerb(name) === name)).toEqual([])
  })
})
