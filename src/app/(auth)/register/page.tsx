import { Suspense } from 'react'
import { AuthPageSkeleton } from '@/components/auth/AuthPageSkeleton'
import { fetchAuthSettings, type GoTrueAuthSettings } from '@/lib/auth/gotrue-providers'
import { authSettingsForSignIn, nextParam } from '@/lib/auth/native-app-sign-in'
import { RegisterClient } from './register-client'

export default async function RegisterPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  // On the way to a native app's OAuth consent the social providers are left
  // out, as on the sign-in page (lib/auth/native-app-sign-in.ts).
  const authSettings: GoTrueAuthSettings = authSettingsForSignIn(
    await fetchAuthSettings(),
    nextParam(await searchParams),
  )

  return (
    <Suspense fallback={<AuthPageSkeleton />}>
      <RegisterClient authSettings={authSettings} />
    </Suspense>
  )
}
