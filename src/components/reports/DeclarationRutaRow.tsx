'use client'

import { useId, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { ChevronDownIcon, ChevronRightIcon } from '@/components/icons'
import { AccountNumber } from '@/components/ui/account-number'
import { cn, formatCurrency } from '@/lib/utils'

export interface DeclarationAccountLine {
  accountNumber: string
  accountName: string
  amount: number
}

/**
 * Default formatter: whole kronor, matching the filed SRU values. Truncation,
 * not rounding: SFL "öretal faller bort" and the NE/INK2 SRU generators drop
 * öre with Math.trunc, so the UI must agree with the filed figures. Callers
 * that need öre pass their own formatter.
 */
export function formatWholeKronor(n: number): string {
  // + 0 normalizes -0 (Math.trunc(-0.3) is -0, which sv-SE renders "−0").
  return formatCurrency(Math.trunc(n) + 0, 'SEK', { maximumFractionDigits: 0 })
}

/**
 * One expandable declaration row (NE-bilaga, INK2): ruta code chip, label,
 * signed amount, and a per-account breakdown behind a keyboard-accessible
 * toggle. Replaces the copy-pasted <tr onClick> rows that had no keyboard
 * path, no aria-expanded, and double-encoded signs.
 *
 * `amount` is the SIGNED display value: expense callers pass the negated
 * value instead of an isExpense flag, so a credit-balance expense renders
 * with its true sign. Composes inside the Table primitive's TableBody.
 */
export function DeclarationRutaRow({
  code,
  label,
  amount,
  accounts = [],
  hideWhenZero = true,
  formatAmount = formatWholeKronor,
}: {
  code: string
  label: string
  amount: number
  accounts?: DeclarationAccountLine[]
  hideWhenZero?: boolean
  formatAmount?: (n: number) => string
}) {
  const t = useTranslations('reports')
  const [expanded, setExpanded] = useState(false)
  const panelId = useId()

  if (amount === 0 && accounts.length === 0 && hideWhenZero) return null

  const hasAccounts = accounts.length > 0

  return (
    <>
      <tr
        className={`border-b-hairline ${hasAccounts ? 'cursor-pointer hover:bg-secondary/35 transition-colors' : ''}`}
        onClick={() => hasAccounts && setExpanded((v) => !v)}
      >
        <td className="py-2">
          {hasAccounts && (
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={panelId}
              aria-label={expanded ? t('ruta_hide_accounts', { code }) : t('ruta_show_accounts', { code })}
              className="mr-1 inline-flex h-6 w-6 items-center justify-center rounded-sm align-middle hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={(e) => {
                e.stopPropagation()
                setExpanded((v) => !v)
              }}
            >
              {expanded ? (
                <ChevronDownIcon className="h-4 w-4" />
              ) : (
                <ChevronRightIcon className="h-4 w-4" />
              )}
            </button>
          )}
          <RutaCode code={code} className="mr-2" />
          {label}
          {hasAccounts && (
            <span className="text-xs text-muted-foreground ml-2">
              {t('ruta_account_count', { count: accounts.length })}
            </span>
          )}
        </td>
        <DeclarationAmountCell>{formatAmount(amount)}</DeclarationAmountCell>
      </tr>
      {expanded && hasAccounts && (
        <tr id={panelId}>
          <td colSpan={2} className="py-2 pl-8 bg-muted/20">
            <table className="w-full text-xs">
              <tbody>
                {accounts.map((acc) => (
                  <tr key={acc.accountNumber}>
                    <td className="py-1">
                      <AccountNumber
                        number={acc.accountNumber}
                        name={acc.accountName}
                        size="sm"
                      />
                    </td>
                    <td className="py-1">{acc.accountName}</td>
                    <td translate="no" className="whitespace-nowrap py-1 pl-3 text-right tabular-nums">
                      {formatAmount(acc.amount)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </td>
        </tr>
      )}
    </>
  )
}

/** A ruta's code as the form prints it. */
export function RutaCode({ code, className }: { code: string; className?: string }) {
  return <span className={cn('rounded-sm bg-muted px-1 font-mono text-xs', className)}>{code}</span>
}

/** A declaration's figure, on one line at the right. */
export function DeclarationAmountCell({ children }: { children: ReactNode }) {
  // translate="no": a translated page would keep a figure's old value once React updates it.
  return (
    <td translate="no" className="whitespace-nowrap py-2 pl-3 text-right tabular-nums">
      {children}
    </td>
  )
}
