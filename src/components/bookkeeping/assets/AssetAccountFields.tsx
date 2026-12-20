'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import { Label } from '@/components/ui/label'
import { HelpPopover } from '@/components/ui/help-popover'
import { ChevronRightIcon } from '@/components/icons'
import { useAccounts } from '@/lib/reference-data/hooks'
import { useBasCatalog } from '@/lib/hooks/use-bas-catalog'
import {
  ASSET_ACCOUNT_FIELDS,
  BAS_RANGES_BY_CATEGORY,
  isBasFreeAccountName,
  offeredAssetAccount,
  type AssetAccountField,
  type AssetAccountIssue,
} from '@/lib/bokslut/assets/asset-account-ranges'
import type { AssetCategory } from '@/types'

/** The accounts in the dialog. Empty is the category default on a create
 *  and the stored account on an edit: the server decides either way. */
export type AssetAccountDraft = Record<AssetAccountField, string>

export const EMPTY_ASSET_ACCOUNTS: AssetAccountDraft = { asset: '', accumulated: '', expense: '' }

const LABEL_KEYS = {
  asset: 'accounts.asset_label',
  accumulated: 'accounts.accumulated_label',
  expense: 'accounts.expense_label',
} as const

/** An issue of typedAssetAccountIssues, said in the dialog's language. */
export function useAssetAccountIssueMessage(): (issue: AssetAccountIssue) => string {
  const t = useTranslations('assets')
  return (issue) =>
    issue.kind === 'same'
      ? t('accounts.error_same')
      : t('accounts.error_range', { label: t(LABEL_KEYS[issue.field]), from: issue.range[0], to: issue.range[1] })
}

interface AssetAccountFieldsProps {
  category: AssetCategory
  value: AssetAccountDraft
  onChange: (next: AssetAccountDraft) => void
  /** The accounts the fields start from: a value that differs keeps the block open. */
  baseline: AssetAccountDraft
  /** Text in an empty field; the category default when not given. */
  placeholders?: Partial<AssetAccountDraft>
  /** Where the reset button takes the fields, and its text: the picker
   *  cannot be emptied by typing, so this is the way back to the defaults. */
  resetTo: AssetAccountDraft
  resetLabel: string
  /** Whether the own-development group 101 is on offer: where the mark
   *  follows the account (an edit under K3), not where a tick decides it. */
  ownDevelopment: boolean
  /** The disclosure's text; "Välj egna konton" when not given. */
  disclosure?: string
  locked?: boolean
  idPrefix: string
}

/**
 * The anskaffningskonto, ackumulerade-avskrivningar-konto and
 * avskrivningskonto of an asset, behind a disclosure: most assets keep the
 * category default. Each picker offers the company's accounts and the BAS
 * accounts inside the category's window, on their own side of the pair
 * (offeredAssetAccount), so a company that comes from another system keeps
 * its own accounts, such as the pre-2026 installationer on 1230/1239/7833 or
 * land on 1131. A BAS account missing from the chart is added on save
 * (ensureAssetAccountsInChart), except a BAS 2026 fritt konto; deactivated
 * accounts are not offered, as that path never reactivates one.
 */
export function AssetAccountFields({
  category,
  value,
  onChange,
  baseline,
  placeholders,
  resetTo,
  resetLabel,
  ownDevelopment,
  disclosure,
  locked = false,
  idPrefix,
}: AssetAccountFieldsProps) {
  const t = useTranslations('assets')
  const [expanded, setExpanded] = useState(false)
  const changed = ASSET_ACCOUNT_FIELDS.some((field) => value[field] !== baseline[field])
  // A chosen account is never hidden behind the disclosure.
  const open = expanded || changed

  const { accounts } = useAccounts()
  const { catalog } = useBasCatalog()
  const ranges = BAS_RANGES_BY_CATEGORY[category]
  const offered = useMemo(
    () =>
      Object.fromEntries(
        ASSET_ACCOUNT_FIELDS.map((field) => {
          const offers = (account: { account_number: string }) =>
            offeredAssetAccount(category, field, account.account_number, { ownDevelopment })
          return [
            field,
            {
              accounts: accounts.filter(offers),
              catalog: catalog.filter((account) => offers(account) && !isBasFreeAccountName(account.account_name)),
            },
          ]
        }),
      ) as Record<AssetAccountField, { accounts: typeof accounts; catalog: typeof catalog }>,
    [accounts, catalog, category, ownDevelopment],
  )
  // The account's name after its number: the company's own name first, the
  // BAS name for an account that is added on save. Looked up beyond what is
  // offered, so a stored account outside the offer still shows its name.
  const nameOf = (field: AssetAccountField): string | undefined => {
    const number = value[field]
    if (!number) return undefined
    return (
      accounts.find((account) => account.account_number === number)?.account_name ??
      catalog.find((account) => account.account_number === number)?.account_name
    )
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        aria-expanded={false}
        className="inline-flex items-center gap-2 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
      >
        <ChevronRightIcon className="h-3.5 w-3.5" aria-hidden="true" />
        <span className="tabular-nums">{disclosure ?? t('accounts.disclosure')}</span>
      </button>
    )
  }

  return (
    <div className="space-y-3 rounded-lg p-4 bg-control shadow-raised">
      <div className="flex items-center gap-2">
        <p className="text-sm font-medium">{t('accounts.title')}</p>
        {!locked && <HelpPopover>{t('accounts.hint')}</HelpPopover>}
      </div>
      {ASSET_ACCOUNT_FIELDS.map((field) => {
        const id = `${idPrefix}-account-${field}`
        return (
          <div key={field} className="space-y-1.5">
            <Label htmlFor={id}>{t(LABEL_KEYS[field])}</Label>
            <AccountCombobox
              id={id}
              value={value[field]}
              accounts={offered[field].accounts}
              catalog={offered[field].catalog}
              notActivatedLabel={t('accounts.not_activated')}
              inlineName={nameOf(field)}
              placeholder={placeholders?.[field] || t('accounts.default_placeholder')}
              disabled={locked}
              onChange={(next) => onChange({ ...value, [field]: next.trim() })}
            />
            <p className="text-xs tabular-nums text-muted-foreground">
              {t('accounts.range', { from: ranges[field][0], to: ranges[field][1] })}
            </p>
          </div>
        )
      })}
      {locked ? (
        <p className="text-xs text-muted-foreground">{t('accounts.locked')}</p>
      ) : (
        ASSET_ACCOUNT_FIELDS.some((field) => value[field] !== resetTo[field]) && (
          <button
            type="button"
            onClick={() => onChange(resetTo)}
            className="text-xs text-muted-foreground underline-offset-[3px] transition-colors duration-150 hover:text-foreground hover:underline"
          >
            {resetLabel}
          </button>
        )
      )}
    </div>
  )
}
