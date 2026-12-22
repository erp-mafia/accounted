import type { TransferRefusal } from './transfer-plan'

export const northmillTransferRefusals: Record<TransferRefusal, [string, string]> = {
  savings_immediate_only: ['Uttag från sparkontot genomförs direkt. Välj dagens datum.', 'Savings withdrawals are immediate. Choose today.'],
  savings_message_too_long: ['Meddelandet får vara högst 12 tecken vid uttag från sparkontot.', 'The message of a savings withdrawal can have at most 12 characters.'],
  savings_own_destination_required: ['Uttag från sparkontot kan bara göras till företagskontot hos Northmill.', 'Savings withdrawals can only go to the business account at Northmill.'],
  invalid_input: ['Kontrollera överföringens uppgifter.', 'Check the transfer details.'],
  past_date: ['Betalningsdatumet får inte ligga i det förflutna.', 'The payment date cannot be in the past.'],
  account_not_found: ['Ett valt konto finns inte i företaget.', 'A selected account does not belong to this company.'],
  mapping_required: ['Båda kontona i en intern överföring måste vara mappade till aktiva bokföringskonton. Kontrollera även frånkontots koppling.', 'Both accounts in an internal transfer must map to active ledger accounts. Also check the source account mapping.'],
  account_disabled: ['Ett valt konto är inaktiverat.', 'A selected account is disabled.'],
  not_sek: ['Överföringen stöder för närvarande bara konton i SEK.', 'Transfers currently support SEK accounts only.'],
  not_northmill: ['Välj ett aktivt Northmill-konto som frånkonto.', 'Choose an active Northmill account to transfer from.'],
  same_account: ['Från- och tillkontot måste vara olika bankkonton med olika bokföringskonton.', 'The source and destination must be different bank accounts with different ledger accounts.'],
  routing_missing: ['Kontots bankuppgifter saknas eller kan inte bekräftas mot bankens kontoidentitet. Kontrollera kontokopplingen.', 'Bank details are missing or cannot be confirmed against the bank account identity. Check the account mapping.'],
  recipient_invalid: ['Kontrollera mottagarens clearingnummer och kontonummer.', 'Check the recipient clearing and account numbers.'],
  payout_type_required: ['Välj vad utbetalningen gäller.', 'Choose what the payout is for.'],
  payout_type_employee: ['Kontot tillhör en anställd. Välj om utbetalningen gäller utlägg, aktieutdelning eller löneskuld.', 'The account belongs to an employee. Choose whether the payout is for expenses, a dividend or unpaid salary.'],
  payout_employee_required: ['Välj den anställda som utbetalningen gäller. Kontot ska vara det som står på den anställdas kort.', 'Choose the employee the payout is for. The account must be the one on the employee card.'],
  payout_not_covered: ['Beloppet är större än vad som finns kvar att betala ut av den valda typen enligt bokföringen. Ingen betalning skickas.', 'The amount exceeds what the books show is left to pay out of the chosen type. No payment is sent.'],
  mapping_changed: ['Kontokopplingen har ändrats. Granska överföringen igen före signering.', 'The account mapping changed. Review the transfer again before signing.'],
}
