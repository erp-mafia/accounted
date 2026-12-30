'use client'

import { useState, useRef, useEffect, useMemo, useCallback, useId } from 'react'
import { useTranslations } from 'next-intl'
import { PlusIcon } from '@/components/icons'
import { Input } from '@/components/ui/input'
import { POPOVER_STICKY_FILL_CLASS } from '@/components/ui/popover-surface'
import { cn } from '@/lib/utils'
import { useComboboxNavigation } from '@/lib/hooks/use-combobox-navigation'
import { getAccountClassName } from '@/lib/bookkeeping/account-descriptions'
import {
  buildAccountIndex,
  searchAccounts,
  type SearchableAccount,
  type AccountSearchItem,
} from '@/lib/bookkeeping/account-search'
import { AnchoredDropdownPanel } from '@/components/bookkeeping/AnchoredDropdownPanel'
import { useAnchoredDropdown } from '@/components/bookkeeping/use-anchored-dropdown'
import type { BASAccount } from '@/types'
import { ACCOUNT_NUMBER_RE } from '@/lib/invariants/account-number'

interface AccountComboboxProps {
  value: string
  accounts: BASAccount[]
  onChange: (accountNumber: string) => void
  // Fired when the user definitively commits an account: selecting from the
  // dropdown (Enter or click) or typing a full 4-digit number. Distinct from
  // onChange, which also fires on intermediate edits. Callers use this to
  // auto-advance focus (e.g. to the amount field).
  onCommit?: (accountNumber: string) => void
  // When provided, an inline "Skapa nytt konto" affordance appears in the
  // dropdown's empty state. The current search string is passed so the caller
  // can prefill the create dialog.
  onCreateAccount?: (prefill: string) => void
  // The full BAS catalogue. When provided, accounts not yet in `accounts`
  // (the company's active chart) become searchable by name and are surfaced
  // with the `notActivatedLabel` marker; picking one activates it at commit
  // via the existing ACCOUNTS_NOT_IN_CHART rail.
  catalog?: SearchableAccount[]
  // Label shown next to catalogue-only (not-yet-activated) accounts. Defaults
  // to Swedish; bilingual hosts pass a localized string.
  notActivatedLabel?: string
  // Extra classes merged into the trigger Input: callers pass `h-8` for dense
  // table rows, omit it to use the default Input height.
  className?: string
  // Optional callback ref to the underlying <input>, invoked alongside the
  // internal one. Lets a parent imperatively focus the field (e.g. auto-advance
  // to the next konteringsrad's account on Enter: see JournalEntryForm.focusAccount).
  inputRef?: React.RefCallback<HTMLInputElement>
  disabled?: boolean
  // Optional always-visible label for compact editors where the selected
  // account name must remain readable after the dropdown closes.
  selectedName?: string
  // The picked account's name inside the field, after the number, for rows
  // that must keep one height (the kontering grid). Hidden while the person
  // types, like selectedName; the full name is the field's title.
  inlineName?: string
  // Renders the trigger in the flat row language (SettingsRows): no box, a
  // dashed underline on hover, solid on focus. For hosts that compose
  // SettingsRow, where a bordered Input would be the only box in the form.
  // Default (false) keeps the boxed Input every existing caller uses.
  flat?: boolean
  // Text shown while the field is empty. Hosts where empty means "use the
  // default" show that default here instead of the search prompt.
  placeholder?: string
  // id of the <input>, for a host <Label htmlFor>.
  id?: string
}

export default function AccountCombobox({ value, accounts, onChange, onCommit, onCreateAccount, catalog, notActivatedLabel: notActivatedLabelProp, className, inputRef, disabled = false, selectedName, inlineName, flat = false, placeholder: placeholderProp, id }: AccountComboboxProps) {
  const t = useTranslations('chart_of_accounts')
  // The defaults speak the UI language; a host may still pass its own words.
  const notActivatedLabel = notActivatedLabelProp ?? t('combobox_not_activated')
  const placeholder = placeholderProp ?? t('combobox_search')
  const [search, setSearch] = useState(value)
  const [isOpen, setIsOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const internalInputRef = useRef<HTMLInputElement>(null)
  const dropdown = useAnchoredDropdown(containerRef, isOpen)
  const { panelRef } = dropdown
  const selectedNameId = useId()
  // Whether the user has typed or arrow-navigated since the field was focused.
  // Enter only selects the highlighted item after an actual interaction: a
  // bare Enter on a freshly-focused field must not grab the first account in
  // the list (it either re-commits the current value or bubbles to the form).
  const hasInteractedRef = useRef(false)

  // Attach the internal ref (used for focus bookkeeping) and forward the element
  // to any external callback ref the parent passed.
  const setInputRef = useCallback((el: HTMLInputElement | null) => {
    internalInputRef.current = el
    inputRef?.(el)
  }, [inputRef])

  // The blur's deferred fallback (handleBlur). A value set from outside while
  // it waits (a reset button that took the focus) wins over it: the fallback
  // would put back the value it saw at blur.
  const blurFallback = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (blurFallback.current) {
      clearTimeout(blurFallback.current)
      blurFallback.current = null
    }
  }, [value])
  useEffect(() => () => {
    if (blurFallback.current) clearTimeout(blurFallback.current)
  }, [])

  // Sync external value changes into the search field
  useEffect(() => {
    setSearch(value)
  }, [value])

  // Index the active chart + the full BAS catalogue once per source change.
  // Searching it per keystroke is then just substring checks over pre-folded
  // haystacks (number + name + description, diacritics stripped).
  const accountIndex = useMemo(
    () => buildAccountIndex({ active: accounts, catalog }),
    [accounts, catalog]
  )

  const filteredAccounts = useMemo(
    () => searchAccounts(accountIndex, search),
    [accountIndex, search]
  )

  // Group filtered accounts by class
  const groupedAccounts = useMemo(() => {
    const groups: { className: string; accounts: AccountSearchItem[] }[] = []
    const groupMap = new Map<string, AccountSearchItem[]>()

    for (const account of filteredAccounts) {
      const className = getAccountClassName(account.account_class)
      if (!groupMap.has(className)) {
        groupMap.set(className, [])
      }
      groupMap.get(className)!.push(account)
    }

    for (const [className, accts] of groupMap) {
      groups.push({ className, accounts: accts })
    }

    return groups
  }, [filteredAccounts])

  // Flat list for keyboard navigation, in the order the groups show it.
  const flatList = useMemo(() => groupedAccounts.flatMap((g) => g.accounts), [groupedAccounts])
  // Accounts found only by what was bought are suggestions, often more than
  // one: with one first in the list none is highlighted, so Enter picks none
  // before the person has.
  const opensOnSuggestion = Boolean(flatList[0]?.matchedWord)

  const selectAccount = useCallback(
    (accountNumber: string) => {
      onChange(accountNumber)
      setSearch(accountNumber)
      setIsOpen(false)
      onCommit?.(accountNumber)
    },
    [onChange, onCommit]
  )

  const close = useCallback(() => setIsOpen(false), [])
  // The panel is on document.body, not a DOM descendant of containerRef: a
  // press inside it is inside too.
  const insideRefs = useMemo(() => [containerRef, panelRef], [panelRef])
  const navigation = useComboboxNavigation({
    count: flatList.length,
    isOpen,
    open: () => {
      hasInteractedRef.current = true
      setIsOpen(true)
    },
    close,
    activate: (index) => {
      if (hasInteractedRef.current && flatList[index]) {
        selectAccount(flatList[index].account_number)
        return
      }
      if (opensOnSuggestion) return
      if (ACCOUNT_NUMBER_RE.test(search)) {
        // Committed number, no new interaction: advance without re-selecting.
        setIsOpen(false)
        onCommit?.(search)
        return
      }
      // Nothing actively chosen: close the list and let the event bubble so
      // the host form decides (the verifikat form opens the review from an
      // empty row's empty account field).
      setIsOpen(false)
      return false
    },
    onNavigate: () => {
      hasInteractedRef.current = true
    },
    listRef: panelRef,
    insideRefs,
  })
  const { highlightedIndex, setHighlightedIndex, resetHighlight } = navigation

  // Reset highlight when filtered results change. Through resetHighlight:
  // this runs after every keystroke in the search.
  useEffect(() => {
    resetHighlight(opensOnSuggestion ? -1 : 0)
  }, [filteredAccounts, opensOnSuggestion, resetHighlight])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!isOpen && e.key === 'Enter' && ACCOUNT_NUMBER_RE.test(search)) {
      // Dropdown closed but a full account number sits in the field: treat
      // Enter as a re-commit so focus advances to the amount field.
      e.preventDefault()
      onCommit?.(search)
      return
    }
    navigation.handleKeyDown(e)
  }

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newValue = e.target.value
    hasInteractedRef.current = true
    setSearch(newValue)
    // Emit any 4-digit numeric value to the parent. Unknown BAS numbers are
    // accepted optimistically: the submit-time ActivateAccountsDialog lets
    // the user activate missing accounts without leaving the form. A complete
    // 4-digit number is treated as a commit so focus can advance to the amount.
    if (ACCOUNT_NUMBER_RE.test(newValue)) {
      onChange(newValue)
      // Only treat as a commit when the value newly becomes this account, so
      // editing an already-committed number doesn't keep stealing focus. On
      // commit, close the dropdown too: focus advances to the amount field, so
      // a lingering open list would just cover the rows below.
      //
      // Unless the number matches nothing. Then the dropdown is showing the
      // empty state, which carries the only way forward for a number outside
      // BAS (a retired account such as 8022, or a company-specific
      // underkonto): the "Skapa konto" affordance. Closing on the fourth
      // keystroke used to hide it before it was ever painted, which made the
      // affordance unreachable for exactly the numbers that need it.
      if (newValue !== value) {
        onCommit?.(newValue)
        if (searchAccounts(accountIndex, newValue).length > 0) {
          setIsOpen(false)
          return
        }
        setIsOpen(true)
        return
      }
    }
    if (!isOpen) {
      setIsOpen(true)
    }
  }

  const handleFocus = () => {
    hasInteractedRef.current = false
    setIsOpen(true)
  }

  const handleBlur = () => {
    // Close the dropdown as soon as focus leaves, so it never lingers open over
    // the rows below when focus advances via keyboard (Enter/Tab).
    setIsOpen(false)
    // Small delay to allow dropdown click to fire first. Keep any 4-digit
    // numeric value even if it's not in the currently-active chart: the
    // submit handler will prompt to activate it.
    if (blurFallback.current) clearTimeout(blurFallback.current)
    blurFallback.current = setTimeout(() => {
      blurFallback.current = null
      const isFourDigit = ACCOUNT_NUMBER_RE.test(search)
      if (!isFourDigit && !accounts.some(a => a.account_number === search)) {
        setSearch(value)
      }
    }, 150)
  }

  const showSelectedName = Boolean(selectedName && value && search === value)
  const showInlineName = Boolean(!flat && inlineName && value && search === value)

  const listPanelContent = groupedAccounts.map((group) => (
    <div key={group.className}>
      <div className={cn('sticky top-0 px-2 py-1.5 text-xs font-medium text-muted-foreground border-b-hairline', POPOVER_STICKY_FILL_CLASS)}>
        {group.className}
      </div>
      {group.accounts.map((item) => {
        const flatIndex = flatList.indexOf(item)
        const isHighlighted = flatIndex === highlightedIndex
        return (
          <button
            key={item.account_number}
            type="button"
            data-highlighted={isHighlighted}
            // scroll-mt: an arrowed-to row stops below its group's heading.
            className={`w-full scroll-mt-8 text-left px-2 py-1.5 text-sm cursor-pointer flex items-baseline gap-2 ${
              isHighlighted ? 'bg-primary/10 text-primary' : 'hover:bg-secondary/60'
            }`}
            onMouseDown={(e) => {
              e.preventDefault()
              selectAccount(item.account_number)
            }}
            onMouseEnter={() => setHighlightedIndex(flatIndex)}
          >
            <span className={`font-mono shrink-0 ${item.isActive ? '' : 'text-muted-foreground'}`}>
              {item.account_number}
            </span>
            <span className="flex-1 min-w-0 break-words">
              {item.account_name}
              {item.matchedWord && <span className="block text-xs text-muted-foreground">{item.matchedWord}</span>}
            </span>
            {!item.isActive && (
              <span className="shrink-0 self-center text-xs text-muted-foreground whitespace-nowrap">
                {notActivatedLabel}
              </span>
            )}
          </button>
        )
      })}
    </div>
  ))

  const createAccountButton = onCreateAccount && (
    <button
      type="button"
      className="mt-2 flex w-full items-center gap-2 rounded-sm border border-input bg-card px-2 py-1.5 text-left text-sm hover:bg-secondary/60"
      onMouseDown={(e) => {
        e.preventDefault()
        setIsOpen(false)
        onCreateAccount(search.trim())
      }}
    >
      <PlusIcon className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{t('combobox_create', { query: search.trim() })}</span>
    </button>
  )

  const emptyPanelContent = (
    <>
      <p className="text-sm text-muted-foreground">{t('combobox_no_match')}</p>
      {ACCOUNT_NUMBER_RE.test(search.trim()) ? (
        <p className="text-xs text-muted-foreground mt-1">{t('combobox_bas_hint')}</p>
      ) : (
        <p className="text-xs text-muted-foreground mt-1">{t('combobox_activate_hint')}</p>
      )}
      {createAccountButton}
    </>
  )

  const triggerProps = {
    id,
    ref: setInputRef,
    value: search,
    onChange: handleInputChange,
    onFocus: handleFocus,
    onBlur: handleBlur,
    onKeyDown: handleKeyDown,
    placeholder,
    autoComplete: 'off',
    disabled,
    // Enter here picks or commits an account: never a dialog's submit (components/ui/dialog-keyboard.ts).
    'data-combobox': '',
    'aria-describedby': showSelectedName || showInlineName ? selectedNameId : undefined,
    title: showInlineName ? inlineName : undefined,
    className: flat
      ? cn(
          'min-w-0 flex-1 rounded-none border-0 border-b border-dashed border-transparent bg-transparent px-0 py-1 font-mono text-sm text-foreground',
          'placeholder:text-muted-foreground/60 hover:border-border',
          'focus:border-solid focus:border-foreground/50 focus:outline-none',
          'disabled:cursor-not-allowed disabled:border-transparent disabled:opacity-60',
          className,
        )
      : `font-mono ${className ?? ''}`.trim(),
  }

  return (
    <div ref={containerRef} className="relative">
      {flat ? <input {...triggerProps} /> : <Input {...triggerProps} />}

      {/* The name sits after the number on the field's own line: an
          invisible copy of the number in the field's font keeps it aligned. */}
      {showInlineName ? (
        <span className="pointer-events-none absolute inset-x-0 top-0 flex h-8 items-center overflow-hidden px-2.5 text-[13px] pointer-coarse:h-10">
          <span aria-hidden="true" className="invisible shrink-0 whitespace-pre font-mono">
            {search}
          </span>
          <span id={selectedNameId} className="ml-2 min-w-0 truncate text-muted-foreground">
            {inlineName}
          </span>
        </span>
      ) : null}

      {showSelectedName ? (
        <p id={selectedNameId} className="mt-1 break-words px-1 text-sm leading-snug text-foreground">
          {selectedName}
        </p>
      ) : null}

      {/* Dropdown */}
      {isOpen && !disabled && flatList.length > 0 && (
        <AnchoredDropdownPanel dropdown={dropdown}>
          {listPanelContent}
          {/* No account says the word itself: creating one stays within reach. */}
          {createAccountButton && flatList.every((item) => item.matchedWord) && (
            <div className="px-2 pb-2">{createAccountButton}</div>
          )}
        </AnchoredDropdownPanel>
      )}

      {/* Empty state */}
      {isOpen && !disabled && search.trim() && flatList.length === 0 && (
        <AnchoredDropdownPanel dropdown={dropdown} className="p-3">{emptyPanelContent}</AnchoredDropdownPanel>
      )}
    </div>
  )
}
