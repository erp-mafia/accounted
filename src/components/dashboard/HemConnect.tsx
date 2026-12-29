'use client'

import { useState, useTransition, type ReactNode } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { BankStateLine } from '@/components/bank-feed/BankStateLine'
import { ConnectBankTiles } from '@/components/bank-feed/ConnectBankTiles'
import { SendClientLink, useOffersClientLink } from '@/components/client-link/SendClientLink'
import { useOmbudAppointWithToasts } from '@/components/skatteverket/ombud-appoint'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { useCapability, useCompanyOptional } from '@/contexts/CompanyContext'
import { offersStatementFile, unfinishedBank, unfinishedBankHref, type CompanyBankState } from '@/lib/bank-sync/company-bank-state'
import { useBranding } from '@/lib/branding/brand-context'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { canRecordInitialSetup, newBusinessPatchBody } from '@/lib/onboarding/checklist'
import { cn } from '@/lib/utils'
import { BLOCK_SPLIT_CLASS, BlockAsk, BlockNote, BlockTitle } from './HemBlockParts'

/**
 * What a block of Hem shows while it has nothing to show: the way to connect
 * what fills it (app/(dashboard)/hem-blocks.tsx says when). The bank block is
 * the banks themselves, the result asks for the old books, the tax account
 * for Skatteverket. Hem takes them from HemConnectLazy, which loads this file
 * only where one of them is empty.
 */

const FILE_HREF = '/import?mode=bank'

/** What connecting the bank comes to for the company: from the start, or on from where it stopped. */
function useBankWay(bankState: CompanyBankState | null) {
  const t = useTranslations('hem_overview')
  const tHem = useTranslations('hem')
  const tBankState = useTranslations('bank_state')
  const hasBanking = ENABLED_EXTENSION_IDS.has('enable-banking')
  // In a byrå's client the bank is the client's to sign for, so the link stands beside connecting it here.
  const linkOffered = useOffersClientLink(bankState) && hasBanking
  const connectHref = hasBanking ? '/import?mode=psd2' : FILE_HREF
  const unfinished = unfinishedBank(bankState)
  return {
    hasBanking,
    linkOffered,
    connectHref,
    unfinished,
    button: unfinished
      ? { label: tBankState(`action_${unfinished.kind}`), href: unfinishedBankHref(unfinished, connectHref) }
      : { label: hasBanking ? t('bank_connect') : tHem('lead_import_statement'), href: connectHref },
  }
}

function SendToClient() {
  const tClients = useTranslations('clients')
  return <SendClientLink trigger={(open) => <Button type="button" variant="link" onClick={open}>{tClients('connect_send_to_client')}</Button>} />
}

/** No money to show: the banks in its place. */
export function HemConnectBank({ title, href, bankState }: { title: string; href: string; bankState: CompanyBankState | null }) {
  const t = useTranslations('hem_overview')
  const tHem = useTranslations('hem')
  const tFirst = useTranslations('dashboard')
  const { hasBanking, linkOffered, connectHref, unfinished, button } = useBankWay(bankState)
  // A connection that only waits for something goes on where it is; the banks are for a new try.
  const tiles = hasBanking && (!unfinished || offersStatementFile(unfinished))
  return (
    <div className={BLOCK_SPLIT_CLASS}>
      <div>
        <BlockTitle href={href}>{title}</BlockTitle>
        <BlockAsk>{hasBanking ? t('bank_connect') : tHem('lead_import_statement')}</BlockAsk>
        {unfinished ? <BlockNote><BankStateLine state={unfinished} /></BlockNote> : hasBanking && <BlockNote>{t('bank_connect_why')}</BlockNote>}
      </div>
      <div className={cn('space-y-3', !tiles && 'self-center')}>
        {tiles ? (
          <ConnectBankTiles href={connectHref} className="grid-cols-2 @md:grid-cols-3" />
        ) : (
          <Button asChild variant="outline"><Link href={button.href}>{button.label}</Link></Button>
        )}
        {(tiles || linkOffered) && (
          <div className="flex flex-wrap gap-x-5 gap-y-2 empty:hidden">
            {/* The line of a refused or abandoned attempt offers the file itself. */}
            {tiles && !unfinished && <Button asChild variant="link"><Link href={FILE_HREF}>{tFirst('first_thing_connect_file')}</Link></Button>}
            {linkOffered && <SendToClient />}
          </div>
        )}
      </div>
    </div>
  )
}

/** Under a figure that is there without a connected bank. */
export function HemConnectBankButton({ bankState }: { bankState: CompanyBankState | null }) {
  const { linkOffered, button } = useBankWay(bankState)
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2">
      <Button asChild variant="outline"><Link href={button.href}>{button.label}</Link></Button>
      {linkOffered && <SendToClient />}
    </div>
  )
}

const OLD_BOOKS = ['/logos/fortnox.svg', '/logos/visma.jpeg', '/logos/bokio.png']

/**
 * Nothing booked and nothing imported: the old books, or that there are none.
 * A new business is the company's answer (initial_setup_path), so only who
 * may record it is asked.
 */
export function HemBringBooks({ title, href, setupCompleted }: { title: string; href: string; setupCompleted: boolean }) {
  const t = useTranslations('hem_overview')
  const tSetup = useTranslations('initial_setup')
  const locale = useLocale() as ErrorLocale
  const router = useRouter()
  const canRecord = canRecordInitialSetup(useCompanyOptional()?.role)
  const [saving, setSaving] = useState(false)
  const [refreshing, startRefresh] = useTransition()
  const [failure, setFailure] = useState<string | null>(null)

  async function isNew() {
    setSaving(true)
    setFailure(null)
    const say = (body: unknown, statusCode?: number) =>
      setFailure(`${t('save_failed')}. ${getErrorMessage(body, { statusCode, locale })}`)
    try {
      const response = await fetch('/api/onboarding/state', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newBusinessPatchBody(setupCompleted)),
      })
      // An answer without a readable body still has its status to go by.
      if (!response.ok) say(await response.json().catch(() => null), response.status)
      else startRefresh(() => router.refresh())
    } catch (err) {
      say(err)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={BLOCK_SPLIT_CLASS}>
      <div>
        <BlockTitle href={href}>{title}</BlockTitle>
        <BlockAsk>{t('books_bring')}</BlockAsk>
        <BlockNote>{t('books_bring_why')}</BlockNote>
      </div>
      <div className="self-center">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <Button asChild variant="outline">
            <Link href={ENABLED_EXTENSION_IDS.has('arcim-migration') ? '/import?mode=migration' : '/import?mode=sie'}>
              <span className="flex items-center gap-1" aria-hidden>
                {OLD_BOOKS.map((src) => (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img key={src} src={src} alt="" className="h-[18px] w-[18px] rounded-sm bg-white object-contain p-px" />
                ))}
              </span>
              {tSetup('step_books_action')}
            </Link>
          </Button>
          {canRecord && (
            <Button type="button" variant="link" disabled={saving || refreshing} onClick={() => void isNew()}>
              {t('books_new')}
            </Button>
          )}
        </div>
        <RowFailure className="mt-2">{failure}</RowFailure>
      </div>
    </div>
  )
}

/** Skatteverket not connected: by the company's ombud where that is on, else the person's own BankID. */
export function HemConnectSkatteverket({ title, href, logos, figure, ombudEnabled, ombudWaiting, children }: {
  title: string
  href: string
  /** Skatteverket's mark beside the title, where the button does not carry it. */
  logos: string[]
  /** The balance from before, when there is one: the button then stands under it. */
  figure: ReactNode
  ombudEnabled: boolean
  /** Appointed, and not in Skatteverket's register yet. */
  ombudWaiting: boolean
  /** What there is to pay in, known from the books. */
  children?: ReactNode
}) {
  const t = useTranslations('hem_overview')
  const tSetup = useTranslations('initial_setup')
  const tChip = useTranslations('dashboard')
  const tOmbud = useTranslations('skatteverket_ombud')
  const { appName } = useBranding()
  const router = useRouter()
  const capable = useCapability(CAPABILITY.skatteverket)
  const isSandbox = useCompanyOptional()?.isSandbox ?? false
  // Every finished check reads the page again: a granted ombud fills the block, a wait says so.
  const ombud = useOmbudAppointWithToasts(() => router.refresh())

  // The demo company cannot reach Skatteverket, and without the extension or the plan there is nothing to connect.
  if (!ENABLED_EXTENSION_IDS.has('skatteverket') || !capable || isSandbox) {
    return (
      <>
        <BlockTitle href={href} logos={logos}>{title}</BlockTitle>
        {figure ?? <BlockNote>{t('tax_account_none')}</BlockNote>}
        {children}
      </>
    )
  }

  const waiting = ombudEnabled && ombudWaiting
  const mark = (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={logos[0]} alt="" className="h-4 w-4 rounded-sm dark:bg-white" />
  )
  return (
    <>
      <BlockTitle href={href}>{title}</BlockTitle>
      {figure ?? <BlockAsk>{waiting ? tOmbud('waiting') : t('tax_account_connect_why')}</BlockAsk>}
      <div className="mt-3">
        {ombudEnabled ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => void ombud.appoint()}
            disabled={ombud.linking || ombud.checking}
            title={waiting ? tOmbud('waiting_hint', { appName }) : tOmbud('appoint_hint', { appName })}
          >
            {mark}
            {waiting ? tChip('kopplingar_skv_reopen') : tSetup('step_skv_action')}
          </Button>
        ) : (
          <Button asChild variant="outline">
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- /api route, not a Next page; the authorize endpoint 302s to Skatteverket, which the client router cannot follow */}
            <a href="/api/extensions/ext/skatteverket/authorize?return_to=/">
              {mark}
              {tSetup('step_skv_action')}
            </a>
          </Button>
        )}
      </div>
      {children}
    </>
  )
}
