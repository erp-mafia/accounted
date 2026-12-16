import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildFortnoxAuthUrl,
  fortnoxConsentScopes,
  fortnoxScopeFlag,
  FORTNOX_DOCUMENT_SCOPES,
  FORTNOX_DOCUMENT_SCOPES_APPROVED,
  FORTNOX_ASSET_SCOPES,
  FORTNOX_ASSET_SCOPES_APPROVED,
} from '../oauth';

const CONFIG = {
  clientId: 'client-id',
  clientSecret: 'client-secret',
  redirectUri: 'https://accounted.example.test/callback',
};

const scopesOf = (url: string) => new Set(new URL(url).searchParams.get('scope')?.split(' ') ?? []);

describe('Fortnox OAuth scopes', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // Every login asks for the attachment scopes, so a migration brings the
  // files on the verifikat without a second Fortnox login. They need no
  // licence the base scopes do not: Archive is "Any", File Connection is
  // "Bokföring or Anläggning or Arkivplats", and supplier already needs
  // Bokföring (Fortnox developer docs, Scopes).
  it('asks for archive and connectfile in every login while the registration carries them', () => {
    const scopes = scopesOf(buildFortnoxAuthUrl(CONFIG));

    expect(scopes).toContain('bookkeeping');
    expect(scopes).toContain('supplier');
    expect(scopes).toContain('archive');
    expect(scopes).toContain('connectfile');
  });

  // Pins the 2026-08-13 incident: a scope the registered app lacks makes
  // Fortnox reject the authorize request with invalid_scope before login. A
  // registration without them (a self-hosted app) must still connect.
  it('leaves archive and connectfile out when the registration lacks them', async () => {
    vi.stubEnv('FORTNOX_DOCUMENT_SCOPES_APPROVED', 'false');
    vi.resetModules();
    const oauth = await import('../oauth');

    const scopes = scopesOf(oauth.buildFortnoxAuthUrl(CONFIG));
    expect(scopes).toContain('bookkeeping');
    expect(scopes).not.toContain('archive');
    expect(scopes).not.toContain('connectfile');
  });

  // The document-import error message is derived from this flag, so that a
  // user is never told to reconnect for a permission the connect request does
  // not ask for. Flipping it here without enabling the scopes in the Fortnox
  // Developer Portal reintroduces the 2026-08-13 invalid_scope outage.
  it('has the document scopes approved in the portal, and names both of them', () => {
    expect(FORTNOX_DOCUMENT_SCOPES_APPROVED).toBe(true);
    expect(FORTNOX_DOCUMENT_SCOPES).toEqual(['archive', 'connectfile']);
  });

  // The env override exists for self-hosted deployments running their own
  // Fortnox app, whose portal registration differs from hosted's. Unset (or
  // empty, which is how a commented-out .env line arrives) means the hosted
  // default; anything but the string "true" is false, so a typo fails toward
  // not requesting a scope rather than toward invalid_scope at authorize.
  it('lets env override the hosted scope-approval defaults', () => {
    expect(fortnoxScopeFlag(undefined, true)).toBe(true);
    expect(fortnoxScopeFlag(undefined, false)).toBe(false);
    expect(fortnoxScopeFlag('', true)).toBe(true);
    expect(fortnoxScopeFlag('true', false)).toBe(true);
    expect(fortnoxScopeFlag(' true ', false)).toBe(true);
    expect(fortnoxScopeFlag('false', true)).toBe(false);
    expect(fortnoxScopeFlag('yes', true)).toBe(false);
  });

  // The asset register scope is gated on its own portal approval. While the
  // flag is false, no consent may request it: an unapproved scope in the
  // authorize request is rejected with invalid_scope BEFORE login (the same
  // outage mode the document flag above guards against).
  it('keeps the asset scope out of every consent until the portal approves it', () => {
    expect(FORTNOX_ASSET_SCOPES).toEqual(['assets']);
    if (FORTNOX_ASSET_SCOPES_APPROVED) {
      expect(fortnoxConsentScopes()).toContain('assets');
    } else {
      expect(fortnoxConsentScopes()).not.toContain('assets');
    }
  });

  it('asks for no scope twice', () => {
    const scopes = fortnoxConsentScopes();
    expect(new Set(scopes).size).toBe(scopes.length);
  });

  it('requests exactly the scopes passed in', () => {
    const scopes = scopesOf(buildFortnoxAuthUrl(CONFIG, { scopes: ['bookkeeping', ...FORTNOX_DOCUMENT_SCOPES] }));

    expect([...scopes]).toEqual(['bookkeeping', 'archive', 'connectfile']);
  });
});
