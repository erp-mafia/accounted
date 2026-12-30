import { USER_RIGHT_REFUSAL_MESSAGE_KEY } from '@/lib/providers/migration-contract'

/**
 * What a provider's failed SIE fetch says and asks of the user. The Import
 * page and the onboarding both show it, each in its own layout, so the
 * sentence and the way forward are decided here: the onboarding used to print
 * the error registry's general text, which told a Fortnox user to reconnect
 * on a screen with no button for it, whatever Fortnox had answered.
 *
 * Kept in core so both screens share it (core must not import from
 * @/extensions/). The classification is the server's (classifyProviderError);
 * this only picks the remedy for it.
 */

/** GET /preview's `sieError`, as both screens read it. */
export interface SieFetchError {
  code: string
  /** A refused ledger only: 'license' or 'permission'. */
  reason?: string
  /** A refused ledger only: the provider's own sentence, when it sent one. */
  providerMessage?: string
}

/**
 * The sentence that names the cause (ext_arcim_sie_error_<kind>, or for a
 * permission the user-right sentence every refusal shares), the one action,
 * and where a SIE file would come from (null where reconnecting is the whole
 * fix).
 */
export interface SieErrorRemedy {
  kind: 'reconnect' | 'permission' | 'module' | 'license' | 'rate_limited' | 'unavailable' | 'failed'
  action: 'reconnect' | 'retry'
  file: 'provider' | 'elsewhere' | null
}

export function sieErrorRemedy(sieError: SieFetchError): SieErrorRemedy {
  switch (sieError.code) {
    case 'PROVIDER_AUTH_EXPIRED':
      return { kind: 'reconnect', action: 'reconnect', file: null }
    case 'PROVIDER_RESOURCE_FORBIDDEN':
      // Fortnox 2001101: the plan lacks Bokföring. A company that keeps its
      // books in another program has no ledger here, so its file comes from
      // that program, not from the provider.
      return sieError.reason === 'license'
        ? { kind: 'module', action: 'retry', file: 'elsewhere' }
        : { kind: 'permission', action: 'reconnect', file: 'provider' }
    case 'PROVIDER_LICENSE_MISSING':
    case 'PROVIDER_API_MODULE_INACTIVE':
      return { kind: 'license', action: 'retry', file: 'provider' }
    case 'PROVIDER_RATE_LIMITED':
      return { kind: 'rate_limited', action: 'retry', file: 'provider' }
    case 'PROVIDER_UPSTREAM_ERROR':
    case 'PROVIDER_UNREACHABLE':
      return { kind: 'unavailable', action: 'retry', file: 'provider' }
    default:
      // PROVIDER_TIMEOUT, and PROVIDER_SIE_FETCH_FAILED: an empty export, an
      // error the classifier has no class for. Nothing says it will pass, so
      // the sentence does not promise that it is temporary.
      return { kind: 'failed', action: 'retry', file: 'provider' }
  }
}

/** A translator of the `extensions` namespace. */
type ExtensionsTranslator = (key: string, values?: Record<string, string>) => string

/**
 * The cause in our words, then the provider's own sentence when it sent one:
 * only that sentence names what was refused, and without it neither the
 * customer nor support can tell one refusal from another.
 */
export function sieErrorText(t: ExtensionsTranslator, sieError: SieFetchError, provider: string): string {
  const { kind } = sieErrorRemedy(sieError)
  const cause = kind === 'permission'
    ? t(USER_RIGHT_REFUSAL_MESSAGE_KEY, { provider, what: t('ext_arcim_refused_what_bookkeeping') })
    : t(`ext_arcim_sie_error_${kind}`, { provider })
  return sieError.providerMessage
    ? `${cause} ${t('ext_arcim_documents_provider_message', { provider, message: sieError.providerMessage })}`
    : cause
}
