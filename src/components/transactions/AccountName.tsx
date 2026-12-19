import { ACCOUNT_NAME_CLASS } from './list-widths'

/**
 * A row's account in the Konto column, "Länsförsäkringar Bank ••1234" (a bank
 * and its tail, lib/cash-accounts/labels.ts). In a narrow list the bank's name
 * is cut and the tail never is: it tells two accounts at one bank apart.
 */
export function AccountName({ label }: { label: string | null }) {
  if (!label) return null
  const tailAt = label.lastIndexOf(' ') + 1
  return (
    <span className={ACCOUNT_NAME_CLASS}>
      {tailAt > 0 && <span className="truncate">{label.slice(0, tailAt)}</span>}
      <span className="shrink-0">{label.slice(tailAt)}</span>
    </span>
  )
}
