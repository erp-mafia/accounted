'use client'

import { useTranslations } from 'next-intl'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { PASSWORD_MIN_LENGTH } from '@/lib/auth/new-password'

/**
 * The new password and its confirmation, as both pages that set a password
 * ask for them (/reset-password and /account/set-password), worded from
 * reset_password. The first field's label is the page's: a replaced
 * password is "Nytt lösenord", a first one "Lösenord".
 */
export function NewPasswordFields({
  passwordLabel,
  password,
  confirmPassword,
  onPasswordChange,
  onConfirmPasswordChange,
  disabled,
}: {
  passwordLabel: string
  password: string
  confirmPassword: string
  onPasswordChange: (value: string) => void
  onConfirmPasswordChange: (value: string) => void
  disabled: boolean
}) {
  const t = useTranslations('reset_password')
  return (
    <>
      <div className="space-y-2">
        <Label htmlFor="password">{passwordLabel}</Label>
        <Input
          id="password"
          type="password"
          autoComplete="new-password"
          placeholder={t('new_password_placeholder')}
          value={password}
          onChange={(e) => onPasswordChange(e.target.value)}
          required
          minLength={PASSWORD_MIN_LENGTH}
          disabled={disabled}
          className="h-11"
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="confirm_password">{t('confirm_password_label')}</Label>
        <Input
          id="confirm_password"
          type="password"
          autoComplete="new-password"
          placeholder={t('confirm_password_placeholder')}
          value={confirmPassword}
          onChange={(e) => onConfirmPasswordChange(e.target.value)}
          required
          minLength={PASSWORD_MIN_LENGTH}
          disabled={disabled}
          className="h-11"
        />
      </div>
    </>
  )
}
