'use client'

import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { ArrowTopRightOnSquareIcon } from '@/components/icons'
import { createClient } from '@/lib/supabase/client'
import { needsSecondStep, secondStepUrl } from '@/lib/auth/second-step'
import { fetchSessionUser } from '@/lib/auth/session-client'
import { InstallAppSection } from '@/components/settings/InstallAppSection'
import { CalendarFeedSettings } from '@/components/settings/CalendarFeedSettings'
import { AnalyticsConsentRow } from '@/components/settings/AnalyticsConsentRow'
import { FabVisibilityRow } from '@/components/settings/FabVisibilityRow'
import { StartPageRow } from '@/components/settings/StartPageRow'
import {
  SettingsGroup,
  SettingsInput,
  SettingsRow,
  SettingsRowEnd,
  SettingsSectionHeader,
  SettingsSeg,
} from '@/components/settings/SettingsRows'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { useToast } from '@/components/ui/use-toast'
import { SUPPORTED_LOCALES, type Locale } from '@/i18n/config'
import { PaletteChoices } from '@/components/theme/PaletteChoices'
import { ThemeModeChoice } from '@/components/theme/ThemeModeChoice'
import { useAssistantChatEnabled, useCompanyOptional } from '@/contexts/CompanyContext'
import { useIsConfinedRole } from '@/lib/hooks/use-is-confined-role'
import { ACCOUNT_EMAIL_TAKEN } from '@/lib/auth/account-merge-link'

/** RowFailure keys of the rows that save. */
const NAME_ROW = 'name'
const EMAIL_ROW = 'email'
const LANGUAGE_ROW = 'language'

export function AccountSettingsContent() {
  const router = useRouter()
  const supabase = createClient()
  const hasCalendarExtension = ENABLED_EXTENSION_IDS.has('calendar')
  const assistantChatEnabled = useAssistantChatEnabled()
  // Without the built-in chat the corner holds the support's button, where
  // the company has the support assistant (the dashboard layout's rule).
  const companyContext = useCompanyOptional()
  // A confined role has neither the corner button nor the calendar's routes.
  const isConfined = useIsConfinedRole()
  const supportButton = !assistantChatEnabled && companyContext?.supportAssistant === true
  const { toast } = useToast()
  const activeLocale = useLocale() as Locale
  const tCommon = useTranslations('common')
  const tSettings = useTranslations('settings')
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const [savingLocale, setSavingLocale] = useState(false)
  const [fullName, setFullName] = useState('')
  const [initialName, setInitialName] = useState('')
  const [nameLoading, setNameLoading] = useState(true)
  const [savingName, setSavingName] = useState(false)
  // A failed save says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [email, setEmail] = useState('')
  const [currentEmail, setCurrentEmail] = useState('')
  const [savingEmail, setSavingEmail] = useState(false)
  const [pendingEmail, setPendingEmail] = useState<string | null>(null)
  // The address another login has: the row offers to merge that login in,
  // and says where the link went once it is sent.
  const [takenEmail, setTakenEmail] = useState<string | null>(null)
  const [mergeLinkSentTo, setMergeLinkSentTo] = useState<string | null>(null)
  const [requestingMerge, setRequestingMerge] = useState(false)

  // Pre-fill the name field from profiles.full_name. Self-contained client
  // fetch: mirrors BankIdSettings.
  useEffect(() => {
    let active = true
    ;(async () => {
      const user = await fetchSessionUser()
      if (!user) { if (active) setNameLoading(false); return }
      if (active && user.email) {
        setEmail(user.email)
        setCurrentEmail(user.email)
      }
      // A change already awaiting confirmation survives a page reload.
      if (active && user.new_email) setPendingEmail(user.new_email.toLowerCase())
      const { data } = await supabase
        .from('profiles')
        .select('full_name')
        .eq('id', user.id)
        .maybeSingle()
      if (!active) return
      setFullName(data?.full_name ?? '')
      setInitialName(data?.full_name ?? '')
      setNameLoading(false)
    })()
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function handleSaveName() {
    const trimmed = fullName.trim()
    if (!trimmed || trimmed === initialName || savingName) return
    clearRowFailure()
    setSavingName(true)
    try {
      const res = await fetch('/api/user/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ full_name: trimmed }),
      })
      if (!res.ok) throw new Error('Could not save')
      setFullName(trimmed)
      setInitialName(trimmed)
      toast({ title: tSettings('name_saved') })
      router.refresh()
    } catch {
      failRow(NAME_ROW, tSettings('name_save_failed'))
    } finally {
      setSavingName(false)
    }
  }

  async function handleSaveEmail() {
    const trimmed = email.trim().toLowerCase()
    if (!trimmed || trimmed === currentEmail.toLowerCase() || savingEmail) return
    clearRowFailure()
    setSavingEmail(true)
    try {
      const res = await fetch('/api/account/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: trimmed }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        // The auth server wants the code from the authenticator app first. The
        // field holds the old address when they come back, so the sentence goes
        // with them.
        if (needsSecondStep(json)) {
          toast({ title: getErrorMessage(json, { locale: activeLocale }) })
          router.push(secondStepUrl())
          return
        }
        // Another login has the address: offer the merge instead of a failure.
        if ((json as { error?: { code?: string } } | null)?.error?.code === ACCOUNT_EMAIL_TAKEN) {
          setTakenEmail(trimmed)
          setMergeLinkSentTo(null)
          return
        }
        failRow(
          EMAIL_ROW,
          `${tSettings('email_change_failed')}: ${getErrorMessage(json, { statusCode: res.status, locale: activeLocale })}`,
        )
        return
      }
      setPendingEmail(trimmed)
      const resent = (json as { data?: { resent?: boolean } } | null)?.data?.resent
      toast({
        title:
          resent === false
            ? tSettings('email_change_already_pending')
            : tSettings('email_change_requested'),
        description: tSettings('email_change_requested_help'),
      })
    } catch (err) {
      failRow(EMAIL_ROW, `${tSettings('email_change_failed')}: ${getErrorMessage(err, { locale: activeLocale })}`)
    } finally {
      setSavingEmail(false)
    }
  }

  async function handleRequestMerge() {
    if (!takenEmail || requestingMerge) return
    clearRowFailure()
    setRequestingMerge(true)
    try {
      const res = await fetch('/api/account/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: takenEmail }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        if (needsSecondStep(json)) {
          toast({ title: getErrorMessage(json, { locale: activeLocale }) })
          router.push(secondStepUrl())
          return
        }
        failRow(
          EMAIL_ROW,
          `${tSettings('email_merge_failed')}: ${getErrorMessage(json, { statusCode: res.status, locale: activeLocale })}`,
        )
        return
      }
      setMergeLinkSentTo(takenEmail)
    } catch (err) {
      failRow(EMAIL_ROW, `${tSettings('email_merge_failed')}: ${getErrorMessage(err, { locale: activeLocale })}`)
    } finally {
      setRequestingMerge(false)
    }
  }

  async function handleLocaleChange(next: Locale) {
    if (next === activeLocale || savingLocale) return
    clearRowFailure()
    setSavingLocale(true)
    try {
      const res = await fetch('/api/user/locale', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ locale: next }),
      })
      if (!res.ok) throw new Error('Could not save')
      toast({ title: tSettings('language_saved') })
      router.refresh()
    } catch {
      failRow(LANGUAGE_ROW, tSettings('language_save_failed'))
    } finally {
      setSavingLocale(false)
    }
  }

  const localeLabels: Record<Locale, string> = {
    sv: tCommon('language_swedish'),
    en: tCommon('language_english'),
  }

  const nameUnchanged = !fullName.trim() || fullName.trim() === initialName

  return (
    <div>
      <SettingsSectionHeader title={tNav('account')} intro={tIntro('account')} />

      {/* Profile: name, appearance, language, assistant button, install-as-app */}
      <SettingsGroup label={tSettings('group_profile')}>
        <SettingsRow
          label={tSettings('name_label')}
          htmlFor="full_name"
          help={tSettings('name_description')}
          align="baseline"
        >
          <SettingsInput
            id="full_name"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            placeholder={tSettings('name_placeholder')}
            disabled={nameLoading || savingName}
            maxLength={100}
          />
          <SettingsRowEnd>
            <Button
              loading={savingName}
              variant="outline"
              onClick={handleSaveName}
              disabled={nameLoading || savingName || nameUnchanged}
            >
              {savingName ? tCommon('saving') : tCommon('save')}
            </Button>
          </SettingsRowEnd>
          <RowFailure className="basis-full">{failureFor(NAME_ROW)}</RowFailure>
        </SettingsRow>

        <SettingsRow
          label={tSettings('email_label')}
          htmlFor="account_email"
          help={
            pendingEmail
              ? tSettings('email_change_pending', { email: pendingEmail })
              : tSettings('email_description')
          }
          align="baseline"
        >
          <SettingsInput
            id="account_email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={!currentEmail || savingEmail}
            maxLength={320}
          />
          <SettingsRowEnd>
            <Button
              loading={savingEmail}
              variant="outline"
              onClick={handleSaveEmail}
              disabled={
                !currentEmail ||
                savingEmail ||
                !email.trim() ||
                email.trim().toLowerCase() === currentEmail.toLowerCase()
              }
            >
              {savingEmail
                ? tCommon('saving')
                : email.trim().toLowerCase() === pendingEmail
                  ? tSettings('email_resend')
                  : tCommon('save')}
            </Button>
          </SettingsRowEnd>
          <RowFailure className="basis-full">{failureFor(EMAIL_ROW)}</RowFailure>
          {takenEmail && takenEmail === email.trim().toLowerCase() && (
            <div className="flex basis-full flex-wrap items-center gap-x-3 gap-y-2">
              <p className="text-xs text-foreground/80">
                {mergeLinkSentTo === takenEmail
                  ? tSettings('email_merge_link_sent', { email: takenEmail })
                  : tSettings('email_taken_merge_help', { email: takenEmail })}
              </p>
              {mergeLinkSentTo !== takenEmail && (
                <Button
                  variant="outline"
                  loading={requestingMerge}
                  onClick={() => void handleRequestMerge()}
                >
                  {tSettings('email_taken_merge_button')}
                </Button>
              )}
            </div>
          )}
        </SettingsRow>

        <SettingsRow label={tSettings('section_appearance')}>
          <ThemeModeChoice aria-label={tSettings('section_appearance')} />
        </SettingsRow>

        <SettingsRow
          label={tSettings('palette_label')}
          help={tSettings('palette_description')}
          align="baseline"
        >
          <PaletteChoices aria-label={tSettings('palette_label')} className="w-full" />
        </SettingsRow>

        <SettingsRow
          label={tSettings('section_language')}
          help={tSettings('language_description')}
        >
          <SettingsSeg
            value={activeLocale}
            onChange={(next) => void handleLocaleChange(next)}
            disabled={savingLocale}
            aria-label={tSettings('section_language')}
            options={SUPPORTED_LOCALES.map((value) => ({
              value,
              label: localeLabels[value],
            }))}
          />
          <RowFailure className="basis-full">{failureFor(LANGUAGE_ROW)}</RowFailure>
        </SettingsRow>

        {/* Where sign-in and a company switch land in the active company:
            renders nothing without one. */}
        <StartPageRow />

        {/* The floating button in the corner, shown or hidden for this
            person: the built-in assistant's, or the support's where the
            company has no chat. No row where the corner has neither. */}
        {!isConfined && (assistantChatEnabled || supportButton) && <FabVisibilityRow support={supportButton} />}

        {/* Install as app: renders nothing when already running installed */}
        <InstallAppSection />
      </SettingsGroup>

      {/* Calendar feed (extension-gated) */}
      {hasCalendarExtension && !isConfined && <CalendarFeedSettings />}

      {/* Privacy & agreements: the documents, and the person's analytics choice */}
      <SettingsGroup label={tSettings('legal_title')}>
        <AnalyticsConsentRow />
        <SettingsRow label={tSettings('legal_terms')}>
          <SettingsRowEnd>
            <Button variant="outline" asChild>
              <Link href="/terms" target="_blank" rel="noopener noreferrer">
                <ArrowTopRightOnSquareIcon className="mr-2 h-3.5 w-3.5" />
                {tCommon('open')}
              </Link>
            </Button>
          </SettingsRowEnd>
        </SettingsRow>
        <SettingsRow label={tSettings('legal_privacy')}>
          <SettingsRowEnd>
            <Button variant="outline" asChild>
              <Link href="/privacy" target="_blank" rel="noopener noreferrer">
                <ArrowTopRightOnSquareIcon className="mr-2 h-3.5 w-3.5" />
                {tCommon('open')}
              </Link>
            </Button>
          </SettingsRowEnd>
        </SettingsRow>
        <SettingsRow label={tSettings('legal_dpa')}>
          <SettingsRowEnd>
            <Button variant="outline" asChild>
              <Link href="/dpa" target="_blank" rel="noopener noreferrer">
                <ArrowTopRightOnSquareIcon className="mr-2 h-3.5 w-3.5" />
                {tCommon('open')}
              </Link>
            </Button>
          </SettingsRowEnd>
        </SettingsRow>
      </SettingsGroup>

    </div>
  )
}
