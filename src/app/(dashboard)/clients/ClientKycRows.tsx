'use client'

import { useId, useState } from 'react'
import { useTranslations } from 'next-intl'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { abroadPercent, cashStandsOut, companyStandsOut, ownerShare, shortBusiness, wholeKronor } from '@/lib/clients/kyc-draft'
import type { KycBeneficialOwners, KycBooks, KycRegisterCheck } from '@/lib/clients/kyc-fields'
import type { RegisterBeneficialOwner, RegisterFacts } from '@/lib/company-lookup/register-facts'
import { cn, formatDate } from '@/lib/utils'

interface KycRowProps {
  label: string
  /** The fact itself, one line where it can be. */
  value?: React.ReactNode
  /** Where the fact comes from, muted under it. */
  source?: React.ReactNode
  /** Not known yet: the value reads muted. */
  missing?: boolean
  /** Something to weigh: the amber glyph leads the value. */
  standsOut?: boolean
  action?: React.ReactNode
  /** The fields that fill the row in by hand, or more about the fact. */
  children?: React.ReactNode
}

/** One fact about the client in the kundkännedom drawer: its name, what is known, and where it comes from. */
export function KycRow({ label, value, source, missing, standsOut, action, children }: KycRowProps) {
  return (
    <div className="flex items-start gap-3 border-b-hairline py-2">
      <div className="w-26 shrink-0 text-[13px] leading-5 text-muted-foreground">{label}</div>
      {/* A gap, not space-y: a status line with nothing to say is hidden and takes no room. */}
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
        {(value || source) && (
          <div className="w-full" data-ph-mask="">
            {value && (
              <div className={cn('flex items-start gap-1.5 text-[13px] leading-5', missing ? 'text-muted-foreground' : 'text-strong')}>
                {standsOut && <StatusGlyph tone="warning" className="mt-[3px]" />}
                <span className="min-w-0 whitespace-pre-line break-words">{value}</span>
              </div>
            )}
            {source && <div className="text-[12px] leading-4 text-muted-foreground">{source}</div>}
          </div>
        )}
        {children}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  )
}

/** The quiet word at a row's end that opens its fields or more about it. */
export function RowAction({ open, onToggle, labels, about }: { open: boolean; onToggle: () => void; labels: { open: string; close: string }; about: string }) {
  return (
    <button type="button" aria-expanded={open} aria-label={`${open ? labels.close : labels.open}: ${about}`} onClick={onToggle} className={cn(QUIET_LINK_CLASS, 'text-[13px] leading-5')}>
      {open ? labels.close : labels.open}
    </button>
  )
}

interface ChoiceTrackProps<T extends string> {
  label: string
  value: T | ''
  options: { value: T; label: string }[]
  disabled?: boolean
  /** The whole width and a taller track, for the drawer's one decision. */
  wide?: boolean
  onChange: (value: T) => void
}

/**
 * A choice of a few, drawn as the segmented control but answered as radio
 * buttons: nothing is chosen until the person chooses, which a view switcher
 * (SegmentedControl) always has.
 */
export function ChoiceTrack<T extends string>({ label, value, options, disabled, wide, onChange }: ChoiceTrackProps<T>) {
  const name = useId()
  return (
    <div role="radiogroup" aria-label={label} className={cn('items-center gap-0.5 rounded-lg bg-secondary/80 p-0.5', wide ? 'flex h-10 w-full' : 'inline-flex h-8')}>
      {options.map((option) => (
        <label
          key={option.value}
          className={cn(
            'inline-flex h-full cursor-pointer items-center justify-center whitespace-nowrap rounded-md px-3 text-[13px] font-medium transition-[background-color,box-shadow,color] duration-150',
            'has-focus-visible:ring-2 has-focus-visible:ring-ring/70 has-disabled:cursor-not-allowed has-disabled:opacity-60',
            wide && 'flex-1',
            value === option.value ? 'bg-control text-strong shadow-raised' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <input
            type="radio"
            name={name}
            className="sr-only"
            checked={value === option.value}
            disabled={disabled}
            onChange={() => onChange(option.value)}
          />
          {option.label}
        </label>
      ))}
    </div>
  )
}

function OwnerNames({ owners }: { owners: readonly RegisterBeneficialOwner[] }) {
  const t = useTranslations('clients')
  return owners.map((owner, index) => {
    const share = ownerShare(owner.extent)
    const extent = share
      ? share.to
        ? t('kyc_share_range', { from: share.from, to: share.to })
        : t('kyc_share_over', { from: share.from })
      : owner.extent
    return (
      <span key={`${owner.name}-${index}`}>
        <span className={cn(share && 'whitespace-nowrap')}>{extent ? `${owner.name} ${extent}` : owner.name}</span>
        {index < owners.length - 1 && ', '}
      </span>
    )
  })
}

/** The company's own beneficial owner assessment in words. */
export function useOwnAssessment(): (owners: KycBeneficialOwners) => string {
  const t = useTranslations('clients')
  return (owners) => {
    const date = formatDate(owners.assessed_on)
    return owners.conclusion === 'owners_identified' && owners.names.length > 0
      ? t('kyc_owners_named', { names: owners.names.join(', '), date })
      : t('kyc_owners_none_found', { date })
  }
}

interface OwnersRowProps {
  check: KycRegisterCheck | null
  /** The company's own assessment, said beside the register's answer, or in its place. */
  own: KycBeneficialOwners | null
  /** What the row says with neither. */
  unknown: string
  action?: React.ReactNode
  children?: React.ReactNode
}

/** Ägare: the beneficial owners the register holds, else the ones the company assessed itself. */
export function OwnersRow({ check, own, unknown, action, children }: OwnersRowProps) {
  const t = useTranslations('clients')
  const ownWords = useOwnAssessment()
  if (!check) {
    return (
      <KycRow label={t('kyc_row_owners')} value={own ? ownWords(own) : unknown} missing={!own} action={action}>
        {children}
      </KycRow>
    )
  }
  const registered = check.facts.beneficial_owners
  const none = registered.owners.length === 0
  return (
    <KycRow
      label={t('kyc_row_owners')}
      value={none ? t('kyc_register_owners_none') : <OwnerNames owners={registered.owners} />}
      standsOut={none}
      source={
        <>
          {none ? `${registered.statement ? `${registered.statement} ` : ''}${t('kyc_register_owners_none_hint')}` : t('kyc_owners_source', { date: formatDate(check.checked_on) })}
          {own && <span className="block">{t('kyc_owners_own', { assessment: ownWords(own) })}</span>}
        </>
      }
      action={action}
    >
      {children}
    </KycRow>
  )
}

/** Bolaget: whether it is active and what the register remarks on, with the board, who signs and the registered business folded under it. */
export function CompanyRow({ facts }: { facts: RegisterFacts }) {
  const t = useTranslations('clients')
  const [open, setOpen] = useState(false)
  const remarks = (facts.remarks ?? []).map((r) => (r.date ? `${r.text} (${formatDate(r.date)})` : r.text))
  const state = !facts.active
    ? [t('kyc_register_not_active'), ...remarks].join('. ')
    : remarks.length > 0
      ? remarks.join('. ')
      : facts.remarks === null
        ? t('kyc_company_active')
        : t('kyc_company_clean')
  const since = facts.beneficial_owners.registered_on
  return (
    <KycRow
      label={t('kyc_row_company')}
      value={state}
      standsOut={companyStandsOut(facts)}
      source={open ? undefined : shortBusiness(facts.business)}
      action={<RowAction open={open} onToggle={() => setOpen(!open)} labels={{ open: t('kyc_show'), close: t('kyc_hide') }} about={t('kyc_row_company')} />}
    >
      {open && (
        <dl className="space-y-2 text-[13px] leading-5 text-foreground" data-ph-mask="">
          <Detail label={t('kyc_register_people')}>
            {facts.people === null
              ? t('kyc_register_part_missing')
              : facts.people.length === 0
                ? t('kyc_register_people_none')
                : facts.people.map((p) => (p.roles.length > 0 ? `${p.name}, ${p.roles.join(', ').toLowerCase()}` : p.name)).join('\n')}
          </Detail>
          {facts.signatories && <Detail label={t('kyc_register_signatories')}>{facts.signatories}</Detail>}
          {facts.business && <Detail label={t('kyc_register_business')}>{facts.business}</Detail>}
          {since && <Detail label={t('kyc_row_owners')}>{t('kyc_register_owners_since', { date: formatDate(since) })}</Detail>}
        </dl>
      )}
    </KycRow>
  )
}

/** Bokföringen: what went into the till and how much was sold abroad, over the year the client's books were read for. */
export function BooksRow({ books }: { books: KycBooks | 'none' }) {
  const t = useTranslations('clients')
  if (books === 'none') return <KycRow label={t('kyc_row_books')} value={t('kyc_books_none')} missing />
  const abroad = abroadPercent(books)
  return (
    <KycRow
      label={t('kyc_row_books')}
      value={[
        books.cash_in > 0 ? t('kyc_books_cash', { amount: wholeKronor(books.cash_in) }) : t('kyc_books_cash_none'),
        abroad ? t('kyc_books_abroad', { percent: abroad }) : t('kyc_books_abroad_none'),
      ].join(', ')}
      standsOut={cashStandsOut(books)}
      source={t('kyc_books_source', { amount: wholeKronor(books.sales), from: formatDate(books.from), to: formatDate(books.to) })}
    />
  )
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-[12px] leading-4 text-muted-foreground">{label}</dt>
      <dd className="whitespace-pre-line">{children}</dd>
    </div>
  )
}
