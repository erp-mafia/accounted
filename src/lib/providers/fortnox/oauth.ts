import { executionBudgetSignal } from '@/lib/http/execution-budget';
import { FORTNOX_AUTH_URL, FORTNOX_TOKEN_URL } from './config';
import type { OAuthConfig, TokenResponse } from '../types';
import { FortnoxOAuthError } from './oauth-error';
import {
  fetchWithTimeout,
  OAUTH_TIMEOUT_MS,
} from '@/lib/http/fetch-with-timeout';

const BASE_SCOPES = [
  'companyinformation',
  'invoice',
  'supplierinvoice',
  'customer',
  'supplier',
  'bookkeeping',
];

/** Arkivplats + Koppla filer: what the voucher attachment import reads. */
export const FORTNOX_DOCUMENT_SCOPES = ['archive', 'connectfile'];

/**
 * Scope-approval flags describe the FORTNOX APP REGISTRATION, not the code:
 * whether the app in the Fortnox Developer Portal carries a given scope.
 * Requesting a scope the registration lacks makes the authorize endpoint
 * reject with invalid_scope BEFORE login (it happened when the
 * ordinary connect carried unapproved scopes and every Fortnox connection
 * died), and claiming a scope the connect never asks for sends users into a
 * reconnect loop that cannot succeed (support case 2026-08-20).
 *
 * The defaults below describe the hosted deployment's registration
 * (integration 39254). A self-hosted deployment runs its OWN Fortnox app
 * (FORTNOX_CLIENT_ID in .env), whose registration will differ, so each flag
 * can be overridden with an env var of the same name: "true" or "false",
 * unset means the hosted default. Without the override, self-hosters whose
 * registration differs from hosted's would have to patch this file.
 */
export function fortnoxScopeFlag(
  envValue: string | undefined,
  hostedDefault: boolean,
): boolean {
  // Trimmed: a stray space in a hand-edited .env line must not silently
  // flip a scope off and read as a missing feature.
  const value = envValue?.trim();
  if (value === undefined || value === '') return hostedDefault;
  return value === 'true';
}

/**
 * Whether the registered Fortnox app has Arkivplats and Koppla filer enabled.
 * Hosted default true since 2026-08-21, when the portal registration was
 * confirmed to carry both; set the env var to false the moment a registration
 * loses them, rather than leaving the underlag reconnect pointed at a scope
 * Fortnox will refuse.
 *
 * It gates the document scopes in every consent below and the document-import
 * error message together: a user is never told to reconnect for a permission
 * we don't ask for.
 */
export const FORTNOX_DOCUMENT_SCOPES_APPROVED: boolean = fortnoxScopeFlag(
  process.env.FORTNOX_DOCUMENT_SCOPES_APPROVED,
  true,
);

/** The asset register (anläggningsregistret): what the asset import reads. */
export const FORTNOX_ASSET_SCOPES = ['assets'];

/**
 * Whether the registered Fortnox app has the Assets scope (Anläggningsregister)
 * enabled. Hosted default false until the portal registration is confirmed to
 * carry it.
 *
 * When true, every consent requests the scope. A consent minted without the
 * scope degrades gracefully: the migration reports assets as skipped instead
 * of failing (see arcim-migration import-assets).
 */
export const FORTNOX_ASSET_SCOPES_APPROVED: boolean = fortnoxScopeFlag(
  process.env.FORTNOX_ASSET_SCOPES_APPROVED,
  false,
);

/**
 * The scopes every Fortnox consent is minted with: the first connect, a
 * renewal of a dead token and the underlag reconnect all ask for the same set.
 *
 * The document scopes ride along whenever the registration carries them, so a
 * migration brings the files on the verifikat without a second login. They add
 * no licence the base scopes do not already need: Fortnox lists Archive as
 * "Any" and File Connection as "Bokföring or Anläggning or Arkivplats"
 * (developer docs, Scopes), and supplier and supplierinvoice already require
 * Bokföring.
 *
 * One set for every login, because the OAuth callback overwrites the consent's
 * tokens in place: a login that asked for less would take back what an
 * earlier one granted.
 */
export function fortnoxConsentScopes(): string[] {
  const scopes = [...BASE_SCOPES];
  if (FORTNOX_DOCUMENT_SCOPES_APPROVED) scopes.push(...FORTNOX_DOCUMENT_SCOPES);
  if (FORTNOX_ASSET_SCOPES_APPROVED) scopes.push(...FORTNOX_ASSET_SCOPES);
  return scopes;
}

export function buildFortnoxAuthUrl(
  config: OAuthConfig,
  options?: { scopes?: string[]; state?: string },
): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    access_type: 'offline',
  });

  const scopes = options?.scopes?.length
    ? options.scopes
    : fortnoxConsentScopes();
  params.set('scope', scopes.join(' '));

  if (options?.state) {
    params.set('state', options.state);
  }

  return `${FORTNOX_AUTH_URL}?${params.toString()}`;
}

function basicAuthHeader(config: OAuthConfig): string {
  const encoded = btoa(`${config.clientId}:${config.clientSecret}`);
  return `Basic ${encoded}`;
}

export async function exchangeFortnoxCode(
  config: OAuthConfig,
  code: string,
): Promise<TokenResponse> {
  const response = await fetchWithTimeout(
    FORTNOX_TOKEN_URL,
    {
      method: 'POST',
      signal: executionBudgetSignal(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: basicAuthHeader(config),
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.redirectUri,
      }).toString(),
    },
    { timeoutMs: OAUTH_TIMEOUT_MS, description: 'Fortnox token exchange' },
  );

  if (!response.ok) {
    throw await FortnoxOAuthError.fromResponse(response, 'exchange');
  }

  return response.json() as Promise<TokenResponse>;
}

export async function refreshFortnoxToken(
  config: OAuthConfig,
  refreshToken: string,
): Promise<TokenResponse> {
  if (!config.clientId.trim() || !config.clientSecret.trim()) {
    throw new FortnoxOAuthError('refresh', 0, 'invalid_client');
  }
  const response = await fetchWithTimeout(
    FORTNOX_TOKEN_URL,
    {
      method: 'POST',
      signal: executionBudgetSignal(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: basicAuthHeader(config),
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }).toString(),
    },
    { timeoutMs: OAUTH_TIMEOUT_MS, description: 'Fortnox token refresh' },
  );

  if (!response.ok) {
    throw await FortnoxOAuthError.fromResponse(response, 'refresh');
  }

  return response.json() as Promise<TokenResponse>;
}
