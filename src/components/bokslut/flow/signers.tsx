'use client'

import * as React from 'react'
import { useTranslations } from 'next-intl'
import { PlusIcon } from '@/components/icons'
import { SIGNER_EMAIL_RE } from '@/components/signing/signer-fields'
import type { CompanyMemberOption } from '@/components/signing/signing-client'
import { Button } from '@/components/ui/button'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { SignatureRequest } from '@/lib/bokslut/arsredovisning/signature-service'
import { SIGNER_ROLE_CHOICES } from '@/lib/bokslut/arsredovisning/workflow-schemas'
import { cn } from '@/lib/utils'

/**
 * Who gets a board member's signing link: an address for the mail, or a
 * member of the company (the person at the screen signs here). The same
 * choices the one-page view's BankID panel offers, without its optional
 * personnummer lock, message and open days (the defaults apply).
 */
export interface SignerAssignment {
  email: string
  /** A member of the company: picked by typing their address, or "Det är jag". */
  userId: string | null
}

export const NO_ASSIGNMENT: SignerAssignment = { email: '', userId: null }

/** The two letters of the circle: the first and last name's initials. */
function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return ''
  const first = parts[0]!.charAt(0)
  const last = parts.length > 1 ? parts[parts.length - 1]!.charAt(0) : ''
  return `${first}${last}`.toLocaleUpperCase('sv')
}

/** One person on the roster: their initials, name and role, and what goes on the right. */
export function SignerRow({
  name,
  role,
  muted,
  children,
}: {
  name: string
  role: React.ReactNode
  muted?: boolean
  children?: React.ReactNode
}) {
  return (
    <li className="flex flex-col gap-2 border-b-hairline py-3 sm:flex-row sm:items-center sm:gap-3">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span
          aria-hidden="true"
          className={cn(
            'grid h-8 w-8 shrink-0 place-items-center rounded-full bg-secondary text-xs font-semibold text-foreground',
            muted && 'opacity-60',
          )}
          data-ph-mask=""
        >
          {initialsOf(name)}
        </span>
        <div className="min-w-0">
          <div className={cn('truncate text-[13px] font-medium text-strong', muted && 'opacity-60')} data-ph-mask="">
            {name}
          </div>
          <div className="text-xs text-muted-foreground">{role}</div>
        </div>
      </div>
      {children ? <div className="flex flex-wrap items-center gap-2 sm:justify-end">{children}</div> : null}
    </li>
  )
}

/**
 * Which assignments cannot be sent: an address that is not one. The same
 * address may stand on two slots: one person may hold two (styrelseledamot
 * and VD), and an årsredovisning request takes each slot as its own
 * signature (checkSigners, samePersonMaySignTwice).
 */
export function assignmentErrors(
  slotIds: readonly string[],
  assignments: Readonly<Record<string, SignerAssignment>>,
): Record<string, boolean> {
  const errors: Record<string, boolean> = {}
  for (const id of slotIds) {
    const email = (assignments[id] ?? NO_ASSIGNMENT).email.trim().toLowerCase()
    errors[id] = email !== '' && !SIGNER_EMAIL_RE.test(email)
  }
  return errors
}

/**
 * The address a board member's link goes to, with "Det är jag" for the
 * person at the screen. Typing a member's address picks that member, so they
 * can also sign inside Accounted, as picking them on the one-page view does.
 */
export function SignerAssignmentField({
  slot,
  assignment,
  me,
  members,
  invalid,
  disabled,
  title,
  onChange,
}: {
  slot: Pick<SignatureRequest, 'id' | 'signer_name'>
  assignment: SignerAssignment
  me: CompanyMemberOption | null
  members: readonly CompanyMemberOption[]
  invalid: boolean
  disabled: boolean
  title?: string
  onChange: (next: SignerAssignment) => void
}) {
  const t = useTranslations('annualReportFlow.signatures')
  const tSign = useTranslations('annualReportSigning')
  const listId = React.useId()
  const others = members.filter((member) => !member.is_current_user)

  if (me && assignment.userId === me.user_id) {
    return (
      <>
        <span className="text-xs font-medium text-strong">{t('you_sign_here')}</span>
        <button type="button" className={QUIET_LINK_CLASS} onClick={() => onChange(NO_ASSIGNMENT)} disabled={disabled}>
          {tSign('not_me')}
        </button>
      </>
    )
  }

  return (
    <>
      <Input
        type="email"
        list={others.length > 0 ? listId : undefined}
        value={assignment.email}
        onChange={(event) => {
          const email = event.target.value
          const member = others.find((candidate) => candidate.email.toLowerCase() === email.trim().toLowerCase())
          onChange({ email, userId: member?.user_id ?? null })
        }}
        placeholder={tSign('email_placeholder')}
        aria-label={tSign('email_label', { name: slot.signer_name })}
        aria-invalid={invalid || undefined}
        disabled={disabled}
        title={title}
        className="w-full sm:w-60"
      />
      {others.length > 0 ? (
        <datalist id={listId}>
          {others.map((member) => (
            <option key={member.user_id} value={member.email} />
          ))}
        </datalist>
      ) : null}
      {me ? (
        <Button
          type="button"
          variant="outline"
          size="toolbar"
          onClick={() => onChange({ email: '', userId: me.user_id })}
          disabled={disabled}
          title={title}
        >
          {tSign('its_me')}
        </Button>
      ) : null}
    </>
  )
}

/** "Lägg till person": a name and a role, added to the roster as the one-page view adds one. */
export function AddSignerForm({
  busy,
  onAdd,
  onCancel,
}: {
  busy: boolean
  onAdd: (input: { role: string; name: string }) => Promise<boolean>
  onCancel: () => void
}) {
  const t = useTranslations('annualReportFlow.signatures')
  const tCommon = useTranslations('common')
  const [role, setRole] = React.useState<string>(SIGNER_ROLE_CHOICES[0])
  const [name, setName] = React.useState('')
  const nameId = React.useId()
  const roleId = React.useId()

  return (
    <form
      className="flex flex-col gap-3 pt-3 sm:flex-row sm:items-end"
      onSubmit={(event) => {
        event.preventDefault()
        if (!name.trim()) return
        void onAdd({ role, name: name.trim() }).then((added) => {
          if (added) setName('')
        })
      }}
    >
      <div className="min-w-0 flex-1 space-y-1">
        <label htmlFor={nameId} className="text-xs text-muted-foreground">
          {t('add_name')}
        </label>
        <Input id={nameId} value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" />
      </div>
      <div className="space-y-1">
        <label htmlFor={roleId} className="text-xs text-muted-foreground">
          {t('add_role')}
        </label>
        <Select value={role} onValueChange={setRole}>
          <SelectTrigger id={roleId} className="sm:w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SIGNER_ROLE_CHOICES.map((option) => (
              <SelectItem key={option} value={option}>
                {option}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center gap-2">
        <Button type="submit" size="toolbar" loading={busy} disabled={!name.trim()}>
          <PlusIcon className="h-3.5 w-3.5" aria-hidden="true" />
          {t('add')}
        </Button>
        <Button type="button" variant="ghost" size="toolbar" onClick={onCancel}>
          {tCommon('cancel')}
        </Button>
      </div>
    </form>
  )
}
