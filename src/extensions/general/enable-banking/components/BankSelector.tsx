'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  BuildingLibraryIcon,
  ChevronRightIcon,
  MagnifyingGlassIcon,
  SpinnerIcon,
} from '@/components/icons'
import { Skeleton } from '@/components/ui/skeleton'
import { Input } from '@/components/ui/input'
import { bankMatchesQuery, banksFoundElsewhere, searchAliasHint } from '@/lib/bank-sync/bank-search'
import { cn } from '@/lib/utils'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { matchBankByName } from '../lib/bank-match'

export interface Bank {
  name: string
  country: string
  logo?: string
  bic?: string
}

const POPULAR_SWEDISH_BANKS = [
  'Swedbank',
  'SEB',
  'Nordea',
  'Handelsbanken',
  'Danske Bank',
]

interface BankSelectorProps {
  /** The banks this door offers; every bank when absent. */
  offered?: (bank: Bank) => boolean
  onConnect: (bank: Bank) => void
  onPsuTypeDetected?: (psuType: 'personal' | 'business') => void
  isConnecting?: boolean
  connectingBankName?: string | null
  className?: string
}

/**
 * Eyebrow above a list section: same micro-label and same px-1 inset as the
 * SettingsGroup eyebrow, so the two sit on one left edge.
 */
function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="px-1 pb-2 text-xs font-medium text-muted-foreground">
      {children}
    </h3>
  )
}

/**
 * 32px leading mark for a row. Real bank logos are drawn for a white
 * background, so they sit on a white chip (same treatment as LogoMark in
 * components/onboarding/NewUserChecklist.tsx); the no-logo fallback uses the
 * neutral surface instead, which keeps the icon readable in dark mode.
 * While connecting, the mark is replaced by a bare spinner: quiet inline
 * state, no tint, no box.
 */
function BankMark({ bank, connecting }: { bank: Bank; connecting: boolean }) {
  if (connecting) {
    return (
      <span className="flex h-8 w-8 shrink-0 items-center justify-center">
        <SpinnerIcon className="h-4 w-4 animate-spin text-muted-foreground" aria-hidden="true" />
      </span>
    )
  }

  if (bank.logo) {
    return (
      <span className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-white">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={bank.logo} alt="" className="h-6 w-6 object-contain" />
      </span>
    )
  }

  return (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border bg-secondary">
      <BuildingLibraryIcon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
    </span>
  )
}

function BankRow({ bank, isConnecting, connectingBankName, onConnect }: {
  bank: Bank
  isConnecting: boolean
  connectingBankName: string | null
  onConnect: (bank: Bank) => void
}) {
  const connecting = isConnecting && connectingBankName === bank.name
  const { canWrite, lockedTitle } = useViewerLock()

  return (
    <button
      type="button"
      disabled={!canWrite || isConnecting}
      title={lockedTitle}
      onClick={() => onConnect(bank)}
      className={cn(
        // 32px mark + py-2 keeps the row at 48px: comfortably past the 44px
        // touch target without turning back into a card.
        'flex w-full items-center gap-3 px-1 py-2 text-left transition-colors duration-150',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
        !isConnecting && 'hover:bg-secondary/60',
        isConnecting && 'cursor-not-allowed',
        isConnecting && !connecting && 'opacity-50',
      )}
    >
      <BankMark bank={bank} connecting={connecting} />
      <span
        className={cn(
          'min-w-0 flex-1 truncate text-sm',
          connecting ? 'text-muted-foreground' : 'text-foreground',
        )}
      >
        {bank.name}
      </span>
      {/* No per-row "Ansluter..." text: the spinner mark carries the row's
          share of the state, the wording lives once in the line below the
          list. */}
      {!connecting && (
        <ChevronRightIcon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
    </button>
  )
}

export function BankSelector({
  offered,
  onConnect,
  onPsuTypeDetected,
  isConnecting = false,
  connectingBankName = null,
  className,
}: BankSelectorProps) {
  const t = useTranslations('settings_banking')
  const [banks, setBanks] = useState<Bank[]>([])
  const [isSandbox, setIsSandbox] = useState(true)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const autoStartHandled = useRef(false)

  // Deep-link preselect (?bank=<name>, set by the MCP connect card when the
  // user already named their bank in chat): auto-start that bank's consent
  // the way clicking its row would, so the flow feels like Skatteverket's
  // one-click authorize. The param is stripped immediately so an abort at
  // the bank followed by back-navigation does not silently re-launch; an
  // unknown or ambiguous name just prefills the search instead of guessing.
  // Guards further down (duplicate pending, renew-instead-409) stay fully
  // interactive because this runs through the same onConnect handler.
  useEffect(() => {
    if (autoStartHandled.current || isLoading || banks.length === 0 || isConnecting) return
    const params = new URLSearchParams(window.location.search)
    const requested = params.get('bank')
    if (!requested) {
      autoStartHandled.current = true
      return
    }
    autoStartHandled.current = true
    params.delete('bank')
    const query = params.toString()
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
    )
    const match = matchBankByName(offered ? banks.filter(offered) : banks, requested)
    if (match) {
      onConnect(match)
    } else {
      setSearchQuery(requested)
      searchRef.current?.focus()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot after the bank list arrives
  }, [isLoading, banks, isConnecting])

  useEffect(() => {
    async function fetchBanks() {
      try {
        const res = await fetch('/api/extensions/ext/enable-banking/banks')
        if (!res.ok) {
          // A non-OK response (500, or the 403 capability gate) has no `banks`
          // array; without this guard it falls through to the "no banks
          // available" empty state, which misreads as a successful-but-empty
          // load rather than a failure.
          setError(t('selector_load_failed'))
          return
        }
        const data = await res.json()
        if (data.banks) {
          setBanks(data.banks as Bank[])
        }
        if (data.sandbox !== undefined) {
          setIsSandbox(data.sandbox)
        }
        if (data.psu_type && onPsuTypeDetected) {
          onPsuTypeDetected(data.psu_type)
        }
      } catch {
        setError(t('selector_load_failed'))
      } finally {
        setIsLoading(false)
      }
    }
    fetchBanks()
  // onPsuTypeDetected is a stable setter and t changes only with the language: in effect, once on mount.
  }, [onPsuTypeDetected, t])

  const offeredBanks = offered ? banks.filter(offered) : banks
  const filteredBanks = offeredBanks.filter((bank) => bankMatchesQuery(bank, searchQuery))
  const aliasHint = searchAliasHint(filteredBanks, searchQuery)
  // A bank the search finds but this list leaves out is connected through
  // the BankID connection: one muted line says where, instead of "no match".
  const elsewhere = banksFoundElsewhere(banks, offered, searchQuery)
  const elsewhereHint =
    elsewhere.length === 0
      ? null
      : elsewhere.length === 1
        ? t('eb_bank_elsewhere_one', { bank: elsewhere[0].name, button: t('op_connect_button'), group: t('op_group') })
        : t('eb_bank_elsewhere_many', { button: t('op_connect_button'), group: t('op_group') })

  const showPopular = !isSandbox && !searchQuery
  const popularBanks = showPopular
    ? filteredBanks.filter((bank) => POPULAR_SWEDISH_BANKS.includes(bank.name))
    : []
  const otherBanks = showPopular
    ? filteredBanks.filter((bank) => !POPULAR_SWEDISH_BANKS.includes(bank.name))
    : filteredBanks

  return (
    <div className={cn('space-y-4', className)}>
      {/* Search input */}
      <div className="relative">
        <MagnifyingGlassIcon
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          ref={searchRef}
          type="text"
          placeholder={t('selector_search_placeholder')}
          aria-label={t('selector_search_label')}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="pl-10"
        />
      </div>

      {/* Loading state. The skeleton rows are decorative, so the state needs a
          text equivalent: without it a screen-reader user gets silence between
          submitting and the list appearing. */}
      {isLoading && (
        <div role="status" className="space-y-1 py-2">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="flex items-center gap-3 py-2" aria-hidden="true">
              <Skeleton className="h-8 w-8 shrink-0 rounded-sm" />
              <Skeleton className="h-4 w-40" />
            </div>
          ))}
          <span className="sr-only">{t('selector_loading')}</span>
        </div>
      )}

      {/* Error state: one quiet line, not a tinted panel. role="alert" so the
          failure is announced rather than only redrawn. */}
      {error && (
        <p role="alert" className="px-1 text-xs leading-relaxed text-destructive">{error}</p>
      )}

      {/* Bank list */}
      {!isLoading && !error && (
        <>
          {filteredBanks.length === 0 ? (
            <div className="px-1 py-8 text-center">
              <p className="text-sm text-muted-foreground">
                {searchQuery
                  ? t('selector_no_match', { query: searchQuery })
                  : t('selector_none_available')}
              </p>
              {searchQuery && !elsewhereHint && (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t('selector_try_another')}
                </p>
              )}
            </div>
          ) : (
            // -mx-1 cancels the px-1 the settings panel wraps this in, so the
            // hairlines and the hover band run the full width of the settings
            // content, level with the SettingsRow hairlines above; the rows'
            // own px-1 then puts the bank mark on the same left edge as the
            // settings labels.
            // max-h-96 is exactly eight 48px rows: a scroll box with a reason.
            <div className="-mx-1 max-h-96 space-y-6 overflow-y-auto overscroll-contain">
              {popularBanks.length > 0 && (
                <section>
                  <SectionLabel>{t('selector_popular')}</SectionLabel>
                  <div className="divide-y-hairline border-t-hairline">
                    {popularBanks.map((bank) => (
                      <BankRow key={bank.name} bank={bank} isConnecting={isConnecting} connectingBankName={connectingBankName} onConnect={onConnect} />
                    ))}
                  </div>
                </section>
              )}
              {otherBanks.length > 0 && (
                <section>
                  {popularBanks.length > 0 && <SectionLabel>{t('selector_all')}</SectionLabel>}
                  <div className="divide-y-hairline border-t-hairline">
                    {otherBanks.map((bank) => (
                      <BankRow key={bank.name} bank={bank} isConnecting={isConnecting} connectingBankName={connectingBankName} onConnect={onConnect} />
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}
          {/* A row found through a brand name ("Bokio") is named after the
              bank that holds the account: one muted line says why. */}
          {aliasHint && (
            <p className="px-1 text-xs leading-relaxed text-muted-foreground">
              {t('bank_alias_hint', { product: aliasHint.product, bank: aliasHint.bank })}
            </p>
          )}
          {elsewhereHint && (
            <p className="px-1 text-xs leading-relaxed text-muted-foreground">{elsewhereHint}</p>
          )}
        </>
      )}

      {/* The single worded home of the connecting state: one muted line rather
          than a tinted bordered panel, and it names the bank so the state is
          still readable when the chosen row has scrolled out of view. */}
      {isConnecting && connectingBankName && (
        <div role="status" className="flex items-center gap-2 px-1 text-xs leading-relaxed text-muted-foreground">
          <SpinnerIcon className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
          {t('selector_connecting', { bank: connectingBankName })}
        </div>
      )}
    </div>
  )
}
