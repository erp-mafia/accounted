'use client'

/**
 * Settings panel for numbers linked to the ACTIVE company (Inställningar ->
 * WhatsApp), for someone with no login, such as a byrå's customer.
 *
 * A bookkeeper of the company creates a link (a wa.me link with a one-time
 * code, valid 7 days) and sends it to the person; the number that sends the
 * code files into this company only. Linked numbers are listed with a way to
 * disconnect each. Shown only to a member who keeps the books (owner, admin,
 * member): the routes refuse everyone else.
 */

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { LoadError } from '@/components/ui/empty-state'
import { RowFailure } from '@/components/ui/row-failure'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import {
  DestructiveConfirmDialog,
  useDestructiveConfirm,
} from '@/components/ui/destructive-confirm-dialog'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/use-toast'
import { useCompany } from '@/contexts/CompanyContext'
import { useFormat } from '@/lib/hooks/use-format'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowNote,
} from '@/components/settings/SettingsRows'

const BASE = '/api/extensions/ext/whatsapp-inbox'

interface CompanyLink {
  id: string
  phoneMasked: string
  profileName: string | null
  verifiedAt: string
  lastMessageAt: string | null
  muted: boolean
  /** The member who made the link no longer keeps the books here: it files nothing. */
  stopped: boolean
}

interface MintedLink {
  code: string
  expiresAt: string
  waLink: string | null
}

export function WhatsAppCompanyLinkPanel() {
  const { role } = useCompany()
  if (!isBookkeepingWriterRole(role)) return null
  return <CompanyLinkPanel />
}

function CompanyLinkPanel() {
  const t = useTranslations('settings_whatsapp')
  const { toast } = useToast()
  const { company } = useCompany()
  const { formatDateLong } = useFormat()
  const { dialogProps: confirmDialogProps, confirm } = useDestructiveConfirm()

  const [isLoading, setIsLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [links, setLinks] = useState<CompanyLink[]>([])
  const [minted, setMinted] = useState<MintedLink | null>(null)
  const [isMinting, setIsMinting] = useState(false)
  // A link that could not be made or copied says so under the link block (RowFailure), never in a toast.
  const [linkFailure, setLinkFailure] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  const companyName = company?.name ?? ''

  const fetchLinks = useCallback(async () => {
    setIsLoading(true)
    setLoadFailed(false)
    try {
      const response = await fetch(`${BASE}/company-link`)
      if (!response.ok) throw new Error('load failed')
      const { data } = (await response.json()) as { data: { links: CompanyLink[] } }
      setLinks(data.links)
    } catch {
      setLoadFailed(true)
    } finally {
      setIsLoading(false)
    }
  }, [])

  useEffect(() => {
    void fetchLinks()
  }, [fetchLinks])

  const createLink = async () => {
    setLinkFailure(null)
    setIsMinting(true)
    try {
      const response = await fetch(`${BASE}/company-link/start`, { method: 'POST' })
      if (!response.ok) throw new Error('mint failed')
      const { data } = (await response.json()) as { data: MintedLink }
      setMinted(data)
    } catch {
      // A link that could not be made: said under its button.
      setLinkFailure(t('company_link_failed'))
    } finally {
      setIsMinting(false)
    }
  }

  const copyLink = async (text: string) => {
    setLinkFailure(null)
    try {
      await navigator.clipboard.writeText(text)
      toast({ title: t('company_link_copied') })
    } catch {
      // The browser refused the clipboard: said under the link, which stays there to copy by hand.
      setLinkFailure(t('company_link_copy_failed'))
    }
  }

  const revoke = async (link: CompanyLink) => {
    // The action runs inside the confirm: a refusal stays there, said in its footer.
    await confirm(
      {
        title: t('company_revoke_title'),
        description: t('company_revoke_confirm', { phone: link.phoneMasked, company: companyName }),
        confirmLabel: t('revoke_button'),
      },
      async () => {
        setRevokingId(link.id)
        try {
          const response = await fetch(`${BASE}/company-link/revoke`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ linkId: link.id }),
          })
          if (!response.ok) throw new Error('revoke failed')
          setLinks((prev) => prev.filter((row) => row.id !== link.id))
          toast({ title: t('revoked_toast') })
        } catch {
          // Not swallowed: the confirm stays open and says it in its footer.
          return t('revoke_failed')
        } finally {
          setRevokingId(null)
        }
      },
    )
  }

  if (isLoading) {
    return (
      <LateReveal aria-label={t('loading')} className="space-y-3 py-3">
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-8 w-full rounded-lg" />
      </LateReveal>
    )
  }

  if (loadFailed) {
    return <LoadError title={t('company_load_failed')} onRetry={() => void fetchLinks()} />
  }

  const shareText = minted ? (minted.waLink ?? minted.code) : null

  return (
    <>
      <SettingsGroup label={t('company_group_label')}>
        <div className="space-y-4 px-1 py-4">
          <p className="max-w-prose text-sm text-muted-foreground">
            {t('company_intro', { company: companyName })}
          </p>

          {minted && shareText ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 max-w-full break-all rounded-sm border border-border bg-muted/50 px-3 py-1.5 font-mono text-sm">
                  {shareText}
                </span>
                <Button type="button" onClick={() => void copyLink(shareText)}>
                  {t('company_copy_link')}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {minted.waLink
                  ? t('company_link_hint', { date: formatDateLong(minted.expiresAt) })
                  : t('company_code_hint', { date: formatDateLong(minted.expiresAt) })}
              </p>
              <Button type="button" variant="outline" loading={isMinting} onClick={() => void createLink()}>
                {t('company_new_link')}
              </Button>
            </div>
          ) : (
            <Button type="button" loading={isMinting} onClick={() => void createLink()}>
              {t('company_create_link')}
            </Button>
          )}
          <RowFailure>{linkFailure}</RowFailure>
        </div>

        {links.map((link) => (
          <SettingsRow
            key={link.id}
            // The customer's name and number: masked in session replays (the row label itself is unmasked).
            label={<span data-ph-mask="">{link.profileName ?? link.phoneMasked}</span>}
          >
            <Button
              type="button"
              variant="outline"
              disabled={revokingId === link.id}
              onClick={() => void revoke(link)}
            >
              {t('revoke_button')}
            </Button>
            {link.stopped ? <AttnLine>{t('company_link_stopped')}</AttnLine> : null}
            <SettingsRowNote>
              {link.profileName ? `${link.phoneMasked} · ` : ''}
              {link.lastMessageAt
                ? t('company_last_message', { date: formatDateLong(link.lastMessageAt) })
                : t('company_linked_on', { date: formatDateLong(link.verifiedAt) })}
              {link.muted ? ` · ${t('muted_label')}` : ''}
            </SettingsRowNote>
          </SettingsRow>
        ))}
      </SettingsGroup>
      <DestructiveConfirmDialog {...confirmDialogProps} />
    </>
  )
}
