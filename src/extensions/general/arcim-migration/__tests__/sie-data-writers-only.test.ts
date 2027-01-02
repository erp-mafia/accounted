import { describe, it, expect, vi } from 'vitest'

/**
 * GET /sie-data archives every fetched SIE file in the company's sie-files
 * folder (archiveSIEIntakeText), and that bucket takes uploads from the
 * roles that may import only (20261207090000). The route therefore declares
 * requireWrite: the dispatcher refuses a viewer before any provider call,
 * instead of the archive failing as if storage were down. The import step
 * that reads the archived file, POST /import-sie, is a write method without
 * viewerMay, which the dispatcher refuses to a viewer by default.
 */

vi.mock('../lib/migration-orchestrator', () => ({ executeMigration: vi.fn() }))
vi.mock('../lib/provider-client', () => ({
  createConsent: vi.fn(),
  getConsent: vi.fn(),
  listConsents: vi.fn(),
  generateOtc: vi.fn(),
  consumeOAuthState: vi.fn(),
  getAuthUrl: vi.fn(),
  exchangeAuthToken: vi.fn(),
  submitProviderToken: vi.fn(),
  acceptConsent: vi.fn(),
  deleteConsent: vi.fn(),
  resolveConsent: vi.fn(),
  fetchCompanyInfoDirect: vi.fn(),
  ProviderTokenInvalidError: class ProviderTokenInvalidError extends Error {},
  ConsentNotFoundError: class ConsentNotFoundError extends Error {},
}))

import { arcimMigrationExtension } from '../index'

const route = (method: string, path: string) =>
  (arcimMigrationExtension.apiRoutes ?? []).find((r) => r.method === method && r.path === path)!

describe('the provider migration archives SIE files for writers only', () => {
  it('GET /sie-data refuses a viewer before the handler runs', () => {
    expect(route('GET', '/sie-data')).toMatchObject({ requireWrite: true })
  })

  it('refuses a viewer the provider reads of the migration review before the handler runs', () => {
    expect(route('GET', '/unmatched-documents')).toMatchObject({ requireWrite: true })
    expect(route('GET', '/migration-jobs/vat-document')).toMatchObject({ requireWrite: true })
  })

  it('refuses a viewer the historical receivable findings, which decrypt the job\'s source data', () => {
    expect(route('GET', '/migration-jobs/historical-findings')).toMatchObject({ requireWrite: true })
  })

  it('POST /import-sie keeps the default viewer refusal of a write method', () => {
    const importSie = route('POST', '/import-sie')
    expect(importSie).toBeDefined()
    expect(importSie).not.toHaveProperty('viewerMay')
  })
})
