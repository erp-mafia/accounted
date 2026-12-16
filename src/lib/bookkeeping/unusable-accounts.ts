import { getBASReference } from './bas-reference'
import type { StructuredErrorRemediation } from '@/lib/errors/structured-errors'

/** Accounts a booking names that the company's chart cannot take. */
export interface UnusableAccounts {
  /** Not in the chart at all. */
  missing?: readonly string[]
  /** In the chart, but deactivated. */
  inactive?: readonly string[]
}

/**
 * The refusal, for the doors that throw: the Swedish sentence as the message
 * (the approval shows it as is), the English one on messageEn and the call
 * that resolves it on remediation (get-structured-error.ts reads all three).
 */
export class UnusableAccountsError extends Error {
  constructor(
    readonly code: string,
    messageSv: string,
    readonly messageEn: string,
    readonly remediation: StructuredErrorRemediation,
  ) {
    super(messageSv)
    this.name = 'UnusableAccountsError'
  }
}

const quoted = (accounts: readonly string[]): string => `[${accounts.map((account) => `"${account}"`).join(', ')}]`

/**
 * What to do about them, said once for every door an agent books through: the
 * single categorization's account_override (./account-override.ts) and the
 * lines of a bulk booking (lib/operations/transactions.ts).
 *
 * The number is the caller's choice of where the purchase belongs, so one that
 * is a standard BAS account is kept. A proposal books on it as it is: the
 * approval adds it to the chart (./accounts-on-approval.ts), so only a door
 * that books without a person approving refuses it, and names both ways:
 * staging the booking, or adding the account first. Told only that it is
 * missing, with another account offered as the way out, an agent books on one
 * that happens to be active. A number outside the chart and BAS 2026 has no
 * step but creating it, with the name and type only the company knows. A
 * deactivated account was turned off by somebody, so the user is asked before
 * it comes back.
 */
export function unusableAccountsError(code: string, accounts: UnusableAccounts): UnusableAccountsError {
  const missing = [...new Set(accounts.missing ?? [])]
  const inactive = [...new Set(accounts.inactive ?? [])]
  const inBas = missing.filter((account) => getBASReference(account))
  const unknown = missing.filter((account) => !getBASReference(account))

  const sv: string[] = []
  const en: string[] = []
  if (inBas.length > 0) {
    const many = inBas.length > 1
    sv.push(
      `Konto ${inBas.join(', ')} finns inte i kontoplanen än, men i BAS 2026. ` +
        `Behåll ${many ? 'kontona: ett förslag som en person godkänner lägger till dem. Annars aktivera dem' : 'kontot: ett förslag som en person godkänner lägger till det. Annars aktivera det'} först (gnubok_activate_accounts). Byt inte konto för att det saknas.`,
    )
    en.push(
      (many
        ? `Accounts ${inBas.join(', ')} are not in the chart of accounts yet, but are standard BAS 2026 accounts. Keep them: staged for approval, the booking adds them when a person approves. To book without approval, activate them`
        : `Account ${inBas[0]} is not in the chart of accounts yet, but is a standard BAS 2026 account. Keep it: staged for approval, the booking adds it when a person approves. To book without approval, activate it`) +
        ` first with gnubok_activate_accounts (account_numbers ${quoted(inBas)}). Do not pick another account because this one is missing.`,
    )
  }
  if (inactive.length > 0) {
    const many = inactive.length > 1
    sv.push(`Konto ${inactive.join(', ')} är ${many ? 'inaktiva' : 'inaktivt'} i kontoplanen. Ska ${many ? 'de användas, aktivera dem' : 'det användas, aktivera det'} igen först (gnubok_activate_accounts).`)
    en.push(
      `${many ? `Accounts ${inactive.join(', ')} are` : `Account ${inactive[0]} is`} deactivated in the chart of accounts. ` +
        `Ask the user: if ${many ? 'they are' : 'it is'} to be used, reactivate with gnubok_activate_accounts (account_numbers ${quoted(inactive)}).`,
    )
  }
  if (unknown.length > 0) {
    const many = unknown.length > 1
    sv.push(`Konto ${unknown.join(', ')} finns inte i kontoplanen och inte i BAS 2026. Kontrollera numret. Stämmer det, skapa kontot först (gnubok_create_account).`)
    en.push(
      `${many ? `Accounts ${unknown.join(', ')} are` : `Account ${unknown[0]} is`} in neither the chart of accounts nor BAS 2026. ` +
        'Check the number; if it is right, create the account first with gnubok_create_account.',
    )
  }

  const activate = [...inBas, ...inactive]
  const remediation: StructuredErrorRemediation =
    activate.length > 0
      ? {
          description:
            'Stage this call (if your client does not list the tool: ' +
            `gnubok_stage_tool({ tool: "gnubok_activate_accounts", arguments: { account_numbers: ${quoted(activate)} } }), or gnubok_call_tool with the same arguments). ` +
            'Once it is approved, send the refused call again with the same account. ' +
            'Without the right to change the chart, ask the user to activate the account in Accounted under Kontoplan (/chart-of-accounts).',
          tool: 'gnubok_activate_accounts',
          args: { account_numbers: activate },
        }
      : {
          description:
            'Create the account (a number outside BAS needs its name, type and normal balance: ask the user). Once it is approved, send the refused call again.',
          tool: 'gnubok_create_account',
          ...(unknown.length === 1 ? { args: { account_number: unknown[0] } } : {}),
        }

  return new UnusableAccountsError(code, sv.join(' '), en.join(' '), remediation)
}
