import { checkExecutionBudget, currentExecutionBudget, ExecutionBudgetExceeded, queryInExecutionBudget, withExecutionDeadline } from '@/lib/http/execution-budget';
import { OAUTH_TIMEOUT_MS, isTimeoutError } from '@/lib/http/fetch-with-timeout';
import { createServiceClient } from '@/lib/supabase/server';
import type { TokenResponse } from './types';
import { getOAuthConfig } from './oauth-config';
import { refreshFortnoxToken } from './fortnox/oauth';
import { refreshVismaToken } from './visma/oauth';
import { refreshBrioxToken } from './briox/oauth';
import { refreshBjornLundenToken } from './bjornlunden/oauth';
import { refreshWintToken } from './wint/oauth';
import { ProviderCallError, classifyProviderError, isMissingLicenseError } from './with-provider-call';
import { FortnoxOAuthError } from './fortnox/oauth-error';
import { dbError } from '@/lib/errors/db-error';
import { createLogger } from '@/lib/logger';
import { readConsentTokens, resealConsentTokens, updateConsentTokens } from './consent-tokens';

const log = createLogger('providers/resolve-consent');

/**
 * Every query here reads or writes one consent's row by its key: a statement
 * timeout on it means the whole database stalled, which the flows that
 * resolve a consent wait out like their own deadline (queryInExecutionBudget).
 */
const BY_KEY = { statementTimeout: 'defer' } as const;

export interface ResolvedConsent {
  consent: Record<string, unknown>;
  accessToken: string;
  providerCompanyId?: string;
  credentialRevision?: string;
}

export interface ResolveConsentOptions {
  /**
   * The access token the provider just refused with a 401. The stored token
   * is refreshed when it is still this one, whatever its stamped expiry says:
   * the expiry is stamped when the token response arrives, so the provider
   * retires the token a moment before our clock does, and a re-read alone
   * handed the dead token straight back (B11). A token another request has
   * rotated since is not the refused one and is served as it is.
   */
  rejectedAccessToken?: string;
}

/**
 * A plain `{ status }` is an answer about the connection: 404 it is gone, 401
 * it has no tokens. The customer is told to connect again and nothing retries,
 * so a read that failed is thrown as the database error it is (dbError).
 */
export async function resolveConsent(
  companyId: string,
  consentId: string,
  options: ResolveConsentOptions = {},
): Promise<ResolvedConsent> {
  const supabase = createServiceClient();

  // Load consent
  const { data: consentRows, error: consentError } = await queryInExecutionBudget(supabase
    .from('provider_consents')
    .select('*')
    .eq('id', consentId)
    .eq('company_id', companyId)
    .limit(1), BY_KEY);

  // 22P02: an id that is no id names no consent.
  if (consentError && consentError.code !== '22P02') {
    throw dbError(consentError, 'The provider connection could not be read');
  }
  if (!consentRows || consentRows.length === 0) {
    throw { status: 404, message: 'Consent not found' };
  }

  const consent = consentRows[0]!;
  // Accept status 0 (token submitted, migration pending) and 1 (fully accepted)
  if (consent.status !== 0 && consent.status !== 1) {
    throw { status: 403, message: 'Consent is not in a valid status' };
  }

  if (!consent.provider) {
    throw { status: 400, message: 'Consent has no provider set: complete onboarding first' };
  }

  // Load tokens. A legacy plaintext row is sealed in place on the paths that
  // serve the stored token; a refresh seals by writing the rotated pair.
  const { tokens, plaintext, error: tokensError } = await readConsentTokens(supabase, consentId);

  if (tokensError) throw dbError(tokensError, 'The tokens of the provider connection could not be read');
  if (!tokens) {
    throw { status: 401, message: 'No tokens found for this consent: complete OAuth first' };
  }

  // Bokio: private API tokens that don't expire
  if (consent.provider === 'bokio') {
    if (plaintext) await resealConsentTokens(supabase, consentId, tokens);
    return {
      consent,
      accessToken: tokens.access_token as string,
      providerCompanyId: tokens.provider_company_id as string | undefined,
    };
  }

  const refused = options.rejectedAccessToken !== undefined && tokens.access_token === options.rejectedAccessToken;
  const expired = !!tokens.token_expires_at && new Date(tokens.token_expires_at as string) < new Date();

  // Björn Lunden: client credentials, auto-refresh when expired
  if (consent.provider === 'bjornlunden') {
    if (expired || refused) {
      const refreshed = await refreshWithinBudget(() => refreshBjornLundenToken());
      const newExpiresAt = new Date(Date.now() + refreshed.expires_in * 1000).toISOString();

      await queryInExecutionBudget(updateConsentTokens(supabase, consentId, {
        access_token: refreshed.access_token,
        token_expires_at: newExpiresAt,
      }), BY_KEY);

      return {
        consent,
        accessToken: refreshed.access_token,
        providerCompanyId: tokens.provider_company_id as string | undefined,
      };
    }

    if (plaintext) await resealConsentTokens(supabase, consentId, tokens);
    return {
      consent,
      accessToken: tokens.access_token as string,
      providerCompanyId: tokens.provider_company_id as string | undefined,
    };
  }

  // Check expiry (or a refusal of this very token), auto-refresh if needed
  if (expired || refused) {
    // Nothing can renew the grant: only connecting the provider again can.
    // Typed for every provider, so each door answers its reconnect 4xx and
    // marks its run, where a plain object fell through to a generic 500 that
    // the page retried (Visma, 2026-12-15).
    if (!tokens.refresh_token) {
      throw new ProviderCallError('PROVIDER_AUTH_EXPIRED', consent.provider as string,
        `${consent.provider} access token expired without a refresh token`,
        { providerCode: 'refresh_token_missing', credentialRevision: tokens.credential_revision as string | undefined });
    }

    let refreshed: TokenResponse;

    // Fortnox preserves the provider's failure evidence. Other providers keep
    // their legacy refresh classification until their transports are updated.
    try {
      if (consent.provider === 'fortnox') {
        refreshed = await refreshWithinBudget(() => refreshFortnoxToken(getOAuthConfig('fortnox'), tokens.refresh_token as string));
      } else if (consent.provider === 'briox') {
        // Briox /tokenrefresh wants the (expired) access token alongside the
        // refresh token; no app-level config involved. Both tokens rotate:
        // the new refresh_token is persisted below.
        refreshed = await refreshWithinBudget(() => refreshBrioxToken(tokens.refresh_token as string, tokens.access_token as string));
      } else if (consent.provider === 'wint') {
        // WINT rotates the pair on refresh (the response is a full login
        // envelope); the guarded update below persists the new refresh_token.
        refreshed = await refreshWithinBudget(() => refreshWintToken(tokens.refresh_token as string));
      } else {
        refreshed = await refreshWithinBudget(() => refreshVismaToken(getOAuthConfig(consent.provider as string), tokens.refresh_token as string));
      }
    } catch (err) {
      if (err instanceof ExecutionBudgetExceeded || isTimeoutError(err)) throw err;
      checkExecutionBudget();
      if (consent.provider === 'fortnox') {
        const code = classifyProviderError(err) ?? 'PROVIDER_UPSTREAM_ERROR';
        // A competing refresh/reconnect may have made this request obsolete.
        // The completion block RPC also checks this atomically when recording.
        if (code === 'PROVIDER_AUTH_EXPIRED') {
          const { tokens: fresh } = await readConsentTokens(supabase, consentId);
          if (fresh?.access_token && fresh.credential_revision !== tokens.credential_revision) {
            return { consent, accessToken: fresh.access_token as string,
              providerCompanyId: fresh.provider_company_id as string | undefined,
              credentialRevision: fresh.credential_revision as string };
          }
        }
        throw new ProviderCallError(code, 'fortnox', `Fortnox credential resolution failed (${code})`, {
          status: err instanceof FortnoxOAuthError ? err.status : undefined,
          providerCode: err instanceof FortnoxOAuthError ? err.providerCode : undefined,
          retryAfterSeconds: err instanceof FortnoxOAuthError ? err.retryAfterSeconds : undefined,
          credentialRevision: tokens.credential_revision as string,
        });
      }
      const reason = err instanceof Error ? err.message : String(err);
      // A missing/inactive integration license (Fortnox `error_missing_license`)
      // is NOT a revivable token: re-authorizing loops until the customer
      // re-orders the license. Surface it as its own code so the caller shows
      // "activate the license, then reconnect" instead of a bare reconnect.
      const code = isMissingLicenseError(reason)
        ? 'PROVIDER_LICENSE_MISSING'
        : 'PROVIDER_AUTH_EXPIRED';
      log.error(
        `Failed to refresh ${consent.provider} token for consent ${consentId}: ` +
        (code === 'PROVIDER_LICENSE_MISSING'
          ? 'the integration license is missing/inactive'
          : 'the connection must be re-authorized'),
        { reason },
      );
      throw new ProviderCallError(
        code,
        consent.provider as string,
        code === 'PROVIDER_LICENSE_MISSING'
          ? `${consent.provider} integration license missing/inactive; the customer must re-order it before reconnecting`
          : `Token refresh failed for ${consent.provider}; the connection must be re-authorized`,
      );
    }

    const newExpiresAt = new Date(Date.now() + refreshed.expires_in * 1000).toISOString();

    // Optimistic concurrency guard: providers like Briox and Fortnox rotate
    // BOTH tokens on refresh, so two concurrent requests refreshing the same
    // expired pair must not both persist: the second write would overwrite
    // the pair the first request just stored with a possibly-dead one. Fortnox
    // uses a credential revision; other providers retain token_expires_at. If
    // another request rotated, zero rows match and we adopt the stored pair.
    const refreshUpdate = updateConsentTokens(supabase, consentId, {
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token,
      token_expires_at: newExpiresAt,
    });
    // During rollout the token row may still have the legacy schema. Keep its
    // expiry guard and projection until the revision column is available, so
    // deploying before the migration cannot lose a provider-rotated token pair.
    const usesRevision = consent.provider === 'fortnox' && typeof tokens.credential_revision === 'string';
    const guardedUpdate = usesRevision
      ? refreshUpdate.eq('credential_revision', tokens.credential_revision as string)
      : refreshUpdate.eq('token_expires_at', tokens.token_expires_at as string);
    const { data: updatedRows, error: updateError } = await queryInExecutionBudget(usesRevision
      // consent_id is the table's PRIMARY KEY: there is no `id` column.
      // Selecting `id` here makes Postgres reject the whole statement
      // ("column provider_consent_tokens.id does not exist"), which surfaces as
      // updateError and is misreported as "rotated tokens could not be saved"
      // AFTER the provider already rotated, permanently breaking the consent.
      ? guardedUpdate.select('consent_id, credential_revision')
      : guardedUpdate.select('consent_id'), BY_KEY);

    if (updateError) {
      // The provider has ALREADY rotated the tokens but we failed to persist
      // the new pair: the stored pair is now dead and every later call on
      // this consent will fail. Log loudly; the only recovery is to
      // disconnect and re-enter the provider credentials.
      log.error(
        `Failed to persist rotated ${consent.provider} tokens for consent ${consentId}: ` +
        'the stored credentials are now invalid and the consent will break',
        { reason: updateError.message },
      );
      throw {
        status: 500,
        message:
          'Token refresh succeeded at the provider but the rotated tokens could not be saved. ' +
          'The stored credentials are no longer valid: disconnect the provider and re-enter the credentials.',
      };
    }

    if (!updatedRows || updatedRows.length === 0) {
      // Lost the refresh race: a concurrent request already rotated and
      // persisted a fresh pair. Use those tokens as-is: calling the provider
      // refresh endpoint again here would invalidate the winner's pair.
      const { tokens: fresh } = await readConsentTokens(supabase, consentId);
      if (fresh?.access_token) {
        return {
          consent,
          accessToken: fresh.access_token as string,
          providerCompanyId: (fresh.provider_company_id ?? tokens.provider_company_id) as
            | string
            | undefined,
          credentialRevision: fresh.credential_revision as string | undefined,
        };
      }
      // Token row vanished mid-flight (disconnect?) or could not be read: fall
      // through to our own refreshed pair, which the provider still considers
      // the latest one.
    }

    const saved = updatedRows?.[0];
    return {
      consent,
      accessToken: refreshed.access_token,
      providerCompanyId: tokens.provider_company_id as string | undefined,
      credentialRevision: saved && 'credential_revision' in saved ? saved.credential_revision as string : undefined,
    };
  }

  return {
    consent,
    accessToken: tokens.access_token as string,
    providerCompanyId: tokens.provider_company_id as string | undefined,
    // A reseal moves the revision; hand out the one the row has now.
    credentialRevision: plaintext
      ? await resealConsentTokens(supabase, consentId, tokens)
      : tokens.credential_revision as string | undefined,
  };
}

/** Never rotate a token unless there is time left to save the returned pair. */
async function refreshWithinBudget(refresh: () => Promise<TokenResponse>): Promise<TokenResponse> {
  const budget = currentExecutionBudget();
  if (!budget) return refresh();
  const persistenceReserve = 5_000;
  if (budget.deadline - Date.now() < OAUTH_TIMEOUT_MS + persistenceReserve) {
    throw new ExecutionBudgetExceeded('credential-refresh');
  }
  return withExecutionDeadline(budget.deadline - persistenceReserve, 'credential-refresh', refresh);
}
