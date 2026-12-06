import type { ReactNode } from 'react'
import { AllMessagesProvider } from '@/components/providers/AllMessagesProvider'
import { SessionTimeoutController } from '@/components/auth/SessionTimeoutController'
import { LegalAcceptanceGate } from '@/components/legal/LegalAcceptanceGate'
import { readAcceptanceState } from '@/lib/legal/acceptance'
import { EMPLOYEE_HOME_PATH } from '@/lib/company/no-company-routes'
import { createClient } from '@/lib/supabase/server'

/**
 * The employee's absence pages sit outside the app shell: an employee is
 * never a company member, so there is no company and no menu (the
 * middleware lets this path through, lib/company/no-company-routes.ts). Like
 * "Starta aktiebolag", a new signup meets the terms here, the session timeout
 * applies, and the pages read the full message catalog.
 */
export default async function EmployeeLayout({ children }: { children: ReactNode }) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  const acceptance = user && !user.is_anonymous ? await readAcceptanceState(supabase, user.id) : null
  return (
    <AllMessagesProvider>
      {user && <SessionTimeoutController />}
      {children}
      {acceptance && (
        <LegalAcceptanceGate state={acceptance} pathname={EMPLOYEE_HOME_PATH} company={null} role={null} />
      )}
    </AllMessagesProvider>
  )
}
