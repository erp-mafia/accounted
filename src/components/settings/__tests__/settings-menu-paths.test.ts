/**
 * Texts that send people to a settings page name the page as the settings
 * menu shows it. The menu was relabelled on 2026-11-16 (Företag became
 * Företaget → Företagsuppgifter, Allmänt under Bokföring became Bokföring),
 * the Skatteverket connection is a row under Kopplingar, and no section is
 * called Skatt, Fakturering or Konto; these texts still used those names.
 *
 * Each path is checked against the real menu: the assistant's menu trail for
 * the page (ui-map.ts, built from settings-sections.ts and the rail's
 * labels), in sv and en. A text names the page with its group
 * (Inställningar → Bokföring och skatt → Bokföring) or by its row alone
 * (Inställningar → Bokföring), as settings-menu-paths-in-code.test.ts allows
 * for the texts written in code; a page under a hub keeps the hub
 * (Inställningar → Källor → Skatteverket). A renamed or moved page fails
 * here instead of reaching a user as a dead direction.
 */
import { describe, it, expect } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { loadUiLabels, menuTrail } from '@/lib/agent/ask/ui-map'
import { gateContext } from '@/lib/agent/ask/__tests__/ui-fixture'

/** Message key, and the settings page that holds what the text sends people to change. */
const TEXTS: ReadonlyArray<readonly [string, string]> = [
  // The company's organisation number and säte: Företagsuppgifter.
  ['supplier_payment_files.debtor_missing_org_link', '/settings/company'],
  ['annualReportStudio.registered_office_fetched_description', '/settings/company'],
  // Disconnecting and reconnecting Skatteverket: Källor → Skatteverket.
  ['salary_agi.missing_scope_description', '/settings/skatteverket'],
  ['salary_agi.kvittens_scope_description', '/settings/skatteverket'],
  ['reconciliation.v2_verdict_no_skv_saldo', '/settings/skatteverket'],
  ['reconciliation.v2_verdict_skv_not_connected', '/settings/skatteverket'],
  // Removing, renaming, switching on or off and making primary a bank
  // account: its one home, Pengar → Konton och saldo.
  ['settings_voucher_series.archive_offer_body', '/accounts'],
  ['settings_voucher_series.per_account_help', '/accounts'],
  ['settings_salary.paying_account_help', '/accounts'],
  ['salary_payments.pays_from_help', '/accounts'],
  ['settings_bank_payments.no_accounts_hint', '/accounts'],
  // What the accounts page sends elsewhere: what an account prints and its series.
  ['accounts_v2.help', '/settings/invoicing'],
  ['accounts_v2.help', '/settings/bookkeeping'],
  // The banks' ids for payment files: Källor → Betalningar via banken.
  ['supplier_payment_files.debtor_missing_ids_link', '/settings/bank-payments'],
  ['salary_payments.missing_ids_link', '/settings/bank-payments'],
  ['salary_payments.steps_pain001_swedbank', '/settings/bank-payments'],
  // A bank account's IBAN and its currency default: Bankkonton för kundfakturor on Fakturor.
  ['invoice_editor_pay.foreign_missing_no_iban', '/settings/invoicing'],
  ['invoice_editor_pay.foreign_open_settings', '/settings/invoicing'],
  // The person's own analytics choice: Ditt konto.
  ['legal_acceptance.analytics_help', '/settings/account'],
]

function text(messages: unknown, key: string): string {
  const value = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], messages)
  if (typeof value !== 'string') throw new Error(`no message ${key}`)
  return value
}

describe.each([
  ['sv', sv],
  ['en', en],
] as const)('texts name the settings page as the menu shows it (%s)', (locale, messages) => {
  it.each(TEXTS)('%s', async (key, route) => {
    const trail = menuTrail(route, { ctx: gateContext(), labels: await loadUiLabels(locale) })
    expect(trail, route).not.toBeNull()
    const named = (labels: string[]) => labels.filter((label, i) => label !== labels[i - 1]).join(' → ')
    const withGroup = named(trail!)
    const rowAlone = named([trail![0], ...trail!.slice(2)])

    expect([withGroup, rowAlone].some((path) => text(messages, key).includes(path)), `${withGroup} or ${rowAlone}`).toBe(true)
  })
})
